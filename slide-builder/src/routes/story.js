const express = require("express");
const fs = require("fs/promises");
const path = require("path");
const { renderHtmlToPng } = require("../services/puppeteerPool");
const { loadTemplate, injectData } = require("../services/templateRenderer");
const { params, ok } = require("../utils/mcp");

const TEMP_DIR = path.join(__dirname, "../../public/temp");

const router = express.Router();

router.post("/", async (req, res, next) => {
  let tempFile = null;
  try {
    const data = params(req);
    const templateName = data.template || "default";
    const width  = Number(data.width  || 1080);
    const height = Number(data.height || 1920);

    // If background provided as base64, write to temp file and use localhost URL
    if (data.backgroundImageBase64 && !data.backgroundImageUrl) {
      await fs.mkdir(TEMP_DIR, { recursive: true });
      const fname = `bg_${Date.now()}_${Math.random().toString(36).slice(2)}.png`;
      tempFile = path.join(TEMP_DIR, fname);
      const raw = data.backgroundImageBase64.includes(",")
        ? data.backgroundImageBase64.split(",")[1]
        : data.backgroundImageBase64;
      await fs.writeFile(tempFile, Buffer.from(raw, "base64"));
      data.backgroundImageUrl = `http://localhost:${process.env.PORT || 3012}/temp/${fname}`;
      delete data.backgroundImageBase64;
    }

    const template = await loadTemplate(`story/${templateName}.html`);
    const html = injectData(template, data);
    const image = await renderHtmlToPng(html, { width, height });
    res.json(ok(req, { contentType: "image/png", imageBase64: image.toString("base64") }));
  } catch (error) {
    next(error);
  } finally {
    if (tempFile) fs.unlink(tempFile).catch(() => {});
  }
});

module.exports = router;
