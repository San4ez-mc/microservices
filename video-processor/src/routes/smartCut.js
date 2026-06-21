const express = require("express");
const fs = require("fs-extra");
const { ffmpeg } = require("../services/ffmpegWrapper");
const { inverseSegments, cutAndConcat } = require("../services/segmentCutter");
const { createJobDir, cleanupDir } = require("../utils/tempDir");
const { downloadToFile } = require("../utils/downloadVideo");
const { reserveOutput } = require("../utils/output");
const { params, ok, err } = require("../utils/mcp");

const router = express.Router();

router.post("/", async (req, res, next) => {
  const jobDir = await createJobDir();
  try {
    const { videoUrl, removeSegments = [], reencodeAudio = true } = params(req);
    if (!videoUrl) {
      return res.status(400).json(err(req, 400, "videoUrl is required", { code: "INVALID_INPUT" }));
    }

    const input = await downloadToFile(videoUrl, jobDir, "input.mp4");
    const probe = await new Promise((resolve, reject) => ffmpeg.ffprobe(input, (err, data) => (err ? reject(err) : resolve(data))));
    const durationSec = Number(probe.format.duration || 0);

    // No segments to remove → just publish the input unchanged.
    let producedPath;
    if (!Array.isArray(removeSegments) || removeSegments.length === 0) {
      producedPath = input;
    } else {
      const keepSegments = inverseSegments(removeSegments, durationSec);
      producedPath = await cutAndConcat(input, keepSegments, jobDir, reencodeAudio);
    }

    const out = await reserveOutput("mp4");
    await fs.copy(producedPath, out.filePath);

    const removedSec = (Array.isArray(removeSegments) ? removeSegments : []).reduce((acc, seg) => acc + Math.max(0, seg.to - seg.from), 0);
    res.json(ok(req, {
      videoUrl: out.url,
      videoPath: out.filePath,
      originalDurationSec: durationSec,
      finalDurationSec: Math.max(0, durationSec - removedSec),
      removedSec,
      segmentsRemoved: Array.isArray(removeSegments) ? removeSegments.length : 0
    }));
  } catch (error) {
    next(error);
  } finally {
    if (process.env.NODE_ENV === "production") {
      await cleanupDir(jobDir);
    }
  }
});

module.exports = router;
