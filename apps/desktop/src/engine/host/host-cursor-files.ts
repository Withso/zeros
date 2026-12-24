import { lstatSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { internalHostCursorFiles } from "../../../../../scripts/internal-host-runtimes.mjs";
import type { CursorHostFiles } from "../agents/adapters/cursor-sdk/host/host-client";
import { installedCursorRipgrep } from "./agent-releases";

declare const __ZEROS_HOST_PACKAGE__: boolean;
declare const __ZEROS_INTERNAL_CURSOR__: boolean;
declare const __ZEROS_INTERNAL_CURSOR_SANDBOX__: boolean;

const exe = (name: string, platform: NodeJS.Platform) => platform === "win32" ? `${name}.exe` : name;

const packaged = () => typeof __ZEROS_HOST_PACKAGE__ !== "undefined" && __ZEROS_HOST_PACKAGE__;

/** Zeros' own script, which every host package has: it loads whichever SDK it is given. */
const hostScript = () => packaged() ? join(__dirname, internalHostCursorFiles().script)
  : join(__dirname, "..", "agents", "adapters", "cursor-sdk", "host", "cursor-host.cjs");

/** The files of a session with the SDK that Zeros installed for this account at `sdkEntry`. */
export const installedCursorFiles = (sdkEntry: string): CursorHostFiles =>
  ({ script: hostScript(), runtime: process.execPath, sdkEntry, ripgrep: installedCursorRipgrep(sdkEntry) });

/**
 * The files a host's Cursor sessions run, each named here. In a host package
 * built with Cursor: the signed files beside the engine, which its launcher
 * verifies with the rest, run by the Node that runs the host; the sandbox
 * helper only where the build had one. A package built without Cursor has
 * none until one is installed. In a checkout: the sources and the installed SDK's platform files.
 */
export function hostCursorFiles(): CursorHostFiles | undefined {
  if (packaged()) {
    if (typeof __ZEROS_INTERNAL_CURSOR__ === "undefined" || !__ZEROS_INTERNAL_CURSOR__) return undefined;
    const names = internalHostCursorFiles();
    return {
      script: hostScript(), runtime: process.execPath, sdkEntry: join(__dirname, names.sdkEntry),
      ripgrep: join(__dirname, names.ripgrep),
      ...(typeof __ZEROS_INTERNAL_CURSOR_SANDBOX__ !== "undefined" && __ZEROS_INTERNAL_CURSOR_SANDBOX__
        ? { sandbox: join(__dirname, names.sandbox) } : {}),
    };
  }
  try {
    const require = createRequire(__filename);
    const sdkEntry = require.resolve("@cursor/sdk");
    const bin = join(dirname(createRequire(sdkEntry).resolve(`@cursor/sdk-${process.platform}-${process.arch}/package.json`)), "bin");
    const sandbox = join(bin, exe("cursorsandbox", process.platform));
    return {
      script: hostScript(),
      runtime: process.execPath, sdkEntry, ripgrep: join(bin, exe("rg", process.platform)),
      ...(isFile(sandbox) ? { sandbox } : {}),
    };
  } catch {
    return undefined;
  }
}

const isFile = (file: string) => !!lstatSync(file, { throwIfNoEntry: false })?.isFile();

/** A file a host's Cursor sessions name that isn't there; null when there is none to miss. */
export function missingHostCursorFile(files: CursorHostFiles | undefined): string | null {
  if (!files) return null;
  for (const file of [files.script, files.sdkEntry, files.ripgrep, ...(files.sandbox ? [files.sandbox] : [])])
    if (!isFile(file)) return file;
  return null;
}
