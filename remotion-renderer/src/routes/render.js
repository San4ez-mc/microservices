const express = require("express");
const axios = require("axios");
const { createJob, updateJob } = require("../services/jobQueue");
const { renderKaraoke } = require("../services/renderJob");

const router = express.Router();

async function deliverToTelegram(deliverTo, videoUrl) {
  try {
    if (!deliverTo || !deliverTo.chatId || !deliverTo.botToken || !videoUrl) return;
    await axios.post(`https://api.telegram.org/bot${deliverTo.botToken}/sendVideo`, {
      chat_id: String(deliverTo.chatId),
      video: videoUrl,
      caption: deliverTo.caption || ""
    }, { timeout: 60000 });
  } catch (e) {
    console.error("[remotion] telegram delivery failed:", e.response?.data || e.message);
  }
}

router.post("/", async (req, res, next) => {
  try {
    const body = req.body?.params || req.body || {};
    const { videoUrl, transcript, style = {}, callbackUrl, deliverTo } = body;

    if (!videoUrl || !transcript || !Array.isArray(transcript.words)) {
      return res.status(400).json({
        jsonrpc: "2.0",
        id: req.body?.id ?? null,
        error: { code: 400, message: "videoUrl and transcript.words are required", data: { field: "videoUrl|transcript.words" } }
      });
    }

    const job = createJob({ videoUrl, transcript, style, callbackUrl, deliverTo });

    res.status(202).json({
      jsonrpc: "2.0",
      id: req.body?.id ?? null,
      result: { jobId: job.jobId, status: "queued", estimatedSec: 120 }
    });

    renderKaraoke({
      videoUrl,
      transcript,
      style,
      jobId: job.jobId,
      onProgress: ({ renderedFrames, encodedFrames }) => {
        const framesRendered = Math.max(renderedFrames || 0, encodedFrames || 0);
        updateJob(job.jobId, { status: "rendering", framesRendered });
      }
    })
      .then(async (out) => {
        updateJob(job.jobId, { status: "done", progress: 1, videoUrl: out.url, videoPath: out.filePath });
        // Notify the content platform (if a callbackUrl was supplied) with the final URL.
        if (callbackUrl) {
          axios.post(callbackUrl, { status: "success", mediaType: "video", jobId: job.jobId, videoUrl: out.url }, { timeout: 30000 })
            .catch((e) => console.error("[remotion] callback failed:", e.message));
        }
        // Deliver finished karaoke video straight to Telegram.
        await deliverToTelegram(deliverTo, out.url);
      })
      .catch((error) => {
        console.error("[remotion] render failed:", error.message);
        updateJob(job.jobId, { status: "failed", error: error.message });
        if (deliverTo && deliverTo.chatId && deliverTo.botToken) {
          axios.post(`https://api.telegram.org/bot${deliverTo.botToken}/sendMessage`, {
            chat_id: String(deliverTo.chatId),
            text: "Не вдалося відрендерити анімовані титри 😕 Спробую ще раз або зроблю статичні."
          }, { timeout: 30000 }).catch(() => {});
        }
      });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
