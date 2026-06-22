const express = require("express");
const fs = require("fs-extra");
const { runCommand } = require("../services/ffmpegWrapper");
const { createJobDir, cleanupDir } = require("../utils/tempDir");
const { downloadToFile } = require("../utils/downloadVideo");
const { reserveOutput } = require("../utils/output");
const { params, ok, err } = require("../utils/mcp");

const router = express.Router();

// POST /animate-image
// { imageUrl, durationSec?, width?, height?, fps?, motion? }  motion: zoom_in | zoom_out | pan_left | pan_right
// Turns a still image into a Ken-Burns video clip (FFmpeg zoompan). No external API/key.
router.post("/", async (req, res, next) => {
  const jobDir = await createJobDir();
  try {
    const { imageUrl, durationSec = 5, width = 720, height = 1280, fps = 30, motion = "zoom_in" } = params(req);
    if (!imageUrl) return res.status(400).json(err(req, 400, "imageUrl is required", { code: "INVALID_INPUT" }));

    const input = await downloadToFile(imageUrl, jobDir, "frame.png");
    const out = await reserveOutput("mp4");
    const total = Math.max(1, Math.round(durationSec * fps));

    // Pre-scale large so zoompan stays smooth, then apply motion.
    const z = "min(zoom+0.0012,1.30)";
    let expr;
    switch (motion) {
      case "zoom_out":
        expr = `zoompan=z='if(eq(on,0),1.30,max(1.001,zoom-0.0012))':d=${total}:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`;
        break;
      case "pan_left":
        expr = `zoompan=z=1.18:d=${total}:x='(iw-iw/zoom)*(1-on/${total})':y='ih/2-(ih/zoom/2)'`;
        break;
      case "pan_right":
        expr = `zoompan=z=1.18:d=${total}:x='(iw-iw/zoom)*(on/${total})':y='ih/2-(ih/zoom/2)'`;
        break;
      default: // zoom_in
        expr = `zoompan=z='${z}':d=${total}:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`;
    }

    const vf = `scale=${width * 4}:${height * 4}:force_original_aspect_ratio=increase,crop=${width * 4}:${height * 4},${expr}:s=${width}x${height}:fps=${fps},format=yuv420p`;

    await runCommand((cmd) =>
      cmd
        .input(input)
        .inputOptions(["-loop 1"])
        .videoFilters(vf)
        .outputOptions([`-t ${durationSec}`, "-c:v libx264", "-preset veryfast", "-crf 20", "-pix_fmt yuv420p"])
        .output(out.filePath)
    );

    res.json(ok(req, { videoUrl: out.url, videoPath: out.filePath, durationSec, width, height }));
  } catch (error) {
    next(error);
  } finally {
    if (process.env.NODE_ENV === "production") await cleanupDir(jobDir);
  }
});

module.exports = router;
