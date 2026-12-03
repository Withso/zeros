const fs = require("node:fs");
const path = require("node:path");

function bindTranscriptPaintBenchmarkProfile({ app, dataRoot, rendererProfile, userDataDir }) {
  if (!app.commandLine.hasSwitch("zeros-transcript-paint-benchmark")) return false;
  if (!dataRoot?.trim()) {
    throw new Error("[Zeros] transcript paint benchmark requires an isolated ZEROS_DATA_DIR.");
  }

  const resolvedDataRoot = path.resolve(dataRoot);
  if (path.resolve(userDataDir) !== resolvedDataRoot || path.resolve(rendererProfile) !== path.join(resolvedDataRoot, "electron")) {
    throw new Error("[Zeros] transcript paint benchmark paths must stay inside its fixture.");
  }
  try {
    if (fs.lstatSync(rendererProfile).isSymbolicLink()) {
      throw new Error("[Zeros] transcript paint benchmark renderer profile must not be a symbolic link.");
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  fs.mkdirSync(rendererProfile, { recursive: true });
  app.setPath("userData", userDataDir);
  app.setPath("sessionData", rendererProfile);
  if (fs.realpathSync(app.getPath("userData")) !== fs.realpathSync(userDataDir)) {
    throw new Error("[Zeros] transcript paint benchmark could not bind Electron userData to its fixture.");
  }
  if (fs.realpathSync(app.getPath("sessionData")) !== fs.realpathSync(rendererProfile)) {
    throw new Error("[Zeros] transcript paint benchmark could not bind Chromium sessionData to its fixture.");
  }
  return true;
}

module.exports = { bindTranscriptPaintBenchmarkProfile };
