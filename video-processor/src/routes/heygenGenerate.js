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

async function runHeygen({ jobId, script, avatarId, voiceId, apiKey, dimension, callbackUrl, deliverTo, motionPrompt, imageKey, sceneImageUrl, kenBurns, subtitles, openaiApiKey }) {
  const jobDir = await createJobDir();
  try {
    const dim = dimension || { width: 720, height: 1280 };
    // Two engines:
    //  • Avatar IV (v2/video/av4/generate) — needs an image_key; animates the WHOLE body/
    //    hands/posture via motion_prompt. Use whenever a scene image is supplied. This is the
    //    only path that actually moves more than the face (talking_photo = face-only, Avatar III).
    //  • Talking photo / stock avatar (v2/video/generate) — face-only, from a talking_photo_id
    //    or a readable avatar_id.
    let videoId;
    let resolvedImageKey = imageKey || null;
    if (!resolvedImageKey && sceneImageUrl) {
      // Upload the scene image to HeyGen to obtain an image_key for Avatar IV.
      const imgResp = await axios.get(sceneImageUrl, { responseType: "arraybuffer", timeout: 60000 });
      const upResp = await axios.post("https://upload.heygen.com/v1/asset", Buffer.from(imgResp.data), {
        headers: { "X-Api-Key": apiKey, "Content-Type": "image/jpeg" }, timeout: 60000,
      });
      resolvedImageKey = upResp.data?.data?.image_key;
      if (!resolvedImageKey) throw new Error("HeyGen asset upload failed: " + JSON.stringify(upResp.data));
    }

    if (resolvedImageKey) {
      // Avatar IV — real body motion.
      const ar = (dim.height > dim.width) ? "9:16" : (dim.width > dim.height ? "16:9" : "1:1");
      const av4 = await axios.post("https://api.heygen.com/v2/video/av4/generate", {
        image_key: resolvedImageKey,
        script,
        voice_id: voiceId,
        motion_prompt: motionPrompt || "natural expressive hand gestures, upper body and shoulder movement, slight turns, lively presenter",
        aspect_ratio: ar,
        video_title: "avatar-iv-" + jobId,
      }, { headers: { "X-Api-Key": apiKey, "Content-Type": "application/json" }, timeout: 60000 });
      videoId = av4.data?.data?.video_id || av4.data?.data?.id;
      if (!videoId) throw new Error("No video_id from HeyGen Avatar IV: " + JSON.stringify(av4.data));
    } else {
      const isTalkingPhoto = /^[0-9a-f]{32}$/i.test(String(avatarId || ""));
      const character = isTalkingPhoto
        ? { type: "talking_photo", talking_photo_id: avatarId }
        : { type: "avatar", avatar_id: avatarId, avatar_style: "normal" };
      const createRes = await axios.post("https://api.heygen.com/v2/video/generate", {
        video_inputs: [{
          character,
          voice: { type: "text", input_text: script, voice_id: voiceId }
        }],
        dimension: dim
      }, { headers: { "X-Api-Key": apiKey, "Content-Type": "application/json" }, timeout: 60000 });
      videoId = createRes.data?.data?.video_id;
      if (!videoId) throw new Error("No video_id from HeyGen: " + JSON.stringify(createRes.data));
    }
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

    // 3) Download + optional enhance (Ken Burns motion + subtitles) + host on /files
    let tmp = await downloadToFile(videoUrl, jobDir, "heygen.mp4");
    if (kenBurns || subtitles) {
      try {
        const { enhanceCore } = require("./enhanceVideo");
        tmp = await enhanceCore({ videoPath: tmp, jobDir, kenBurns, subtitles, openaiApiKey, language: "uk", vertical: true });
      } catch (e) { console.error("[heygen] enhance failed, using raw video:", e.message); }
    }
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
    const { script, avatarId, voiceId, apiKey, dimension, callbackUrl, deliverTo, motionPrompt, imageKey, sceneImageUrl, kenBurns, subtitles, openaiApiKey } = params(req);
    const key = apiKey || process.env.HEYGEN_API_KEY;
    if (!script) return res.status(400).json(err(req, 400, "script is required", { code: "INVALID_INPUT" }));
    if (!key) return res.status(400).json(err(req, 400, "HeyGen apiKey is required", { code: "NO_API_KEY" }));
    if (!voiceId) return res.status(400).json(err(req, 400, "voiceId is required", { code: "INVALID_INPUT" }));
    // Either an Avatar IV image source (imageKey/sceneImageUrl) or a talking_photo/avatar id.
    if (!avatarId && !imageKey && !sceneImageUrl) return res.status(400).json(err(req, 400, "avatarId or imageKey/sceneImageUrl is required", { code: "INVALID_INPUT" }));

    const jobId = `hg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    jobs.set(jobId, { status: "queued" });
    res.status(202).json(ok(req, { jobId, status: "queued", estimatedSec: 180 }));

    runHeygen({ jobId, script, avatarId, voiceId, apiKey: key, dimension, callbackUrl, deliverTo, motionPrompt, imageKey, sceneImageUrl, kenBurns, subtitles, openaiApiKey });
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
