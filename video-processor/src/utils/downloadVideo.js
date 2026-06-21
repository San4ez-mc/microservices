const fs = require("fs-extra");
const path = require("path");
const axios = require("axios");

// Accepts an http(s) URL or a local filesystem path.
// Local paths let services chain on the same host without re-uploading.
async function downloadToFile(url, targetDir, filename = "input.mp4") {
  await fs.ensureDir(targetDir);
  const filePath = path.join(targetDir, filename);

  if (typeof url === "string" && !/^https?:\/\//i.test(url)) {
    if (await fs.pathExists(url)) {
      await fs.copy(url, filePath);
      return filePath;
    }
    throw new Error(`Local input not found: ${url}`);
  }

  const response = await axios.get(url, { responseType: "stream", timeout: 120000, maxContentLength: Infinity, maxBodyLength: Infinity });
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(filePath);
    response.data.pipe(out);
    out.on("finish", resolve);
    out.on("error", reject);
  });

  return filePath;
}

module.exports = { downloadToFile };
