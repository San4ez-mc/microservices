const path = require("path");
const fs = require("fs");
const { v4: uuidv4 } = require("uuid");

const OUTPUT_DIR = process.env.OUTPUT_DIR || "/tmp/remotion-renderer/outputs";
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || "https://render.flows.fineko.space";

function ensureOutputDir() {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  return OUTPUT_DIR;
}

function reserveOutput(ext = "mp4") {
  ensureOutputDir();
  const name = `${uuidv4()}.${String(ext).replace(/^\./, "")}`;
  return { name, filePath: path.join(OUTPUT_DIR, name), url: publicUrl(name) };
}

function publicUrl(name) {
  return `${PUBLIC_BASE_URL.replace(/\/$/, "")}/files/${name}`;
}

module.exports = { OUTPUT_DIR, PUBLIC_BASE_URL, ensureOutputDir, reserveOutput, publicUrl };
