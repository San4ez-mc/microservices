const express = require("express");
const axios = require("axios");
const fs = require("fs-extra");
const { createJobDir, cleanupDir } = require("../utils/tempDir");
const { downloadToFile } = require("../utils/downloadVideo");
const { reserveOutput } = require("../utils/output");
const { params, ok, err } = require("../utils/mcp");

const router = express.Router();

const jobs = new Map();

async function deliverToTelegram(deliverTo, videoUrl) {
  if (!deliverTo || !deliverTo.chatId || !deliverTo.botToken || !videoUrl) return;
  try {
    await axios.post(`https://api.telegram.org/bot${deliverTo.botToken}/sendVideo`, {
      chat_id: String(deliverTo.chatId), video: videoUrl, caption: deliverTo.caption || ""
    }, { timeout: 60000 });
  } catch (e) {
    console.error("[heygen] telegram delivery failed:", e.response?.data || e.message);
  }
}

async function runHeygen({ jobId, script, avatarId, voiceId, apiKey, dimension, callbackUrl, deliverTo }) {
  const jobDir = await createJobDir();
  try {
    // 1) Create video
    const createRes = await axios.post("https://api.heygen.com/v2/video/generate", {
      video_inputs: [{
        character: { type: "avatar", avatar_id: avatarId, avatar_style: "normal" },
        voice: { type: "text", input_text: script, voice_id: voiceId }
      }],
      dimension: dimension || { width: 720, height: 1280 }
    }, { headers: { "X-Api-Key": apiKey, "Content-Type": "application/json" }, timeout: 60000 });

    const videoId = createRes.data?.data?.video_id;
    if (!videoId) throw new Error("No video_id from HeyGen: " + JSON.stringify(createRes.data));
    jobs.set(jobId, { status: "processing", videoId });

    // 2) Poll status (HeyGen renders take minutes)
    let videoUrl = null;
    const deadline = Date.now() + 12 * 60 * 1000; // 12 min cap
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 12000));
      const st = await axios.get(`https://api.heygen.com/v1/video_status.get?video_id=${videoId}`, {
        headers: { "X-Api-Key": apiKey }, timeout: 30000
      });
      const d = st.data?.data || {};
      if (d.status === "completed") { videoUrl = d.video_url; break; }
      if (d.status === "failed") throw new Error("HeyGen render failed: " + (d.error?.message || JSON.stringify(d.error)));
    }
    if (!videoUrl) throw new Error("HeyGen render timed out");

    // 3) Download + host on /files (so it's stable + deliverable)
    const tmp = await downloadToFile(videoUrl, jobDir, "heygen.mp4");
    const out = await reserveOutput("mp4");
    await fs.copy(tmp, out.filePath);
    jobs.set(jobId, { status: "done", videoUrl: out.url });

    if (callbackUrl) {
      axios.post(callbackUrl, { status: "success", mediaType: "video", jobId, videoUrl: out.url }, { timeout: 30000 })
        .catch((e) => console.error("[heygen] callback failed:", e.message));
    }
    await deliverToTelegram(deliverTo, out.url);
  } catch (error) {
    console.error("[heygen] job failed:", error.response?.data || error.message);
    jobs.set(jobId, { status: "failed", error: error.message });
    if (deliverTo?.chatId && deliverTo?.botToken) {
      axios.post(`https://api.telegram.org/bot${deliverTo.botToken}/sendMessage`, {
        chat_id: String(deliverTo.chatId), text: "Не вдалося згенерувати аватар-відео 😕 " + (error.message || "")
      }, { timeout: 30000 }).catch(() => {});
    }
  } finally {
    if (process.env.NODE_ENV === "production") await cleanupDir(jobDir);
  }
}

// POST /heygen-generate { script, avatarId, voiceId, apiKey, dimension?, callbackUrl?, deliverTo? }
router.post("/", async (req, res, next) => {
  try {
    const { script, avatarId, voiceId, apiKey, dimension, callbackUrl, deliverTo } = params(req);
    const key = apiKey || process.env.HEYGEN_API_KEY;
    if (!script) return res.status(400).json(err(req, 400, "script is required", { code: "INVALID_INPUT" }));
    if (!key) return res.status(400).json(err(req, 400, "HeyGen apiKey is required", { code: "NO_API_KEY" }));
    if (!avatarId || !voiceId) return res.status(400).json(err(req, 400, "avatarId and voiceId are required", { code: "INVALID_INPUT" }));

    const jobId = `hg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    jobs.set(jobId, { status: "queued" });
    res.status(202).json(ok(req, { jobId, status: "queued", estimatedSec: 180 }));

    runHeygen({ jobId, script, avatarId, voiceId, apiKey: key, dimension, callbackUrl, deliverTo });
  } catch (error) {
    next(error);
  }
});

// GET /heygen-generate/status/:jobId
router.get("/status/:jobId", (req, res) => {
  const j = jobs.get(req.params.jobId);
  if (!j) return res.status(404).json(err(req, 404, "Job not found", { code: "NOT_FOUND" }));
  res.json(ok(req, { jobId: req.params.jobId, ...j }));
});

module.exports = router;
