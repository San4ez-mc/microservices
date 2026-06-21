const express = require("express");
const path = require("path");
const fs = require("fs-extra");
const { runCommand } = require("../services/ffmpegWrapper");
const { createJobDir, cleanupDir } = require("../utils/tempDir");
const { downloadToFile } = require("../utils/downloadVideo");
const { reserveOutput } = require("../utils/output");
const { params, ok, err } = require("../utils/mcp");

const router = express.Router();

function escapeForFilter(p) {
  // FFmpeg subtitles filter needs colons/backslashes escaped on the filter graph.
  return p.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

router.post("/", async (req, res, next) => {
  const jobDir = await createJobDir();
  try {
    const { videoUrl, srtContent, style = {} } = params(req);
    if (!videoUrl || !srtContent) {
      return res.status(400).json(err(req, 400, "videoUrl and srtContent are required", { code: "INVALID_INPUT" }));
    }

    const input = await downloadToFile(videoUrl, jobDir, "input.mp4");
    const srtPath = path.join(jobDir, "subs.srt");
    await fs.writeFile(srtPath, srtContent, "utf-8");

    const out = await reserveOutput("mp4");

    const fontSize = Number(style.fontSize || 18);
    const primary = style.primaryColor || "&H00FFFFFF";
    const outline = style.outlineColor || "&H00000000";
    const outlineW = Number(style.outlineWidth != null ? style.outlineWidth : 2);
    const alignment = Number(style.alignment || 2);
    const marginV = Number(style.marginV != null ? style.marginV : 60);
    const force = `FontName=${style.fontName || "DejaVu Sans"},FontSize=${fontSize},PrimaryColour=${primary},OutlineColour=${outline},Outline=${outlineW},BorderStyle=1,Alignment=${alignment},MarginV=${marginV}`;

    await runCommand((cmd) =>
      cmd
        .input(input)
        .videoFilters(`subtitles=${escapeForFilter(srtPath)}:force_style='${force}'`)
        .outputOptions(["-c:v libx264", "-preset veryfast", "-crf 20", "-c:a copy"])
        .output(out.filePath)
    );

    res.json(ok(req, { videoUrl: out.url, videoPath: out.filePath }));
  } catch (error) {
    next(error);
  } finally {
    if (process.env.NODE_ENV === "production") {
      await cleanupDir(jobDir);
    }
  }
});

module.exports = router;
