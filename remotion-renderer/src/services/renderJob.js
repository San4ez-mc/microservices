const { bundle } = require("@remotion/bundler");
const { renderMedia, selectComposition } = require("@remotion/renderer");
const path = require("path");
const { reserveOutput } = require("../utils/output");

// Cache the bundle between renders — bundling is expensive and the composition is static.
let bundlePromise = null;
function getBundle() {
  if (!bundlePromise) {
    const entryPoint = path.join(__dirname, "..", "composition", "index.tsx");
    bundlePromise = bundle({ entryPoint });
  }
  return bundlePromise;
}

async function renderKaraoke({ videoUrl, transcript, style, jobId, onProgress }) {
  const fps = 30;
  const words = Array.isArray(transcript.words) ? transcript.words : [];
  const lastEnd = words.length ? Number(words[words.length - 1].end || 0) : 0;
  const durationSec = Math.max(Number(transcript.duration || 0), lastEnd) + 0.6;
  const durationInFrames = Math.max(1, Math.ceil(durationSec * fps));

  const serveUrl = await getBundle();
  const inputProps = { videoUrl, words, style: style || {} };
  const composition = await selectComposition({ serveUrl, id: "Karaoke", inputProps });
  composition.durationInFrames = durationInFrames;
  composition.fps = fps;

  const out = reserveOutput("mp4");
  await renderMedia({
    composition,
    serveUrl,
    codec: "h264",
    outputLocation: out.filePath,
    inputProps,
    onProgress
  });

  return out; // { filePath, url, name }
}

module.exports = { renderKaraoke };
