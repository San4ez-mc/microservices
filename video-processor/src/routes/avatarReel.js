const express = require("express");
const path = require("path");
const fs = require("fs-extra");
const crypto = require("crypto");
const axios = require("axios");
const { execSync } = require("child_process");
const { runCommand, ffmpeg } = require("../services/ffmpegWrapper");
const { createJobDir, cleanupDir } = require("../utils/tempDir");
const { downloadToFile } = require("../utils/downloadVideo");
const { reserveOutput } = require("../utils/output");
const { params, ok, err } = require("../utils/mcp");
const { enhanceCore } = require("./enhanceVideo");

const router = express.Router();
const jobs = new Map();

function b64url(s) { return Buffer.from(s).toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_"); }
async function vertexToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const c = b64url(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/cloud-platform", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }));
  const s = crypto.createSign("RSA-SHA256"); s.update(h + "." + c);
  const jwt = h + "." + c + "." + b64url(s.sign(sa.private_key));
  const r = await axios.post("https://oauth2.googleapis.com/token", "grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=" + jwt, { headers: { "Content-Type": "application/x-www-form-urlencoded" } });
  return r.data.access_token;
}

// Nano Banana Pro (Gemini 3 Pro Image) — puts the SAME person into a new образ/scene,
// preserving the face (far better identity retention than FLUX Kontext). Vertex "global".
async function nanoBananaPro(token, project, baseB64, scenePrompt) {
  const url = `https://aiplatform.googleapis.com/v1/projects/${project}/locations/global/publishers/google/models/gemini-3-pro-image-preview:generateContent`;
  const prompt = `Place this exact same person into a new scene: ${scenePrompt}. CRITICAL: keep the face 100% identical and clearly recognizable — same facial features, same beard, same identity. Vertical 9:16 portrait composition, photorealistic, cinematic, ultra realistic.`;
  const r = await axios.post(url, { contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/jpeg", data: baseB64 } }, { text: prompt }] }] },
    { headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, timeout: 120000 });
  const parts = (((r.data.candidates || [])[0] || {}).content || {}).parts || [];
  const img = parts.find((p) => p.inlineData && p.inlineData.data);
  if (!img) throw new Error("NanoBananaPro returned no image");
  return { data: img.inlineData.data, mime: img.inlineData.mimeType || "image/png" };
}

// HeyGen av4 clips carry ~0.3-1s of trailing (and sometimes leading) silence padding.
// Concatenated, that reads as long dead pauses between scenes. Detect speech bounds via
// silencedetect and hard-trim the clip to them (+ small buffer), keeping A/V in sync.
async function trimSilence(clipPath, jobDir, idx) {
  let dur = 0;
  try { dur = parseFloat(execSync(`ffprobe -v quiet -show_entries format=duration -of csv=p=0 "${clipPath}"`).toString().trim()) || 0; } catch (e) {}
  if (!dur) return clipPath;
  let log = "";
  try { log = execSync(`ffmpeg -hide_banner -i "${clipPath}" -af silencedetect=noise=-27dB:d=0.14 -f null - 2>&1 || true`).toString(); } catch (e) { return clipPath; }
  const starts = [...log.matchAll(/silence_start:\s*([0-9.]+)/g)].map((m) => parseFloat(m[1]));
  const ends = [...log.matchAll(/silence_end:\s*([0-9.]+)/g)].map((m) => parseFloat(m[1]));
  // leading silence: cut right up to speech (tiny 20ms lead-in).
  let startAt = 0;
  if (starts.length && starts[0] < 0.4 && ends.length) startAt = Math.max(0, ends[0] - 0.02);
  // trailing silence: a silence_start with no end before EOF — keep only ~30ms tail so
  // scenes butt right up against each other (no dead air, no clipped last word).
  let endAt = dur;
  if (starts.length) {
    const lastStart = starts[starts.length - 1];
    const hasEndAfter = ends.some((e) => e > lastStart + 0.01);
    if (!hasEndAfter && lastStart > startAt + 0.25) endAt = Math.min(dur, lastStart + 0.03);
  }
  if (startAt <= 0.02 && endAt >= dur - 0.05) return clipPath; // nothing to trim
  const out = path.join(jobDir, `trim_${idx}.mp4`);
  await runCommand((cmd) => cmd.input(clipPath).outputOptions(["-ss", String(startAt.toFixed(2)), "-to", String(endAt.toFixed(2)), "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "44100"]).output(out));
  return out;
}

// Generate a short royalty-free background track via fal.ai (stable-audio), mood from prompt.
async function generateMusic(falApiKey, prompt, seconds, jobDir) {
  const r = await axios.post("https://fal.run/fal-ai/stable-audio", { prompt, seconds_total: Math.min(47, Math.max(10, Math.ceil(seconds))) },
    { headers: { Authorization: `Key ${falApiKey}`, "Content-Type": "application/json" }, timeout: 120000 });
  const url = r.data?.audio_file?.url || r.data?.audio?.url || r.data?.url;
  if (!url) throw new Error("fal music no url");
  return await downloadToFile(url, jobDir, "music.mp3");
}

// Mix background music under the voice (music ducked low), trimmed to video length.
async function mixMusic(videoPath, musicPath, jobDir) {
  const out = path.join(jobDir, "withmusic.mp4");
  await runCommand((cmd) =>
    cmd.input(videoPath).input(musicPath)
      .complexFilter(["[1:a]volume=0.16,afade=t=out:st=100:d=2[m]", "[0:a][m]amix=inputs=2:duration=first:dropout_transition=0[a]"])
      .outputOptions(["-map", "0:v", "-map", "[a]", "-c:v", "copy", "-c:a", "aac", "-shortest"])
      .output(out)
  );
  return out;
}

// Cover/preview: a striking frame from the reel + a bold wrapped headline overlaid.
const FONT_BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";
function wrapTitle(t, per) {
  const words = String(t || "").trim().split(/\s+/);
  const lines = []; let cur = "";
  for (const w of words) {
    if (cur && (cur.length + 1 + w.length) > per) { lines.push(cur); cur = w; }
    else cur = cur ? cur + " " + w : w;
    if (lines.length >= 3) break;
  }
  if (cur && lines.length < 3) lines.push(cur);
  return lines.slice(0, 3);
}
function dtEsc(s) { return String(s).replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "’").replace(/%/g, "\\%"); }
async function makeCover(videoPath, title, jobDir) {
  let dur = 0;
  try { dur = parseFloat(execSync(`ffprobe -v quiet -show_entries format=duration -of csv=p=0 "${videoPath}"`).toString().trim()) || 0; } catch (e) {}
  const ts = dur ? Math.max(1, dur * 0.35) : 2;
  const frame = path.join(jobDir, "coverframe.jpg");
  await runCommand((cmd) => cmd.input(videoPath).inputOptions(["-ss", String(ts.toFixed(2))]).outputOptions(["-frames:v", "1", "-q:v", "2"]).output(frame));
  const lines = wrapTitle(title, 15);
  const filters = ["drawbox=x=0:y=70:w=iw:h=" + (70 + lines.length * 78) + ":color=black@0.5:t=fill"];
  lines.forEach((ln, i) => {
    filters.push(`drawtext=fontfile=${FONT_BOLD}:text='${dtEsc(ln)}':fontcolor=white:fontsize=58:x=(w-text_w)/2:y=${100 + i * 78}:shadowcolor=black:shadowx=2:shadowy=2`);
  });
  const out = await reserveOutput("jpg");
  await runCommand((cmd) => cmd.input(frame).videoFilters(filters.join(",")).outputOptions(["-frames:v", "1", "-q:v", "2"]).output(out.filePath));
  return out.url;
}

// Lock a clip so its audio and video streams are EXACTLY the same length. HeyGen clips
// often have V and A durations differing by tens of ms; with xfade(video)+acrossfade(audio)
// that mismatch accumulates across scenes → progressive lip/voice drift. Cutting both to
// min(V,A) keeps the two timelines identical so transitions never desync.
function streamDur(p, sel) {
  try { const v = parseFloat(execSync(`ffprobe -v quiet -select_streams ${sel} -show_entries stream=duration -of csv=p=0 "${p}"`).toString().trim()); return isFinite(v) ? v : 0; } catch (e) { return 0; }
}
async function lockAV(p, jobDir, i) {
  let vd = streamDur(p, "v:0"), ad = streamDur(p, "a:0");
  if (!vd || !ad) { try { const f = parseFloat(execSync(`ffprobe -v quiet -show_entries format=duration -of csv=p=0 "${p}"`).toString().trim()); vd = vd || f; ad = ad || f; } catch (e) {} }
  if (!vd || !ad || Math.abs(vd - ad) < 0.03) return p;
  const t = Math.min(vd, ad);
  const out = path.join(jobDir, `lock_${i}.mp4`);
  await runCommand((cmd) => cmd.input(p).outputOptions(["-t", t.toFixed(3), "-r", "25", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "44100", "-async", "1"]).output(out));
  return out;
}

// Concatenate clips with smooth crossfade transitions (xfade video + acrossfade audio).
// Overlapping by D also hides any residual micro-pause between scenes.
async function concatXfade(clipPaths, jobDir, D) {
  const durs = clipPaths.map((p) => {
    try { return parseFloat(execSync(`ffprobe -v quiet -show_entries format=duration -of csv=p=0 "${p}"`).toString().trim()) || 0; } catch (e) { return 0; }
  });
  if (durs.some((d) => !d)) throw new Error("xfade: missing durations");
  const out = path.join(jobDir, "concat.mp4");
  await runCommand((cmd) => {
    clipPaths.forEach((p) => cmd.input(p));
    const n = clipPaths.length;
    const filters = [];
    let vprev = "[0:v]", aprev = "[0:a]", prefix = durs[0];
    for (let i = 1; i < n; i++) {
      let offset = prefix - i * D; if (offset < 0.1) offset = 0.1;
      const vout = (i === n - 1) ? "[v]" : `[vx${i}]`;
      const aout = (i === n - 1) ? "[a]" : `[ax${i}]`;
      filters.push(`${vprev}[${i}:v]xfade=transition=fade:duration=${D}:offset=${offset.toFixed(3)}${vout}`);
      filters.push(`${aprev}[${i}:a]acrossfade=d=${D}${aout}`);
      vprev = vout; aprev = aout; prefix += durs[i];
    }
    return cmd.complexFilter(filters)
      .outputOptions(["-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-r", "25"])
      .output(out);
  });
  return out;
}

async function heygenAv4Clip({ heygenApiKey, imageBuffer, mime, script, voiceId, motionPrompt }) {
  const up = await axios.post("https://upload.heygen.com/v1/asset", imageBuffer, { headers: { "X-Api-Key": heygenApiKey, "Content-Type": mime }, timeout: 60000 });
  const imageKey = up.data?.data?.image_key;
  if (!imageKey) throw new Error("HeyGen upload failed");
  const gen = await axios.post("https://api.heygen.com/v2/video/av4/generate", {
    image_key: imageKey, script, voice_id: voiceId,
    motion_prompt: motionPrompt || "natural expressive hand gestures, upper body movement, confident presenter",
    aspect_ratio: "9:16", video_title: "reel-beat",
  }, { headers: { "X-Api-Key": heygenApiKey, "Content-Type": "application/json" }, timeout: 60000 });
  const videoId = gen.data?.data?.video_id;
  if (!videoId) throw new Error("HeyGen av4 create failed: " + JSON.stringify(gen.data));
  const deadline = Date.now() + 8 * 60 * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 12000));
    const st = await axios.get(`https://api.heygen.com/v1/video_status.get?video_id=${videoId}`, { headers: { "X-Api-Key": heygenApiKey }, timeout: 30000 });
    const d = st.data?.data || {};
    if (d.status === "completed") return d.video_url;
    if (d.status === "failed") throw new Error("HeyGen render failed: " + JSON.stringify(d.error));
  }
  throw new Error("HeyGen render timed out");
}

async function runReel({ jobId, beats, basePhotoUrl, voiceId, motionPrompt, heygenApiKey, sa, project, openaiApiKey, musicPrompt, musicUrl, falApiKey, coverTitle, deliverTo, callbackUrl }) {
  const jobDir = await createJobDir();
  try {
    jobs.set(jobId, { status: "processing", step: "vertex_token", beats: beats.length });
    const token = await vertexToken(sa);
    const baseB64 = Buffer.from((await axios.get(basePhotoUrl, { responseType: "arraybuffer", timeout: 60000 })).data).toString("base64");

    const clipPaths = [];
    for (let i = 0; i < beats.length; i++) {
      const beat = beats[i];
      jobs.set(jobId, { status: "processing", step: `beat ${i + 1}/${beats.length}: scene`, beats: beats.length });
      const scene = await nanoBananaPro(token, project, baseB64, beat.scenePrompt);
      jobs.set(jobId, { status: "processing", step: `beat ${i + 1}/${beats.length}: avatar`, beats: beats.length });
      const clipUrl = await heygenAv4Clip({ heygenApiKey, imageBuffer: Buffer.from(scene.data, "base64"), mime: scene.mime, script: beat.text, voiceId, motionPrompt });
      const raw = await downloadToFile(clipUrl, jobDir, `raw_${i}.mp4`);
      // Normalize each clip to 720x1280 + Ken Burns (no subs yet — subtitles go on the full reel).
      const enhanced = await enhanceCore({ videoPath: raw, jobDir, kenBurns: true, subtitles: false, vertical: true });
      const norm = path.join(jobDir, `clip_${i}.mp4`);
      // Re-encode to identical params so the concat filter is clean (25fps, 720x1280, aac).
      await runCommand((cmd) => cmd.input(enhanced).outputOptions(["-r", "25", "-vf", "scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,setsar=1", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "44100", "-b:a", "128k"]).output(norm));
      // Trim dead-air padding so scenes flow without long pauses.
      const trimmed = await trimSilence(norm, jobDir, i);
      // Lock audio==video length so crossfade transitions never drift lips vs voice.
      const locked = await lockAV(trimmed, jobDir, i);
      clipPaths.push(locked);
    }

    jobs.set(jobId, { status: "processing", step: "concat", beats: beats.length });
    let concatOut;
    if (clipPaths.length === 1) {
      concatOut = clipPaths[0];
    } else {
      try {
        concatOut = await concatXfade(clipPaths, jobDir, 0.4); // smooth crossfade transitions
      } catch (e) {
        console.error("[avatar-reel] xfade failed, hard concat:", e.message);
        concatOut = path.join(jobDir, "concat.mp4");
        await runCommand((cmd) => {
          clipPaths.forEach((p) => cmd.input(p));
          const n = clipPaths.length;
          const streams = clipPaths.map((_, i) => `[${i}:v][${i}:a]`).join("");
          return cmd.complexFilter([`${streams}concat=n=${n}:v=1:a=1[v][a]`])
            .outputOptions(["-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac"])
            .output(concatOut);
        });
      }
    }

    // Unified subtitles across the whole reel (transcribe the concatenated audio).
    jobs.set(jobId, { status: "processing", step: "subtitles", beats: beats.length });
    let finalPath = concatOut;
    if (openaiApiKey) {
      try { finalPath = await enhanceCore({ videoPath: concatOut, jobDir, kenBurns: false, subtitles: true, openaiApiKey, language: "uk", vertical: false }); }
      catch (e) { console.error("[avatar-reel] subtitles failed:", e.message); }
    }

    // Background music (mood-matched, generated via fal) mixed under the voice.
    if (musicPrompt && falApiKey) {
      jobs.set(jobId, { status: "processing", step: "music", beats: beats.length });
      try {
        let durSec = 30;
        try { durSec = parseFloat(execSync(`ffprobe -v quiet -show_entries format=duration -of csv=p=0 "${finalPath}"`).toString().trim()) || 30; } catch (e) {}
        const music = await generateMusic(falApiKey, musicPrompt, durSec, jobDir);
        finalPath = await mixMusic(finalPath, music, jobDir);
      } catch (e) { console.error("[avatar-reel] music failed:", e.message); }
    } else if (musicUrl) {
      jobs.set(jobId, { status: "processing", step: "music", beats: beats.length });
      try {
        const music = await downloadToFile(musicUrl, jobDir, "music.mp3");
        finalPath = await mixMusic(finalPath, music, jobDir);
      } catch (e) { console.error("[avatar-reel] music failed:", e.message); }
    }

    const out = await reserveOutput("mp4");
    await fs.copy(finalPath, out.filePath);

    // Cover/preview image (striking frame + bold headline) for the post thumbnail.
    let coverUrl = null;
    if (coverTitle) {
      jobs.set(jobId, { status: "processing", step: "cover", beats: beats.length });
      try { coverUrl = await makeCover(out.filePath, coverTitle, jobDir); } catch (e) { console.error("[avatar-reel] cover failed:", e.message); }
    }

    jobs.set(jobId, { status: "done", videoUrl: out.url, coverUrl });
    if (callbackUrl) axios.post(callbackUrl, { status: "success", mediaType: "video", videoUrl: out.url, coverUrl }, { timeout: 30000 }).catch(() => {});
    if (deliverTo && deliverTo.chatId && deliverTo.botToken) {
      if (coverUrl) {
        await axios.post(`https://api.telegram.org/bot${deliverTo.botToken}/sendPhoto`, { chat_id: String(deliverTo.chatId), photo: coverUrl, caption: "🖼 Превью/обкладинка" }, { timeout: 60000 }).catch(() => {});
      }
      axios.post(`https://api.telegram.org/bot${deliverTo.botToken}/sendVideo`, { chat_id: String(deliverTo.chatId), video: out.url, caption: deliverTo.caption || "" }, { timeout: 120000 }).catch(() => {});
    }
  } catch (error) {
    console.error("[avatar-reel] failed:", error.response?.data || error.message);
    jobs.set(jobId, { status: "failed", error: error.message });
    if (deliverTo && deliverTo.chatId && deliverTo.botToken) {
      axios.post(`https://api.telegram.org/bot${deliverTo.botToken}/sendMessage`, { chat_id: String(deliverTo.chatId), text: "Не вдалося зібрати аватар-Reel 😕 " + (error.message || "") }, { timeout: 30000 }).catch(() => {});
    }
  } finally {
    if (process.env.NODE_ENV === "production") await cleanupDir(jobDir);
  }
}

// POST /avatar-reel { beats:[{text,scenePrompt}], basePhotoUrl, voiceId, motionPrompt?,
//   heygenApiKey, googleSaKey (JSON string), googleProjectId, openaiApiKey?, deliverTo?, callbackUrl? }
router.post("/", async (req, res, next) => {
  try {
    const p = params(req);
    if (!Array.isArray(p.beats) || !p.beats.length) return res.status(400).json(err(req, 400, "beats[] required", { code: "INVALID_INPUT" }));
    if (!p.basePhotoUrl || !p.voiceId || !p.heygenApiKey || !p.googleSaKey || !p.googleProjectId) return res.status(400).json(err(req, 400, "basePhotoUrl, voiceId, heygenApiKey, googleSaKey, googleProjectId required", { code: "INVALID_INPUT" }));
    let sa; try { sa = typeof p.googleSaKey === "string" ? JSON.parse(p.googleSaKey) : p.googleSaKey; } catch (e) { return res.status(400).json(err(req, 400, "googleSaKey must be valid JSON", { code: "INVALID_INPUT" })); }
    const jobId = `reel_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    jobs.set(jobId, { status: "queued" });
    res.status(202).json(ok(req, { jobId, status: "queued", beats: p.beats.length, estimatedSec: p.beats.length * 120 }));
    runReel({ jobId, beats: p.beats, basePhotoUrl: p.basePhotoUrl, voiceId: p.voiceId, motionPrompt: p.motionPrompt, heygenApiKey: p.heygenApiKey, sa, project: p.googleProjectId, openaiApiKey: p.openaiApiKey, musicPrompt: p.musicPrompt, musicUrl: p.musicUrl, falApiKey: p.falApiKey, coverTitle: p.coverTitle, deliverTo: p.deliverTo, callbackUrl: p.callbackUrl });
  } catch (error) { next(error); }
});

router.get("/status/:jobId", (req, res) => {
  const j = jobs.get(req.params.jobId);
  if (!j) return res.status(404).json(err(req, 404, "Job not found", { code: "NOT_FOUND" }));
  res.json(ok(req, { jobId: req.params.jobId, ...j }));
});

module.exports = router;
