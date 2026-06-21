const path = require("path");
const fs = require("fs-extra");
const { v4: uuidv4 } = require("uuid");

const OUTPUT_DIR = process.env.OUTPUT_DIR || "/tmp/video-processor/outputs";
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || "https://video.flows.fineko.space";

async function ensureOutputDir() {
  await fs.ensureDir(OUTPUT_DIR);
  return OUTPUT_DIR;
}

// Reserve a persistent output file path (NOT cleaned with the per-request job dir).
async function reserveOutput(ext = "mp4") {
  await ensureOutputDir();
  const name = `${uuidv4()}.${ext.replace(/^\./, "")}`;
  return { name, filePath: path.join(OUTPUT_DIR, name), url: publicUrl(name) };
}

function publicUrl(name) {
  return `${PUBLIC_BASE_URL.replace(/\/$/, "")}/files/${name}`;
}

module.exports = { OUTPUT_DIR, PUBLIC_BASE_URL, ensureOutputDir, reserveOutput, publicUrl };
