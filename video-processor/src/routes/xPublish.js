const express = require("express");
const crypto = require("crypto");
const axios = require("axios");
const { params, ok, err } = require("../utils/mcp");

const router = express.Router();

// ── OAuth 1.0a signing ──────────────────────────────────────
function pct(s) {
  return encodeURIComponent(s).replace(/[!*'()]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}
function oauthHeader(method, url, oauthParams, consumerSecret, tokenSecret, extraParams = {}) {
  const allParams = { ...oauthParams, ...extraParams };
  const baseStr = [
    method.toUpperCase(),
    pct(url),
    pct(Object.keys(allParams).sort().map((k) => `${pct(k)}=${pct(allParams[k])}`).join("&")),
  ].join("&");
  const signingKey = `${pct(consumerSecret)}&${pct(tokenSecret)}`;
  const sig = crypto.createHmac("sha1", signingKey).update(baseStr).digest("base64");
  const header = { ...oauthParams, oauth_signature: sig };
  return "OAuth " + Object.keys(header).sort().map((k) => `${pct(k)}="${pct(header[k])}"`).join(", ");
}
function baseOauth(creds) {
  return {
    oauth_consumer_key: creds.apiKey,
    oauth_nonce: crypto.randomBytes(16).toString("hex"),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_token: creds.accessToken,
    oauth_version: "1.0",
  };
}

async function uploadMedia(buffer, mediaType, isVideo, creds) {
  const url = "https://upload.twitter.com/1.1/media/upload.json";
  // INIT
  const initParams = { command: "INIT", total_bytes: String(buffer.length), media_type: mediaType };
  if (isVideo) initParams.media_category = "tweet_video";
  let oa = baseOauth(creds);
  let auth = oauthHeader("POST", url, oa, creds.apiSecret, creds.accessSecret, initParams);
  const initRes = await axios.post(url, new URLSearchParams(initParams).toString(), {
    headers: { Authorization: auth, "Content-Type": "application/x-www-form-urlencoded" },
  });
  const mediaId = initRes.data.media_id_string;

  // APPEND (chunks of 4MB)
  const chunkSize = 4 * 1024 * 1024;
  let seg = 0;
  for (let off = 0; off < buffer.length; off += chunkSize) {
    const chunk = buffer.subarray(off, off + chunkSize);
    const apParams = { command: "APPEND", media_id: mediaId, segment_index: String(seg) };
    oa = baseOauth(creds);
    // multipart: oauth signature does NOT include the binary body params
    auth = oauthHeader("POST", url, oa, creds.apiSecret, creds.accessSecret, {});
    const form = new FormData();
    form.append("command", "APPEND");
    form.append("media_id", mediaId);
    form.append("segment_index", String(seg));
    form.append("media", new Blob([chunk]), "chunk");
    await axios.post(url, form, { headers: { Authorization: auth } });
    seg++;
  }

  // FINALIZE
  const finParams = { command: "FINALIZE", media_id: mediaId };
  oa = baseOauth(creds);
  auth = oauthHeader("POST", url, oa, creds.apiSecret, creds.accessSecret, finParams);
  let fin = await axios.post(url, new URLSearchParams(finParams).toString(), {
    headers: { Authorization: auth, "Content-Type": "application/x-www-form-urlencoded" },
  });

  // STATUS poll for video processing
  let info = fin.data.processing_info;
  while (info && (info.state === "pending" || info.state === "in_progress")) {
    await new Promise((r) => setTimeout(r, (info.check_after_secs || 3) * 1000));
    const stParams = { command: "STATUS", media_id: mediaId };
    oa = baseOauth(creds);
    auth = oauthHeader("GET", url, oa, creds.apiSecret, creds.accessSecret, stParams);
    const st = await axios.get(url + "?" + new URLSearchParams(stParams).toString(), { headers: { Authorization: auth } });
    info = st.data.processing_info;
    if (info && info.state === "failed") throw new Error("X media processing failed");
  }
  return mediaId;
}

// POST /x-publish { text, imageUrl?, videoUrl?, apiKey, apiSecret, accessToken, accessSecret }
router.post("/", async (req, res, next) => {
  try {
    const { text = "", imageUrl, videoUrl, apiKey, apiSecret, accessToken, accessSecret } = params(req);
    if (!apiKey || !apiSecret || !accessToken || !accessSecret)
      return res.status(400).json(err(req, 400, "X OAuth1.0a creds required", { code: "NO_X_KEYS" }));
    const creds = { apiKey, apiSecret, accessToken, accessSecret };

    let mediaIds = [];
    const mediaUrl = videoUrl || imageUrl;
    if (mediaUrl) {
      const dl = await axios.get(mediaUrl, { responseType: "arraybuffer", timeout: 120000, maxContentLength: Infinity });
      const buf = Buffer.from(dl.data);
      const mtype = videoUrl ? "video/mp4" : (dl.headers["content-type"] || "image/jpeg");
      const id = await uploadMedia(buf, mtype, !!videoUrl, creds);
      mediaIds = [id];
    }

    // Post tweet via v2 with OAuth1.0a user context
    const tUrl = "https://api.twitter.com/2/tweets";
    const oa = baseOauth(creds);
    const auth = oauthHeader("POST", tUrl, oa, apiSecret, accessSecret, {});
    const body = { text: String(text).slice(0, 280) };
    if (mediaIds.length) body.media = { media_ids: mediaIds };
    const tw = await axios.post(tUrl, body, { headers: { Authorization: auth, "Content-Type": "application/json" } });
    const id = tw.data && tw.data.data && tw.data.data.id;
    res.json(ok(req, { tweetId: id || null, url: id ? "https://x.com/i/status/" + id : null }));
  } catch (error) {
    const msg = error.response ? JSON.stringify(error.response.data).slice(0, 400) : error.message;
    return res.status(502).json(err(req, 502, "X publish failed: " + msg, { code: "X_ERROR" }));
  }
});

module.exports = router;
