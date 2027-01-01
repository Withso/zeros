// ──────────────────────────────────────────────────────────
// electron-builder afterPack hook — deep ad-hoc resign
// ──────────────────────────────────────────────────────────
//
// Without a Developer ID, electron-builder's default ad-hoc sign is
// incomplete on arm64 Macs — macOS rejects it with "code has no
// resources but signature indicates they must be present" and the
// app silently exits on launch.
//
// Running `codesign --force --deep --sign -` re-signs the app
// bundle with a COMPLETE ad-hoc signature that seals all nested
// resources + frameworks. The user still needs
//   xattr -cr /Applications/Zeros.app
// to strip the quarantine flag on first install, but once that's
// done the app launches normally.
//
// When Apple Developer signing credentials are configured, set CSC_LINK and
// enable the signing keys in electron-builder.yml. This hook self-skips (see the CSC_LINK guard
// below) so it never clobbers the real Developer ID signature / notarization.
// ──────────────────────────────────────────────────────────

const { execFileSync } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");
const path = require("node:path");

const PLIST_BUDDY = "/usr/libexec/PlistBuddy";

// Numeric keys passed to electron-builder become objects instead of plist arrays.
// Patch the callback before signing so each channel owns only its own URL.
const CHANNEL_PLIST = {
  dev: { scheme: "zeros-dev", name: "Zeros Dev" },
  alpha: { scheme: "zeros-alpha", name: "Zeros Alpha" },
};

function patchChannelUrlScheme(appPath, ch) {
  const target = CHANNEL_PLIST[ch];
  if (!target) {
    throw new Error(
      `[afterPack] URL-scheme patch: no plist mapping for channel "${ch}" — ` +
        `add it to CHANNEL_PLIST (keep in lockstep with schemeForChannel()).`,
    );
  }
  const plist = path.join(appPath, "Contents", "Info.plist");
  const schemeKey = ":CFBundleURLTypes:0:CFBundleURLSchemes:0";
  const nameKey = ":CFBundleURLTypes:0:CFBundleURLName";
  const print = (key) =>
    execFileSync(PLIST_BUDDY, ["-c", `Print ${key}`, plist], {
      encoding: "utf8",
    }).trim();
  const set = (key, value) =>
    execFileSync(PLIST_BUDDY, ["-c", `Set ${key} ${value}`, plist], {
      stdio: "inherit",
    });

  let current;
  try {
    current = print(schemeKey);
  } catch (err) {
    throw new Error(
      `[afterPack] ${ch} URL-scheme patch: ${schemeKey} not found in ${plist} — ` +
        `electron-builder.yml's mac.extendInfo.CFBundleURLTypes changed shape. ` +
        `Fix the keypath so ${ch} can't register the prod zeros:// scheme. ` +
        `(${err instanceof Error ? err.message : err})`,
    );
  }
  // Idempotent + guarded: only rewrite the known base scheme, never guess.
  if (current !== "zeros" && current !== target.scheme) {
    throw new Error(
      `[afterPack] ${ch} URL-scheme patch: expected base scheme "zeros" at ` +
        `${schemeKey} but found "${current}" — refusing to guess.`,
    );
  }
  set(schemeKey, target.scheme);
  set(nameKey, target.name);
  const after = print(schemeKey);
  if (after !== target.scheme) {
    throw new Error(
      `[afterPack] ${ch} URL-scheme patch: verification failed — ${schemeKey} is ` +
        `"${after}", expected "${target.scheme}".`,
    );
  }
  // eslint-disable-next-line no-console
  console.log(`[afterPack] ${ch} URL scheme → ${target.scheme} (${plist})`);
}

// electron-builder names the updater's download folder after the package, so
// Zeros and Zeros Alpha got the same one, and the updater empties it whenever it
// meets the other app's download. Stable keeps the name that is installed
// everywhere. electron-builder writes the file before it calls this hook.
function separateUpdateFolder(appPath, ch, targets) {
  const file = path.join(appPath, "Contents", "Resources", "app-update.yml");
  let before;
  try {
    before = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (targets.some(({ name }) => name === "zip"))
      throw new Error(`[afterPack] ${ch} update folder: ${file} is missing.`);
    return;
  }
  const own = `updaterCacheDirName: zeros-${ch}-updater`;
  const after = before.replace(/^updaterCacheDirName: zeros-updater$/m, own);
  if (!after.split("\n").includes(own))
    throw new Error(`[afterPack] ${ch} update folder: no known updaterCacheDirName in ${file}.`);
  writeFileSync(file, after);
}

/** @type {import("electron-builder").AfterPackContext => Promise<void>} */
exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== "darwin") return;

  const appPath = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
  );

  const packChannel = process.env.ZEROS_CHANNEL;
  if (packChannel === "dev" && (context.packager.appInfo.id !== "com.zeros.dev" ||
      context.packager.appInfo.productFilename !== CHANNEL_PLIST.dev.name)) {
    throw new Error("An internal Mac build requires the Dev identity.");
  }
  if (packChannel && packChannel !== "stable") {
    patchChannelUrlScheme(appPath, packChannel);
    separateUpdateFolder(appPath, packChannel, context.targets ?? []);
  }

  // Signed path: when a Developer ID cert is configured, electron-builder will
  // apply a proper signature (in doSignAfterPack, after this hook) and notarize.
  // An ad-hoc re-sign here would be overwritten and could invalidate that — so
  // skip it. (The channel scheme patch above still applies: it runs before signing.)
  if (process.env.CSC_LINK) {
    // eslint-disable-next-line no-console
    console.log(
      "[afterPack] CSC_LINK set → skipping ad-hoc re-sign (Developer ID signing in effect)",
    );
    return;
  }

  // eslint-disable-next-line no-console
  console.log(`[afterPack] deep ad-hoc re-sign: ${appPath}`);
  try {
    execFileSync("codesign", ["--force", "--deep", "--sign", "-", appPath], {
      stdio: "inherit",
    });
  } catch (err) {
    // Surface the codesign failure — silent failure here means the
    // packaged app will mysteriously exit on launch with no log.
    throw new Error(
      `afterPack codesign failed: ${err instanceof Error ? err.message : err}`,
    );
  }
};
