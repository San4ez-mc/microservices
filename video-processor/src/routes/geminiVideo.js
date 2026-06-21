const express = require("express");
const axios = require("axios");
const fs = require("fs-extra");
const path = require("path");
const { createJobDir, cleanupDir } = require("../utils/tempDir");
const { downloadToFile } = require("../utils/downloadVideo");
const { reserveOutput, ensureOutputDir, OUTPUT_DIR, publicUrl } = require("../utils/output");
const { params, ok, err } = require("../utils/mcp");

const router = express.Router();
const GLA = "https://generativelanguage.googleapis.com/v1beta";
const jobs = new Map();

async function deliverToTelegram(deliverTo, mediaUrl, isVideo) {
  if (!deliverTo || !deliverTo.chatId || !deliverTo.botToken || !mediaUrl) return;
  const method = isVideo ? "sendVideo" : "sendPhoto";
  const field = isVideo ? "video" : "photo";
  try {
    await axios.post(`https://api.telegram.org/bot${deliverTo.botToken}/${method}`,
      { chat_id: String(deliverTo.chatId), [field]: mediaUrl, caption: deliverTo.caption || "" }, { timeout: 60000 });
  } catch (e) {
    console.error("[gemini] telegram delivery failed:", e.response?.data || e.message);
  }
}

// ── Veo 3: text/image → video scene (async long-running operation) ──────────
async function runVeo({ jobId, prompt, imageBase64, mimeType, aspectRatio, apiKey, callbackUrl, deliverTo }) {
  const jobDir = await createJobDir();
  try {
    const instance = { prompt };
    if (imageBase64) instance.image = { bytesBase64Encoded: imageBase64, mimeType: mimeType || "image/png" };
    const start = await axios.post(
      `${GLA}/models/veo-3.0-generate-001:predictLongRunning?key=${apiKey}`,
      { instances: [instance], parameters: { aspectRatio: aspectRatio || "9:16", personGeneration: "allow_adult" } },
      { headers: { "Content-Type": "application/json" }, timeout: 60000 }
    );
    const opName = start.data?.name;
    if (!opName) throw new Error("No operation name from Veo: " + JSON.stringify(start.data));
    jobs.set(jobId, { status: "processing", op: opName });

    let videoUri = null;
    const deadline = Date.now() + 10 * 60 * 1000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10000));
      const op = await axios.get(`${GLA}/${opName}?key=${apiKey}`, { timeout: 30000 });
      if (op.data?.done) {
        const sample = op.data?.response?.generateVideoResponse?.generatedSamples?.[0];
        videoUri = sample?.video?.uri;
        if (!videoUri) throw new Error("Veo done but no video uri: " + JSON.stringify(op.data));
        break;
      }
    }
    if (!videoUri) throw new Error("Veo timed out");

    // Veo file URIs need the API key appended to download.
    const dl = videoUri.includes("?") ? `${videoUri}&key=${apiKey}` : `${videoUri}?key=${apiKey}`;
    const tmp = await downloadToFile(dl, jobDir, "veo.mp4");
    const out = await reserveOutput("mp4");
    await fs.copy(tmp, out.filePath);
    jobs.set(jobId, { status: "done", videoUrl: out.url });
    if (callbackUrl) axios.post(callbackUrl, { status: "success", mediaType: "video", jobId, videoUrl: out.url }, { timeout: 30000 }).catch(() => {});
    await deliverToTelegram(deliverTo, out.url, true);
  } catch (error) {
    console.error("[gemini/veo] failed:", error.response?.data || error.message);
    jobs.set(jobId, { status: "failed", error: error.message });
    if (deliverTo?.chatId && deliverTo?.botToken)
      axios.post(`https://api.telegram.org/bot${deliverTo.botToken}/sendMessage`,
        { chat_id: String(deliverTo.chatId), text: "Не вдалося згенерувати відео-сцену 😕 " + (error.message || "") }, { timeout: 30000 }).catch(() => {});
  } finally {
    if (process.env.NODE_ENV === "production") await cleanupDir(jobDir);
  }
}

// POST /gemini-scene { prompt, imageBase64?, mimeType?, aspectRatio?, apiKey, callbackUrl?, deliverTo? }
router.post("/scene", async (req, res, next) => {
  try {
    const { prompt, imageBase64, mimeType, aspectRatio, apiKey, callbackUrl, deliverTo } = params(req);
    const key = apiKey || process.env.GEMINI_API_KEY;
    if (!prompt) return res.status(400).json(err(req, 400, "prompt is required", { code: "INVALID_INPUT" }));
    if (!key) return res.status(400).json(err(req, 400, "Gemini apiKey is required", { code: "NO_API_KEY" }));
    const jobId = `veo_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    jobs.set(jobId, { status: "queued" });
    res.status(202).json(ok(req, { jobId, status: "queued", estimatedSec: 180 }));
    runVeo({ jobId, prompt, imageBase64, mimeType, aspectRatio, apiKey: key, callbackUrl, deliverTo });
  } catch (error) { next(error); }
});

// ── Nano Banana (gemini-2.5-flash-image): generate/edit a frame → hosted PNG ──
// POST /gemini-frame { prompt, imageBase64?, mimeType?, apiKey, deliverTo? }  (synchronous, fast)
router.post("/frame", async (req, res, next) => {
  try {
    const { prompt, imageBase64, mimeType, apiKey, deliverTo } = params(req);
    const key = apiKey || process.env.GEMINI_API_KEY;
    if (!prompt) return res.status(400).json(err(req, 400, "prompt is required", { code: "INVALID_INPUT" }));
    if (!key) return res.status(400).json(err(req, 400, "Gemini apiKey is required", { code: "NO_API_KEY" }));

    const parts = [{ text: prompt }];
    if (imageBase64) parts.push({ inline_data: { mime_type: mimeType || "image/png", data: imageBase64 } });
    const gen = await axios.post(
      `${GLA}/models/gemini-2.5-flash-image:generateContent?key=${key}`,
      { contents: [{ parts }] },
      { headers: { "Content-Type": "application/json" }, timeout: 120000 }
    );
    const outParts = gen.data?.candidates?.[0]?.content?.parts || [];
    const img = outParts.find((p) => p.inline_data || p.inlineData);
    const b64 = img?.inline_data?.data || img?.inlineData?.data;
    if (!b64) return res.status(502).json(err(req, 502, "No image returned from Nano Banana", { code: "NO_IMAGE", raw: gen.data }));

    await ensureOutputDir();
    const name = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}.png`;
    await fs.writeFile(path.join(OUTPUT_DIR, name), Buffer.from(b64, "base64"));
    const url = publicUrl(name);
    if (deliverTo) await deliverToTelegram(deliverTo, url, false);
    res.json(ok(req, { imageUrl: url }));
  } catch (error) {
    if (error.response) return res.status(502).json(err(req, 502, `Gemini error: ${JSON.stringify(error.response.data)}`, { code: "GEMINI_ERROR" }));
    next(error);
  }
});

router.get("/status/:jobId", (req, res) => {
  const j = jobs.get(req.params.jobId);
  if (!j) return res.status(404).json(err(req, 404, "Job not found", { code: "NOT_FOUND" }));
  res.json(ok(req, { jobId: req.params.jobId, ...j }));
});

module.exports = router;
