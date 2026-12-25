import { BrowserWindow, protocol, session, type WebContents } from "electron";
import { randomUUID } from "node:crypto";
import { rendererProcessOwners } from "./renderer-process-owners";
import { electronDesignCaptureAdmission } from "./design-capture-admission";
import { DESIGN_CAPTURE_SHEET_SCHEME, DESIGN_STATIC_RENDER_CSS, DESIGN_STATIC_RENDER_SCRIPT, designCaptureRasterSize, type DesignCaptureRequest } from "@zeros/protocol/design-capture";
import { designMeasureScript, drawDesignMeasurement, type DesignMeasurement } from "@zeros/design-runtime/agent-measure";
import { createElectronDesignBatchCapture, DESIGN_CAPTURE_RENDERER } from "./design-capture-batch";
import type { DesignRecorder } from "./design-recorder";
import { prepareDesignCaptureViewport, captureScaledDesignPng } from "../src/engine/design/capture-viewport";
import {
  startDesignCaptureService,
  type DesignCaptureService,
} from "../src/engine/design/capture-service";
import {
  sanitizeDesignFrameMarkup,
  insertDesignHeadMarkup,
} from "../src/engine/design/source";

/** An on-demand invisible authored renderer. This partition is never shared
 * with browser-use sessions, the app renderer, or user cookies. Each capture
 * owns and destroys its window; a closed Design canvas is not required. */
export async function startElectronDesignCapture(options: {
  /** Records frames for the recorded canvas in its own process; main decides. */
  recorder?: DesignRecorder | null;
} = {}): Promise<DesignCaptureService & { renderer: string; recorder?: string }> {
  const recorder = options.recorder ?? null;
  const partition = session.fromPartition(
    `zeros-design-capture-${randomUUID()}`,
    { cache: false },
  );
  partition.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  );
  partition.setPermissionCheckHandler(() => false);
  partition.on("will-download", (event) => event.preventDefault());
  // Batch sheets and their content-addressed stylesheets are served by this
  // partition's own handler from the batch being rendered; nothing else loads.
  partition.webRequest.onBeforeRequest((details, callback) => {
    callback({
      cancel: !details.url.startsWith("data:") && details.url !== "about:blank" &&
        !details.url.startsWith(`${DESIGN_CAPTURE_SHEET_SCHEME}://`),
    });
  });
  const batch = createElectronDesignBatchCapture(partition);
  /** Loads a frame in a hidden window of its own, reads it and destroys the window. */
  const inWindow = async <T>(input: Pick<DesignCaptureRequest, "html" | "width" | "height" | "colorScheme" | "layoutViewport" | "maxDimension">, signal: AbortSignal,
    read: (contents: WebContents, whileAlive: <V>(operation: Promise<V>) => Promise<V>) => Promise<T>): Promise<T> => {
    signal.throwIfAborted();
    const window = new BrowserWindow({
      show: false,
      focusable: false,
      skipTaskbar: true,
      width: input.width,
      height: input.height,
      useContentSize: true,
      webPreferences: {
        session: partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        // The host evaluates readiness. Authored execution is independently
        // disabled by sanitization and a leading script-src 'none' policy.
        javascript: true,
        webSecurity: true,
        webviewTag: false,
        backgroundThrottling: false,
        safeDialogs: true,
        devTools: false,
        spellcheck: false,
      },
    });
    rendererProcessOwners.track(window.webContents, "Design capture");
    // Electron can leave page evaluations pending after their WebContents is
    // destroyed. Native destruction is positive proof that the page is gone;
    // join it at every asynchronous step so cancellation can retire the slot.
    const retired = new Promise<void>((resolve) => {
      window.webContents.once("destroyed", () => resolve());
    });
    const whileAlive = <T>(operation: Promise<T>): Promise<T> => Promise.race([
      operation,
      retired.then(() => { throw signal.reason ?? new Error("Design capture document was destroyed."); }),
    ]);
    const destroy = () => {
      if (!window.isDestroyed()) window.destroy();
    };
    signal.addEventListener("abort", destroy, { once: true });
    try {
      window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      window.webContents.on("will-navigate", (event) => event.preventDefault());
      window.webContents.on("will-attach-webview", (event) =>
        event.preventDefault(),
      );
      const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';"><style>${DESIGN_STATIC_RENDER_CSS}html{color-scheme:${input.colorScheme}}</style>`;
      const html = insertDesignHeadMarkup(
        sanitizeDesignFrameMarkup(input.html),
        policy,
      );
      await whileAlive(window.loadURL(
        `data:text/html;charset=utf-8;base64,${Buffer.from(html).toString("base64")}`,
      ));
      signal.throwIfAborted();
      // Scope media preferences to this disposable page. Setting CSS
      // color-scheme alone does not change authored prefers-* media queries.
      // Navigate first: Electron may defer debugger commands before navigation.
      window.webContents.debugger.attach("1.3");
      await prepareDesignCaptureViewport(input, params => whileAlive(window.webContents.debugger.sendCommand("Emulation.setDeviceMetricsOverride", params)));
      await whileAlive(window.webContents.debugger.sendCommand(
        "Emulation.setEmulatedMedia",
        {
          media: "screen",
          features: [
            { name: "prefers-color-scheme", value: input.colorScheme },
            { name: "prefers-reduced-motion", value: "reduce" },
          ],
        },
      ));
      // The native window's default canvas is opaque. Preserve authored alpha
      // for text/transparent frames without overriding their CSS backgrounds.
      await whileAlive(window.webContents.debugger.sendCommand(
        "Emulation.setDefaultBackgroundColorOverride",
        { color: { r: 0, g: 0, b: 0, a: 0 } },
      ));
      signal.throwIfAborted();
      return await read(window.webContents, whileAlive);
    } finally {
      signal.removeEventListener("abort", destroy);
      destroy();
      await retired;
      await partition.clearStorageData();
    }
  };
  const service = await startDesignCaptureService((input, signal) => inWindow(input, signal, async (contents, whileAlive) => {
    // Evaluation is host-authored; CSP forbids authored scripts. SMIL,
    // marquees and media hold their opening state, as the canvas shows them.
    await whileAlive(contents.executeJavaScript(DESIGN_STATIC_RENDER_SCRIPT));
    // Decode data images/fonts before taking the exact viewport.
    await whileAlive(contents.executeJavaScript(
      `Promise.all([document.fonts.ready,...Array.from(document.images, image => image.decode().catch(()=>{}))]).then(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))`,
    ));
    signal.throwIfAborted();
    if (input.layoutViewport) {
      const bytes = await captureScaledDesignPng(input, params => whileAlive(contents.debugger.sendCommand("Page.captureScreenshot", params)));
      signal.throwIfAborted();
      return { bytes, renderer: DESIGN_CAPTURE_RENDERER };
    }
    const captured = await whileAlive(contents.capturePage(
      { x: 0, y: 0, width: input.width, height: input.height },
      { stayHidden: true, stayAwake: false },
    ));
    signal.throwIfAborted();
    const size = captured.getSize();
    const image =
      size.width === input.width && size.height === input.height
        ? captured
        : captured.resize({
            width: input.width,
            height: input.height,
            quality: "best",
          });
    return {
      bytes: image.toPNG(),
      renderer: DESIGN_CAPTURE_RENDERER,
    };
  }), electronDesignCaptureAdmission, batch, recorder?.record, (input, signal) => {
    const layoutViewport = { width: input.width, height: input.height };
    const { width, height } = designCaptureRasterSize(layoutViewport);
    return inWindow({ html: input.html, colorScheme: input.colorScheme, width, height, layoutViewport }, signal,
      async (contents, whileAlive) => drawDesignMeasurement(input, await whileAlive(contents.executeJavaScript(designMeasureScript(input.styles)) as Promise<DesignMeasurement>),
        (method, params) => whileAlive(contents.debugger.sendCommand(method, params))));
  });
  return { ...service, renderer: DESIGN_CAPTURE_RENDERER, ...(recorder ? { recorder: recorder.identity } : {}),
    async stop() { await service.stop(); batch.retire(); await recorder?.stop(); } };
}

/** The batch capture scheme must be standard and secure before app ready, so
 * sheet documents have an origin and frame policies can name the scheme. */
export function registerDesignCaptureSheetPrivileges(): void {
  protocol.registerSchemesAsPrivileged([{
    scheme: DESIGN_CAPTURE_SHEET_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: false, stream: false, corsEnabled: false },
  }]);
}
