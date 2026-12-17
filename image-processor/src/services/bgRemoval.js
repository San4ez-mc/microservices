const path = require("path");
const { removeBackground } = require("@imgly/background-removal-node");

// Workspace node_modules is 3 levels up from src/services/
const IMGLY_DIST = path.resolve(
  __dirname,
  "../../../node_modules/@imgly/background-removal-node/dist/"
);

async function removeBackgroundFromImage(inputBuffer) {
  // @imgly/background-removal-node needs a Blob with MIME type set,
  // otherwise it wraps Buffer in an untyped Blob and mime detection fails.
  const blob = new Blob([inputBuffer], { type: "image/jpeg" });
  const result = await removeBackground(blob, {
    output: { format: "image/png" },
    publicPath: "file://" + IMGLY_DIST + "/",
  });
  if (Buffer.isBuffer(result)) {
    return result;
  }
  if (result && typeof result.arrayBuffer === "function") {
    const arr = await result.arrayBuffer();
    return Buffer.from(arr);
  }
  throw new Error("Unexpected background removal output");
}

module.exports = { removeBackgroundFromImage };
