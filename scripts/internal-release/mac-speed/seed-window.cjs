// Seed only Chromium's persisted navigation, before timing and without loading the app.
const { app, BrowserWindow } = require("electron");
const { join } = require("node:path");
const root = process.env.ZEROS_DATA_DIR;
app.setPath("userData", root);
app.setPath("sessionData", join(root, "electron"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  await win.loadURL(process.env.ELECTRON_RENDERER_URL + "/seed");
  const data = JSON.parse(process.env.ZEROS_SPEED_NAVIGATION);
  for (const [key, value] of Object.entries(data))
    await win.webContents.executeJavaScript("localStorage.setItem(" + JSON.stringify(key) + "," + JSON.stringify(JSON.stringify(value)) + ")");
  await win.webContents.session.flushStorageData();
  win.destroy();
  app.exit(0);
}).catch(() => app.exit(1));
