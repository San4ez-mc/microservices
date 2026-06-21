const express = require("express");
const path = require("path");
const fs = require("fs-extra");
const axios = require("axios");
const { runCommand, ffmpeg } = require("../services/ffmpegWrapper");
const { createJobDir, cleanupDir } = require("../utils/tempDir");
const { downloadToFile } = require("../utils/downloadVideo");
const { params, ok, err } = require("../utils/mcp");

const router = express.Router();

// POST /transcribe
// { videoUrl, apiKey, language }  -> { transcript: { text, words:[{word,start,end}], segments } }
// Extracts 16kHz mono audio via FFmpeg, then OpenAI Whisper (verbose_json + word timestamps).
router.post("/", async (req, res, next) => {
  const jobDir = await createJobDir();
  try {
    const { videoUrl, apiKey, language = "uk" } = params(req);
    const key = apiKey || process.env.OPENAI_API_KEY;
    if (!videoUrl) return res.status(400).json(err(req, 400, "videoUrl is required", { code: "INVALID_INPUT" }));
    if (!key) return res.status(400).json(err(req, 400, "OpenAI apiKey is required", { code: "NO_API_KEY" }));

    const input = await downloadToFile(videoUrl, jobDir, "input.mp4");
    const audioPath = path.join(jobDir, "audio.mp3");
    await runCommand((cmd) =>
      cmd.input(input).noVideo().audioChannels(1).audioFrequency(16000).audioBitrate("64k").toFormat("mp3").output(audioPath)
    );

    const buf = await fs.readFile(audioPath);
    const form = new FormData();
    form.append("file", new Blob([buf], { type: "audio/mpeg" }), "audio.mp3");
    form.append("model", "whisper-1");
    form.append("response_format", "verbose_json");
    form.append("timestamp_granularities[]", "word");
    if (language) form.append("language", language);

    const wres = await axios.post("https://api.openai.com/v1/audio/transcriptions", form, {
      headers: { Authorization: `Bearer ${key}` },
      maxContentLength: Infinity,
      maxBodyLength: Infinity,
      timeout: 180000
    });

    const d = wres.data || {};
    const words = Array.isArray(d.words)
      ? d.words.map((w) => ({ word: w.word, start: Number(w.start), end: Number(w.end) }))
      : [];

    res.json(ok(req, {
      transcript: {
        text: d.text || "",
        language: d.language || language,
        duration: Number(d.duration || 0),
        words,
        segments: Array.isArray(d.segments) ? d.segments : []
      }
    }));
  } catch (error) {
    if (error.response) {
      const msg = (error.response.data && (error.response.data.error?.message || JSON.stringify(error.response.data))) || error.message;
      return res.status(502).json(err(req, 502, `Whisper API error: ${msg}`, { code: "WHISPER_ERROR", status: error.response.status }));
    }
    next(error);
  } finally {
    if (process.env.NODE_ENV === "production") await cleanupDir(jobDir);
  }
});

module.exports = router;
