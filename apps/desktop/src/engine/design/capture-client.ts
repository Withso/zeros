import { createHash, randomUUID } from "node:crypto";
import type { DesignHeadlessRenderer } from "@zeros/design-web";
import {
  DESIGN_CAPTURE_MAX_DIMENSION,
  DESIGN_CAPTURE_PNG_BYTES,
  DESIGN_CAPTURE_TIMEOUT_MS,
  DesignCaptureCleanupUnconfirmedError,
  designCaptureReplySchema,
} from "@zeros/protocol/design-capture";
import { DESIGN_MEASURE_REPLY_BYTES, designMeasureReplySchema, type designMeasureRequestSchema, type DesignMeasurement } from "@zeros/design-runtime/agent-measure";
import type { z } from "zod";
import { assertDesignCapturePng } from "./capture-service";
import { prepareFrameRenderSource } from "./render-preparation";
import { readCanvas } from "./document-storage";
import { assertDesignThemeName } from "./document";
import { readDesignThemeCatalog } from "./themes";
import { withDesignTheme } from "./source";
import { WaitingLine } from "./waiting-line";

const inherited = {
  url: process.env.ZEROS_DESIGN_CAPTURE_URL,
  token: process.env.ZEROS_DESIGN_CAPTURE_TOKEN,
  renderer: process.env.ZEROS_DESIGN_CAPTURE_RENDERER,
  recorder: process.env.ZEROS_DESIGN_CAPTURE_RECORDER,
};
// Main/worker authority is never ambient authority in an agent subprocess.
// This module is loaded before the native gateway can admit an execution.
delete process.env.ZEROS_DESIGN_CAPTURE_URL;
delete process.env.ZEROS_DESIGN_CAPTURE_TOKEN;
delete process.env.ZEROS_DESIGN_CAPTURE_RENDERER;
delete process.env.ZEROS_DESIGN_CAPTURE_RECORDER;
export interface DesignCaptureConfig {
  url: string;
  token: string;
  /** The renderer the host's batch replies name, when the app supplies it at launch. */
  renderer?: string;
  /** Set when the host can also record frames as Skia pictures (/record):
   * the recorder identity its replies name. */
  recorder?: string;
}
let configuredHost: DesignCaptureConfig | undefined;
let hostLifetime = new AbortController();
export function designHostSignal(signal?: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([hostLifetime.signal, signal]) : hostLifetime.signal;
}
/** Engine/main ownership only; this setter is never a bridge or tool method. */
export function setDesignCaptureConfig(
  value: DesignCaptureConfig | undefined,
): void {
  hostLifetime.abort();
  hostLifetime = new AbortController();
  configuredHost = value;
}
export function resolveDesignCaptureConfig(
  input: { url?: string; token?: string; renderer?: string; recorder?: string } = configuredHost ?? inherited,
): DesignCaptureConfig | null {
  if (!input.url || !input.token || !/^[a-f0-9]{64}$/.test(input.token))
    return null;
  const renderer = input.renderer !== undefined && /^[A-Za-z0-9._/-]{1,128}$/.test(input.renderer) ? input.renderer : undefined;
  const recorder = input.recorder !== undefined && /^[A-Za-z0-9._/-]{1,128}$/.test(input.recorder) ? input.recorder : undefined;
  try {
    const url = new URL(input.url);
    if (
      url.protocol !== "http:" ||
      url.hostname !== "127.0.0.1" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/"
    )
      return null;
    return { url: url.origin, token: input.token, ...(renderer === undefined ? {} : { renderer }), ...(recorder === undefined ? {} : { recorder }) };
  } catch {
    return null;
  }
}

export interface DesignEvidenceRenderer extends DesignHeadlessRenderer {
  renderComposed?(
    input: Parameters<DesignHeadlessRenderer["render"]>[0] & {
      html: string;
      sourceVersion: string;
      rasterSize?: { width: number; height: number };
    },
  ): ReturnType<DesignHeadlessRenderer["render"]>;
}

async function readBounded(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Design capture returned no evidence.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > limit)
        throw new Error("Design capture response exceeds its byte limit.");
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

function waitForCapacity(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const abort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** Only one call at a time asks the host for its slot. A refused one pauses
 * before it asks again, so newer ones would overtake it every time. */
const askingForSlot = new WaitingLine(1);

/** The host renders one capture at a time and refuses the rest. A canvas
 * preview may hold the slot for one render, so an explicit capture waits
 * for it, bounded by the longest render, instead of failing. */
async function postWhenFree(post: () => Promise<Response>, signal: AbortSignal): Promise<Response> {
  const deadline = Date.now() + DESIGN_CAPTURE_TIMEOUT_MS;
  const late = AbortSignal.timeout(DESIGN_CAPTURE_TIMEOUT_MS);
  let leave: () => void;
  try {
    leave = askingForSlot.take() ?? await askingForSlot.wait(AbortSignal.any([signal, late]));
  } catch (error) {
    if (error === late.reason) return new Response(null, { status: 429 });
    throw error;
  }
  // A call that is called off holds nobody up, also while its host is silent.
  signal.addEventListener("abort", leave, { once: true });
  try {
    let response = await post();
    for (
      let delay = 100;
      response.status === 429 && Date.now() + delay < deadline;
      delay = Math.min(delay * 2, 1_000)
    ) {
      await response.body?.cancel();
      await waitForCapacity(delay, signal);
      response = await post();
    }
    return response;
  } finally {
    signal.removeEventListener("abort", leave);
    leave();
  }
}

export class DesignBrowserBusyError extends Error {
  constructor() { super("The browser is busy."); }
}

/** Where a composed frame's layers are drawn, with its picture when one is
 * asked for, from this computer's browser host, or null when it has none. */
export async function measureDesignFrame(
  input: Omit<z.input<typeof designMeasureRequestSchema>, "version">,
  requested?: AbortSignal,
  config: DesignCaptureConfig | null = resolveDesignCaptureConfig(),
): Promise<DesignMeasurement | null> {
  if (!config) return null;
  const signal = designHostSignal(requested);
  const body = JSON.stringify({ version: 1, ...input });
  const response = await postWhenFree(() => fetch(`${config.url}/measure`, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
    redirect: "error",
    // The host ends the work and frees its page when this connection closes.
    signal: AbortSignal.any([signal, AbortSignal.timeout(DESIGN_CAPTURE_TIMEOUT_MS + 5_000)]),
    body,
  }), signal);
  if (!response.ok) {
    await response.body?.cancel();
    throw response.status === 429 ? new DesignBrowserBusyError() : new Error("This frame could not be measured.");
  }
  const { version: _version, revision, ...measurement } = designMeasureReplySchema.parse(JSON.parse(await readBounded(response, DESIGN_MEASURE_REPLY_BYTES)));
  if (revision !== input.revision) throw new Error("Another version of this frame was measured.");
  return measurement;
}

export function createDesignCaptureRenderer(
  workspacePath: string,
  config: DesignCaptureConfig | null = resolveDesignCaptureConfig(),
  fetchImpl: typeof fetch = fetch,
  options: {
    /** The caller already refused themes the canvas does not offer. */
    themeChecked?: boolean;
    /** Wait for a busy capture slot (the default). Background previews pass
     * false: they yield the slot and ask again on their own schedule. */
    capacityRetry?: boolean;
  } = {},
): DesignEvidenceRenderer | undefined {
  if (!config) return undefined;
  const desktop = designHostSignal();
  const renderComposed: NonNullable<
    DesignEvidenceRenderer["renderComposed"]
  > = async ({ state, viewport, signal: requested, html, sourceVersion, rasterSize }) => {
    const signal = requested ? AbortSignal.any([desktop, requested]) : desktop;
    signal?.throwIfAborted();
    const composed = { sanitized: html, sourceVersion };
    const raster = rasterSize ?? viewport;
    const body = JSON.stringify({
      version: 1,
      html: composed.sanitized,
      revision: state.revision,
      width: raster.width,
      height: raster.height,
      ...(raster.width !== viewport.width || raster.height !== viewport.height
        ? {
            layoutViewport: { width: viewport.width, height: viewport.height },
            // A preview raster below the default bound names its bound, so
            // the host computes the same scale (designCaptureRasterSize).
            ...(Math.max(raster.width, raster.height) < DESIGN_CAPTURE_MAX_DIMENSION
              ? { maxDimension: Math.max(raster.width, raster.height) } : {}),
          } : {}),
      colorScheme: viewport.colorScheme,
    });
    const post = async () => {
      signal?.throwIfAborted();
      const jobId = randomUUID();
      const deadline = String(Date.now() + DESIGN_CAPTURE_TIMEOUT_MS);
      let settled = false;
      let cancellation: Promise<void> | null = null;
      const transport = new AbortController();
      const cancel = () => {
        cancellation ??= fetchImpl(`${config.url}/capture/${jobId}`, {
          method: "DELETE", headers: { Authorization: `Bearer ${config.token}`, "X-Zeros-Design-Deadline": deadline }, redirect: "error",
          signal: AbortSignal.timeout(DESIGN_CAPTURE_TIMEOUT_MS + 5_000),
        }).then(async (response) => {
          if (!response.ok) { await response.body?.cancel(); throw new DesignCaptureCleanupUnconfirmedError(); }
          if ((await response.json() as { settled?: unknown }).settled !== true) throw new DesignCaptureCleanupUnconfirmedError();
        }).finally(() => {
          // Cleanup acknowledgement owns cancellation. Once it has settled,
          // a missing POST reply must not keep the caller or its socket alive.
          // An unconfirmed retirement still poisons admission below.
          transport.abort(signal?.reason);
        });
        void cancellation.catch(() => {});
      };
      signal?.addEventListener("abort", cancel, { once: true });
      let outcome: { response: Response } | { error: unknown };
      try {
        const response = await fetchImpl(`${config.url}/capture`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.token}`,
        "Content-Type": "application/json",
        "X-Zeros-Design-Job": jobId,
        "X-Zeros-Design-Deadline": deadline,
        "X-Zeros-Design-Priority": options.capacityRetry === false ? "optional" : "explicit",
      },
      redirect: "error",
      // Caller abort joins native retirement before aborting this transport.
      // A missing host reply also needs a finite deadline; transport failure
      // still joins cancellation and never establishes retirement by itself.
      signal: AbortSignal.any([transport.signal, AbortSignal.timeout(DESIGN_CAPTURE_TIMEOUT_MS + 5_000)]),
      body,
        });
        settled = true; // The host sends headers only after render/cleanup.
        if (signal?.aborted) { await response.body?.cancel(); signal.throwIfAborted(); }
        outcome = { response };
      } catch (error) {
        // A broken response is not evidence that the host disposed its window.
        // Ask the authenticated job endpoint to cancel and join cleanup.
        cancel();
        outcome = { error };
      } finally {
        signal?.removeEventListener("abort", cancel);
      }
      try { await cancellation; }
      catch { if (!settled) throw new DesignCaptureCleanupUnconfirmedError(); }
      if ("error" in outcome) throw outcome.error;
      return outcome.response;
    };
    const response = options.capacityRetry === false ? await post() : await postWhenFree(post, signal);
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(
        response.status === 429
          ? "Design capture capacity reached. Try again when the active render finishes."
          : "Design capture host is unavailable or could not render this revision.",
      );
    }
    const text = await readBounded(response, Math.ceil((DESIGN_CAPTURE_PNG_BYTES * 4) / 3) + 4096);
    signal.throwIfAborted();
    const reply = designCaptureReplySchema.parse(JSON.parse(text));
    if (
      reply.revision !== state.revision ||
      reply.width !== raster.width ||
      reply.height !== raster.height
    )
      throw new Error(
        "Design capture returned a different source or viewport.",
      );
    const bytes = Buffer.from(reply.data, "base64");
    assertDesignCapturePng(bytes, raster.width, raster.height);
    return {
      mimeType: "image/png",
      bytes,
      width: reply.width,
      height: reply.height,
      revision: state.revision,
      metadata: {
        renderer: reply.renderer,
        sourceVersion: composed.sourceVersion,
        htmlSha256: createHash("sha256")
          .update(composed.sanitized)
          .digest("hex"),
        pngSha256: createHash("sha256").update(bytes).digest("hex"),
        networkDisabled: true,
        authoredJavaScriptDisabled: true,
        deviceScaleFactor: 1,
        viewportWidth: viewport.width,
        viewportHeight: viewport.height,
        reducedMotion: true,
      },
    };
  };
  return {
    renderComposed,
    async render(input) {
      input.signal?.throwIfAborted();
      // API captures use the same default as the canvas, or a theme the canvas
      // Themes control offers (as `design capture --theme` does). Read the
      // theme and imported styles from one canvas snapshot; renderComposed
      // callers have already chosen their theme (an explicit CLI preview).
      const canvas = await readCanvas(workspacePath).catch(() => undefined);
      input.signal?.throwIfAborted();
      if (input.theme !== undefined && !options.themeChecked)
        await assertDesignThemeName(workspacePath, input.theme);
      input.signal?.throwIfAborted();
      const theme = input.theme ?? (canvas ? readDesignThemeCatalog(canvas).baseId : null);
      const composed = await prepareFrameRenderSource(
        workspacePath,
        input.state.files[input.state.entryFile]!,
        input.viewport,
        input.state.files,
        undefined,
        input.state.entryFile,
        canvas,
      );
      input.signal?.throwIfAborted();
      return renderComposed({
        ...input,
        html: theme === null ? composed.sanitized : withDesignTheme(composed.sanitized, theme),
        sourceVersion: composed.sourceVersion,
      });
    },
  };
}
