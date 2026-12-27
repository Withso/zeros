import { describe, expect, it, vi } from "vitest";
import { Script } from "node:vm";

import {
  browserActionLabel,
  browserAgentPointerOverlayScript,
  browserFaviconNavigationDisposition,
  browserFaviconFallbackNeeded,
  browserAgentNavigationDisposition,
  browserInputDisposition,
  browserInputStopsAgent,
  browserSideKeyDisposition,
  browserControlBarDisposition,
  browserAgentGlowPhase,
  normalizeBrowserAgentColor,
  normalizeBrowserAgentColors,
  browserElementActionLabel,
  browserNavigationPublishStatus,
  browserOperationNeedsReadySettlement,
  browserServiceInvocationBlockedReason,
  browserRendererEventIsCurrent,
  browserAgentActionStillOwnsPage,
  browserAgentWorkingOverlayScript,
  cancelBrowserTitleCandidate,
  commitBrowserTitleCandidate,
  browserInputTargetStillMatches,
  browserDomMarkers,
  browserPolicySnapshotIsCurrent,
  browserSessionShouldRemainAlive,
  browserSurfaceShouldBeVisible,
  browserSurfaceHoverAfterAttach,
  browserSurfaceCaptureDataUrl,
  captureBrowserSurface,
  BROWSER_PAGE_MARKS_SCRIPT_TIMEOUT_MS,
  restoreBrowserPageMarks,
  runBrowserPageMarksScript,
  browserSurfaceDetachAllowed,
  browserViewportAfterExplicitResize,
  browserViewportForAttachedBounds,
  browserViewportPresentation,
  normalizeBrowserViewBounds,
  normalizeBrowserViewBoundsForHost,
  queueBrowserTitleCandidate,
  shouldRevokeBrowserSurfaceForNavigation,
  usableBrowserDocument,
  createSharedBrowserWaiter,
  dispatchBrowserUserNavigation,
  fetchBrowserFaviconDataUrl,
  normalizedBrowserFaviconMime,
  orderedBrowserFaviconCandidates,
  parseBrowserKeyChord,
  safeBrowserSvgFavicon,
} from "../browser/surface";
import { CAPTURE_ABANDONED_MAX, CAPTURE_PAGE_TIMEOUT_MS } from "../capture-page-timeout";
import {
  browserControlBarCopy,
  canonicalBrowserOriginGrantKey,
} from "@zeros/protocol/browser-tools";

describe("Zeros native browser surface", () => {
  it("retains native hover across PiP resize but clears it when rehosted", () => {
    expect(browserSurfaceHoverAfterAttach(false, true)).toBe(true);
    expect(browserSurfaceHoverAfterAttach(true, true)).toBe(false);
  });

  it("draws the agent's cursor as an accent arrow with its name", () => {
    const script = browserAgentPointerOverlayScript(
      "__zeros-agent-pointer-0123456789abcdef01234567",
      { x: 120, y: 80, action: "click", updatedAt: 1 },
      "Claude Code",
      { accent: "hsl(217.86 100% 63.33%)", waiting: "#deb95c" },
    );

    expect(script).toContain('const version = "named-v3"');
    expect(script).toContain('"Claude Code"');
    expect(script).toContain("tag.textContent");
    expect(script).not.toContain("innerHTML = \"Claude");
    expect(script).toContain('"hsl(217.86 100% 63.33%)"');
    expect(script).toContain('stroke="#fff"');
    expect(script).toContain("prefers-reduced-motion: reduce");
    expect(script).toContain("duration: 360");
    expect(script).toContain("90ms ease-out");
    expect(script).not.toContain("rgba(103,80,255");
    expect(script).toContain("pointer-events:none");
    expect(() => new Script(script)).not.toThrow();
  });

  it("keeps a hostile agent name out of the cursor's markup", () => {
    const script = browserAgentPointerOverlayScript(
      "__zeros-agent-pointer-0123456789abcdef01234567",
      { x: 1, y: 1, action: "move", updatedAt: 1 },
      '"</span><img src=x onerror=alert(1)>',
    );
    expect(script).toContain(
      JSON.stringify('"</span><img src=x onerror=alert(1)>'),
    );
    expect(() => new Script(script)).not.toThrow();
  });

  it("fits PiP as a scaled desktop viewport while normal tabs stay 1:1", () => {
    expect(
      browserViewportPresentation(
        { x: 0, y: 0, width: 800, height: 556 },
        { width: 1_440, height: 1_000 },
        true,
      ),
    ).toEqual({
      viewport: { width: 1_440, height: 1_000 },
      zoomFactor: 5 / 9,
    });
    expect(
      browserViewportPresentation(
        { x: 0, y: 0, width: 800, height: 556 },
        { width: 1_440, height: 1_000 },
        false,
      ),
    ).toEqual({
      viewport: { width: 800, height: 556 },
      zoomFactor: 1,
    });
  });

  it("coalesces only the apex/www variant of an official Browser origin grant", () => {
    expect(canonicalBrowserOriginGrantKey("https://sarvam.ai")).toBe(
      "https://sarvam.ai",
    );
    expect(canonicalBrowserOriginGrantKey("https://www.sarvam.ai")).toBe(
      "https://sarvam.ai",
    );
    expect(canonicalBrowserOriginGrantKey("https://docs.sarvam.ai")).toBe(
      "https://docs.sarvam.ai",
    );
    expect(canonicalBrowserOriginGrantKey("http://www.sarvam.ai")).toBe(
      "http://sarvam.ai",
    );
    expect(canonicalBrowserOriginGrantKey("file:///tmp/page")).toBeNull();
  });

  it("accepts bounded SVG website icons while rejecting active SVG content", () => {
    expect(normalizedBrowserFaviconMime("image/svg+xml; charset=utf-8")).toBe(
      "image/svg+xml",
    );
    expect(normalizedBrowserFaviconMime("text/html; charset=utf-8")).toBeNull();
    expect(
      safeBrowserSvgFavicon(
        Buffer.from(
          '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>',
        ),
      ),
    ).toBe(true);
    expect(
      safeBrowserSvgFavicon(
        Buffer.from(
          '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        ),
      ),
    ).toBe(false);
    expect(
      safeBrowserSvgFavicon(
        Buffer.from(
          '<svg xmlns="http://www.w3.org/2000/svg"><style>path{fill:url(https://tracker.example/pixel)}</style><path/></svg>',
        ),
      ),
    ).toBe(false);
  });

  it("prefers page-advertised favicon artwork before generic origin fallbacks", () => {
    expect(
      orderedBrowserFaviconCandidates("https://www.sarvam.ai/developers", [
        "https://www.sarvam.ai/favicon.svg",
      ]),
    ).toEqual([
      "https://www.sarvam.ai/favicon.svg",
      "https://www.sarvam.ai/favicon.ico",
      "https://www.sarvam.ai/apple-touch-icon.png",
    ]);
  });

  it("falls back to the conventional SVG favicon when a page emits no favicon event", () => {
    expect(
      orderedBrowserFaviconCandidates("https://www.sarvam.ai/developers"),
    ).toEqual([
      "https://www.sarvam.ai/favicon.ico",
      "https://www.sarvam.ai/favicon.svg",
      "https://www.sarvam.ai/apple-touch-icon.png",
    ]);
  });

  it("accepts a favicon fetched by its validated request URL when Electron leaves Response.url blank", async () => {
    const fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      // Electron documents Response.url as incorrect for net.fetch/session.fetch.
      url: "",
      headers: new Headers({ "content-type": "image/png" }),
      arrayBuffer: async () => Uint8Array.from([1, 2, 3]).buffer,
    }));

    await expect(
      fetchBrowserFaviconDataUrl({
        url: "https://example.com/favicon.png",
        pageUrl: "https://example.com/dashboard",
        fetch,
        normalizeRaster: (bytes) => bytes,
      }),
    ).resolves.toBe("data:image/png;base64,AQID");
    expect(fetch).toHaveBeenCalledWith(
      "https://example.com/favicon.png",
      expect.objectContaining({ redirect: "manual" }),
    );
  });

  it("resolves a relative advertised favicon against its exact page URL", async () => {
    const fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "image/png" }),
      arrayBuffer: async () => Uint8Array.from([7, 8, 9]).buffer,
    }));

    await expect(
      fetchBrowserFaviconDataUrl({
        url: "../assets/favicon.png",
        pageUrl: "https://example.com/products/detail",
        fetch,
        normalizeRaster: (bytes) => bytes,
      }),
    ).resolves.toBe("data:image/png;base64,BwgJ");
    expect(fetch).toHaveBeenCalledWith(
      "https://example.com/assets/favicon.png",
      expect.objectContaining({ redirect: "manual" }),
    );
  });

  it("follows only bounded HTTP(S) favicon redirects and validates SVG before decoding", async () => {
    const redirectedFetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 302,
        headers: new Headers({ location: "/assets/icon.png" }),
        arrayBuffer: async () => new ArrayBuffer(0),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "image/png" }),
        arrayBuffer: async () => Uint8Array.from([4, 5, 6]).buffer,
      });
    await expect(
      fetchBrowserFaviconDataUrl({
        url: "https://example.com/favicon.ico",
        fetch: redirectedFetch,
        normalizeRaster: (bytes) => bytes,
      }),
    ).resolves.toBe("data:image/png;base64,BAUG");
    expect(redirectedFetch.mock.calls.map(([url]) => url)).toEqual([
      "https://example.com/favicon.ico",
      "https://example.com/assets/icon.png",
    ]);

    const unsafeSvg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    );
    const normalizeRaster = vi.fn((bytes: Buffer) => bytes);
    await expect(
      fetchBrowserFaviconDataUrl({
        url: "https://example.com/favicon.svg",
        fetch: async () => ({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "image/svg+xml" }),
          arrayBuffer: async () => unsafeSvg.buffer.slice(
            unsafeSvg.byteOffset,
            unsafeSvg.byteOffset + unsafeSvg.byteLength,
          ),
        }),
        normalizeRaster,
      }),
    ).resolves.toBeNull();
    expect(normalizeRaster).not.toHaveBeenCalled();
  });

  it("retains a confirmed favicon across same-origin routes and resets it at an origin boundary", () => {
    expect(
      browserFaviconNavigationDisposition({
        currentOrigin: "https://www.sarvam.ai",
        targetUrl: "https://www.sarvam.ai/developers",
        isMainFrame: true,
        isSameDocument: false,
      }),
    ).toBe("retain");
    expect(
      browserFaviconNavigationDisposition({
        currentOrigin: "https://sarvam.ai",
        targetUrl: "https://www.sarvam.ai/",
        isMainFrame: true,
        isSameDocument: false,
      }),
    ).toBe("reset");
    expect(
      browserFaviconNavigationDisposition({
        currentOrigin: "https://www.sarvam.ai",
        targetUrl: "https://cdn.sarvam.ai/embed",
        isMainFrame: false,
        isSameDocument: false,
      }),
    ).toBe("ignore");
  });

  it("does not let a generic load fallback supersede an advertised favicon request", () => {
    expect(
      browserFaviconFallbackNeeded({
        hasFavicon: false,
        currentGeneration: 4,
        resolvingGeneration: 4,
      }),
    ).toBe(false);
    expect(
      browserFaviconFallbackNeeded({
        hasFavicon: false,
        currentGeneration: 4,
        resolvingGeneration: 3,
      }),
    ).toBe(true);
    expect(
      browserFaviconFallbackNeeded({
        hasFavicon: true,
        currentGeneration: 4,
        resolvingGeneration: null,
      }),
    ).toBe(false);
  });

  it("gives up on a page snapshot that never answers and ignores it later", async () => {
    vi.useFakeTimers();
    try {
      let release!: (image: { toDataURL(): string; toJPEG(): Buffer }) => void;
      const contents = {
        capturePage: vi.fn(
          () => new Promise<{ toDataURL(): string; toJPEG(): Buffer }>((resolve) => { release = resolve; }),
        ),
      };
      const pending = captureBrowserSurface(contents, 1_000);
      await vi.advanceTimersByTimeAsync(CAPTURE_PAGE_TIMEOUT_MS);
      expect(await pending).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
      release({ toDataURL: () => "data:image/png;base64,LATE", toJPEG: () => Buffer.from("") });
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops starting page snapshots while hung ones pile up, until one answers", async () => {
    vi.useFakeTimers();
    try {
      const releases: Array<() => void> = [];
      const contents = {
        capturePage: vi.fn(
          () =>
            new Promise<{ toDataURL(): string; toJPEG(): Buffer }>((resolve) => {
              releases.push(() =>
                resolve({ toDataURL: () => "data:image/png;base64,AAAA", toJPEG: () => Buffer.from("") }),
              );
            }),
        ),
      };
      for (let index = 0; index < CAPTURE_ABANDONED_MAX; index += 1) {
        const pending = captureBrowserSurface(contents, 1_000);
        await vi.advanceTimersByTimeAsync(CAPTURE_PAGE_TIMEOUT_MS);
        expect(await pending).toBeNull();
      }
      expect(await captureBrowserSurface(contents, 1_000)).toBeNull();
      expect(contents.capturePage).toHaveBeenCalledTimes(CAPTURE_ABANDONED_MAX);
      // Another page is not held up by this one.
      const other = {
        capturePage: vi.fn(async () => ({
          toDataURL: () => "data:image/png;base64,BBBB",
          toJPEG: () => Buffer.from(""),
        })),
      };
      expect(await captureBrowserSurface(other, 1_000)).toBe("data:image/png;base64,BBBB");
      releases.shift()!();
      await vi.advanceTimersByTimeAsync(0);
      const next = captureBrowserSurface(contents, 1_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(contents.capturePage).toHaveBeenCalledTimes(CAPTURE_ABANDONED_MAX + 1);
      releases.at(-1)!();
      expect(await next).toBe("data:image/png;base64,AAAA");
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores the page's marks after a screenshot without waiting on a renderer that never answers", async () => {
    vi.useFakeTimers();
    try {
      // Electron settles executeJavaScript only on the renderer's reply: a hung
      // renderer, or one destroyed mid-call, never answers.
      const page = {
        isDestroyed: () => false,
        executeJavaScript: vi.fn((_code: string, _userGesture: boolean) => new Promise<unknown>(() => {})),
      };
      let settled = false;
      const restored = restoreBrowserPageMarks(page, ["remove annotations", "show agent marks"]).then(() => {
        settled = true;
      });
      // Both restores are asked for at once, in order, not one after the other.
      expect(page.executeJavaScript.mock.calls.map(([code]) => code)).toEqual([
        "remove annotations",
        "show agent marks",
      ]);
      await vi.advanceTimersByTimeAsync(BROWSER_PAGE_MARKS_SCRIPT_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await restored;
      expect(settled).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs page mark scripts best-effort: an answer, else nothing", async () => {
    const answering = {
      isDestroyed: () => false,
      executeJavaScript: vi.fn(async () => ({ ok: true })),
    };
    await expect(runBrowserPageMarksScript(answering, "draw")).resolves.toEqual({ ok: true });
    expect(answering.executeJavaScript).toHaveBeenCalledWith("draw", true);
    const failing = {
      isDestroyed: () => false,
      executeJavaScript: vi.fn(async () => {
        throw new Error("Script failed to execute");
      }),
    };
    await expect(runBrowserPageMarksScript(failing, "draw")).resolves.toBeUndefined();
    const throwing = {
      isDestroyed: () => false,
      executeJavaScript: vi.fn((): Promise<unknown> => {
        throw new Error("Render frame was disposed");
      }),
    };
    await expect(runBrowserPageMarksScript(throwing, "draw")).resolves.toBeUndefined();
    const destroyed = { isDestroyed: () => true, executeJavaScript: vi.fn() };
    await expect(runBrowserPageMarksScript(destroyed, "draw")).resolves.toBeUndefined();
    await restoreBrowserPageMarks(destroyed, ["show agent marks"]);
    expect(destroyed.executeJavaScript).not.toHaveBeenCalled();
  });

  it("returns a page snapshot taken within the deadline", async () => {
    const contents = {
      capturePage: vi.fn(async () => ({
        toDataURL: () => "data:image/png;base64,AAAA",
        toJPEG: () => Buffer.from(""),
      })),
    };
    expect(await captureBrowserSurface(contents, 1_000)).toBe("data:image/png;base64,AAAA");
  });

  it("shares concurrent native load waits and releases the key after settlement", async () => {
    let resolve!: () => void;
    const target = {};
    const waitOnce = vi.fn(
      () =>
        new Promise<void>((done) => {
          resolve = done;
        }),
    );
    const wait = createSharedBrowserWaiter(waitOnce);

    const first = wait(target);
    const second = wait(target);
    expect(first).toBe(second);
    expect(waitOnce).toHaveBeenCalledTimes(1);
    resolve();
    await first;
    await Promise.resolve();

    void wait(target);
    expect(waitOnce).toHaveBeenCalledTimes(2);
  });

  it("dispatches trusted chrome history controls synchronously without a snapshot wait", () => {
    const calls: string[] = [];
    const callbacks = {
      open: (url: string) => calls.push(`open:${url}`),
      back: () => calls.push("back"),
      forward: () => calls.push("forward"),
      reload: () => calls.push("reload"),
    };

    expect(
      dispatchBrowserUserNavigation({
        tool: "back",
        canGoBack: true,
        canGoForward: false,
        ...callbacks,
      }),
    ).toBe(true);
    expect(
      dispatchBrowserUserNavigation({
        tool: "forward",
        canGoBack: true,
        canGoForward: false,
        ...callbacks,
      }),
    ).toBe(false);
    expect(
      dispatchBrowserUserNavigation({
        tool: "open",
        url: "https://example.com/next",
        canGoBack: true,
        canGoForward: false,
        ...callbacks,
      }),
    ).toBe(true);
    expect(calls).toEqual(["back", "open:https://example.com/next"]);
  });

  it("keeps the agent glow out of native CDP hit testing and the user's cursor visible", () => {
    for (const phase of ["acting", "thinking", "waiting"] as const) {
      const script = browserAgentWorkingOverlayScript(
        "__zeros-agent-working-0123456789abcdef01234567",
        phase,
      );
      expect(script).toContain("pointer-events:none");
      expect(script).not.toContain("cursor:none");
      expect(script).not.toContain("pointer-events:auto");
      expect(script).toContain("position:fixed");
      expect(script).toContain("prefers-reduced-motion: reduce");
      expect(() => new Script(script)).not.toThrow();
    }
    const off = browserAgentWorkingOverlayScript(
      "__zeros-agent-working-0123456789abcdef01234567",
      "off",
    );
    expect(off).toContain('dataset.phase="off"');
    expect(() => new Script(off)).not.toThrow();
  });

  it("paints the glow from the renderer's token colours, yellow while waiting", () => {
    const colors = { accent: "hsl(217.86 100% 63.33%)", waiting: "#deb95c" };
    const acting = browserAgentWorkingOverlayScript("glow", "acting", colors);
    expect(acting).toContain("hsl(217.86 100% 63.33%) 60%");
    expect(acting).toContain("2.4s ease-in-out infinite alternate");
    expect(acting).not.toContain("#deb95c");
    const waiting = browserAgentWorkingOverlayScript("glow", "waiting", colors);
    expect(waiting).toContain("#deb95c 65%");
    expect(waiting).not.toContain("hsl(217.86");
    // Today's cyan wash is gone.
    expect(acting).not.toContain("rgba(21,174,229");
  });

  it("chooses the glow phase from ownership, status and surface", () => {
    const base = {
      actor: "agent" as const,
      status: "working" as const,
      pictureInPicture: false,
    };
    expect(browserAgentGlowPhase(base)).toBe("acting");
    expect(browserAgentGlowPhase({ ...base, status: "ready" })).toBe("thinking");
    expect(
      browserAgentGlowPhase({ ...base, status: "awaiting-confirmation" }),
    ).toBe("waiting");
    expect(browserAgentGlowPhase({ ...base, actor: "user" })).toBe("off");
    expect(browserAgentGlowPhase({ ...base, status: "closed" })).toBe("off");
    // Floats and PiPs never glow; the PiP card draws its own waiting ring.
    expect(browserAgentGlowPhase({ ...base, pictureInPicture: true })).toBe(
      "off",
    );
    expect(
      browserAgentGlowPhase({
        ...base,
        status: "awaiting-confirmation",
        pictureInPicture: true,
      }),
    ).toBe("off");
  });

  it("accepts only plain colour syntax for page decorations", () => {
    expect(normalizeBrowserAgentColor("#4489ff")).toBe("#4489ff");
    expect(normalizeBrowserAgentColor(" hsl(217.86 100% 63.33%) ")).toBe(
      "hsl(217.86 100% 63.33%)",
    );
    expect(normalizeBrowserAgentColor("hsl(\n 42.92 66.327% 61.569%\n)")).toBe(
      "hsl(\n 42.92 66.327% 61.569%\n)",
    );
    for (const hostile of [
      "red;}body{display:none",
      "url(https://x)",
      "var(--accent)",
      "#12345g",
      "rgb(1,2,3)\";alert(1)//",
      "",
      42,
    ]) {
      expect(normalizeBrowserAgentColor(hostile)).toBeNull();
    }
    expect(
      normalizeBrowserAgentColors({ accent: "#4489ff", waiting: "#deb95c" }),
    ).toEqual({ accent: "#4489ff", waiting: "#deb95c" });
    expect(
      normalizeBrowserAgentColors({ accent: "#4489ff", waiting: "nope" }),
    ).toBeNull();
    expect(normalizeBrowserAgentColors(null)).toBeNull();
  });

  it("names Take over and Resume on the page's control bar by state", () => {
    const working = {
      agentName: "Claude Code",
      state: {
        status: "working" as const,
        action: { sequence: 1, kind: "click" as const, label: "Clicking Continue…", startedAt: 1 },
      },
      paused: false,
    };
    expect(browserControlBarCopy(working)).toEqual({
      title: "Claude Code",
      detail: "Clicking Continue…",
      mode: "agent",
      takeOver: true,
      escapeHint: true,
    });
    expect(
      browserControlBarCopy({
        ...working,
        state: { status: "ready" },
      }).detail,
    ).toBe("Thinking…");
    expect(
      browserControlBarCopy({
        ...working,
        state: { status: "awaiting-confirmation" },
      }),
    ).toMatchObject({
      detail: "Waiting for approval",
      mode: "waiting",
      takeOver: false,
    });
    expect(browserControlBarCopy({ ...working, paused: true })).toEqual({
      title: "You’re in control",
      detail: "Claude Code is paused",
      mode: "paused",
      takeOver: false,
      escapeHint: false,
    });
  });

  it("keeps navigation/title events inside an in-flight agent action", () => {
    expect(
      browserNavigationPublishStatus({
        currentStatus: "working",
        activeOperations: 1,
      }),
    ).toBe("working");
    expect(
      browserNavigationPublishStatus({
        currentStatus: "ready",
        activeOperations: 0,
      }),
    ).toBe("ready");
  });

  it("commits only the latest loaded title candidate and cancels it on a new navigation", () => {
    const initial = { confirmed: "Old page", pending: null, generation: 0 };
    const hostname = queueBrowserTitleCandidate(initial, "NammaTN");
    const finalTitle = queueBrowserTitleCandidate(
      hostname,
      "Mines & minerals · NammaTN",
    );

    expect(
      commitBrowserTitleCandidate(finalTitle, hostname.generation, false),
    ).toBe(finalTitle);
    expect(
      commitBrowserTitleCandidate(finalTitle, finalTitle.generation, true),
    ).toBe(finalTitle);
    expect(
      commitBrowserTitleCandidate(finalTitle, finalTitle.generation, false),
    ).toEqual({
      confirmed: "Mines & minerals · NammaTN",
      pending: null,
      generation: finalTitle.generation,
    });
    expect(cancelBrowserTitleCandidate(finalTitle)).toEqual({
      confirmed: "Old page",
      pending: null,
      generation: finalTitle.generation + 1,
    });
  });

  it("locks direct page input for the complete agent-owned browser session", () => {
    // Ownership is turn-scoped: an idle gap between native batches is still
    // agent work, so the lock never expires on its own. Only the handoff paths
    // that publish `actor: "user"` release it.
    expect(browserInputDisposition({ actor: "agent" })).toBe("block");
    expect(
      browserInputDisposition({ actor: "agent", agentDispatched: false }),
    ).toBe("block");
    expect(browserInputDisposition({ actor: "user" })).toBe("allow");
    // Trusted input the host synthesized for the current agent action must not
    // be mistaken for user takeover by its own observer.
    expect(
      browserInputDisposition({ actor: "agent", agentDispatched: true }),
    ).toBe("allow");
  });

  it("stops the agent only on the user's own plain Esc", () => {
    const esc = {
      actor: "agent" as const,
      agentDispatched: false,
      type: "keyDown",
      key: "Escape",
      zerosBrowser: true,
    };
    expect(browserInputStopsAgent(esc)).toBe(true);
    // Before the Zeros browser, Esc did not take a page back.
    expect(browserInputStopsAgent({ ...esc, zerosBrowser: false })).toBe(false);
    // An Esc the agent sends itself must reach the page untouched.
    expect(browserInputStopsAgent({ ...esc, agentDispatched: true })).toBe(
      false,
    );
    expect(browserInputStopsAgent({ ...esc, actor: "user" })).toBe(false);
    expect(browserInputStopsAgent({ ...esc, type: "keyUp" })).toBe(false);
    expect(browserInputStopsAgent({ ...esc, key: "Enter" })).toBe(false);
    for (const modifier of ["meta", "control", "alt"] as const) {
      expect(browserInputStopsAgent({ ...esc, [modifier]: true })).toBe(false);
    }
  });

  it("gives ⌘B, ⌥⌘B and ⌘. to the page first, and to Zeros while an agent has the page's keys locked", () => {
    const press = { actor: "user" as const, agentDispatched: false, held: false, inMenuBar: true };
    expect(browserSideKeyDisposition(press)).toBe("pass");
    // Nobody would run what the page leaves.
    expect(browserSideKeyDisposition({ ...press, inMenuBar: false })).toBe("toggle");
    expect(browserSideKeyDisposition({ ...press, inMenuBar: false, held: true })).toBe("ignore");
    expect(browserSideKeyDisposition({ ...press, actor: "agent" })).toBe("toggle");
    // The agent's own key belongs to the page.
    expect(browserSideKeyDisposition({ ...press, actor: "agent", agentDispatched: true })).toBe("pass");
    // Held down, it would open and close the sidebar again and again.
    expect(browserSideKeyDisposition({ ...press, held: true })).toBe("ignore");
    expect(browserSideKeyDisposition({ ...press, actor: "agent", held: true })).toBe("ignore");
  });

  it("shows the Browser tab control bar only while an agent owns an attached workbench page", () => {
    const working = {
      actor: "agent" as const,
      status: "working" as const,
      attachedToTrustedWindow: true,
      surfaceId: "workbench:tab-1",
      zerosBrowser: true,
    };
    expect(browserControlBarDisposition(working)).toBe("show");
    // Before the Zeros browser, the tab had no control bar.
    expect(
      browserControlBarDisposition({ ...working, zerosBrowser: false }),
    ).toBe("remove");
    expect(
      browserControlBarDisposition({
        ...working,
        status: "awaiting-confirmation",
      }),
    ).toBe("show");
    // Ownership is turn-scoped, so the bar stays between actions.
    expect(browserControlBarDisposition({ ...working, status: "ready" })).toBe(
      "show",
    );
    // Control returning in place fades the bar out over the page.
    expect(browserControlBarDisposition({ ...working, actor: "user" })).toBe(
      "fade",
    );
    expect(
      browserControlBarDisposition({ ...working, actor: undefined }),
    ).toBe("fade");
    // A page leaving the tab takes the bar with it at once.
    expect(
      browserControlBarDisposition({ ...working, status: "closed" }),
    ).toBe("remove");
    expect(
      browserControlBarDisposition({
        ...working,
        attachedToTrustedWindow: false,
      }),
    ).toBe("remove");
    // Picture in picture keeps its own hover strip.
    expect(
      browserControlBarDisposition({
        ...working,
        surfaceId: "browser-agent-pip:conversation-1",
      }),
    ).toBe("remove");
    expect(browserControlBarDisposition({ ...working, surfaceId: null })).toBe(
      "remove",
    );
    // Taken over: the person drives, and the bar stays to offer Resume.
    expect(
      browserControlBarDisposition({ ...working, actor: "user", paused: true }),
    ).toBe("show");
    expect(
      browserControlBarDisposition({
        ...working,
        actor: "user",
        paused: true,
        status: "closed",
      }),
    ).toBe("remove");
  });

  it("keeps cross-site page navigation behind the website approval boundary", () => {
    const base = {
      actor: "agent" as const,
      currentOrigin: "https://example.com",
      targetOrigin: "https://accounts.example.net",
      isMainFrame: true,
      navigationApproval: "always-ask" as const,
      siteAllowed: false,
      preapprovedOrigin: null,
    };
    expect(browserAgentNavigationDisposition(base)).toBe("confirm");
    expect(
      browserAgentNavigationDisposition({
        ...base,
        preapprovedOrigin: "https://accounts.example.net",
      }),
    ).toBe("allow");
    expect(
      browserAgentNavigationDisposition({ ...base, siteAllowed: true }),
    ).toBe("allow");
    expect(
      browserAgentNavigationDisposition({
        ...base,
        navigationApproval: "always-allow",
      }),
    ).toBe("allow");
    expect(browserAgentNavigationDisposition({ ...base, actor: "user" })).toBe(
      "allow",
    );
    expect(
      browserAgentNavigationDisposition({ ...base, isMainFrame: false }),
    ).toBe("allow");
    expect(
      browserAgentNavigationDisposition({
        ...base,
        targetOrigin: "https://example.com",
      }),
    ).toBe("allow");
  });

  it("does not expire a visible browser surface or active operation", () => {
    expect(
      browserSessionShouldRemainAlive({
        activeOperations: 0,
        surfaceAttached: true,
      }),
    ).toBe(true);
    expect(
      browserSessionShouldRemainAlive({
        activeOperations: 1,
        surfaceAttached: false,
      }),
    ).toBe(true);
    expect(
      browserSessionShouldRemainAlive({
        activeOperations: 0,
        surfaceAttached: false,
      }),
    ).toBe(false);
  });

  it("ignores stale detach cleanup after the native page moves to another surface", () => {
    expect(browserSurfaceDetachAllowed("surface-main", "surface-main")).toBe(
      true,
    );
    expect(browserSurfaceDetachAllowed("surface-pip", "surface-main")).toBe(
      false,
    );
    expect(browserSurfaceDetachAllowed(null, "surface-main")).toBe(false);
  });

  it("keeps the live page visible while an approval card waits in chat", () => {
    expect(
      browserSurfaceShouldBeVisible({
        attachedToTrustedWindow: true,
        confirmationDepth: 1,
      }),
    ).toBe(true);
    expect(
      browserSurfaceShouldBeVisible({
        attachedToTrustedWindow: false,
        confirmationDepth: 1,
      }),
    ).toBe(false);
  });

  it("uses a bounded JPEG fallback when a lossless overlay capture is too large", () => {
    const oversizedPng = `data:image/png;base64,${"a".repeat(128)}`;
    const compactJpeg = Buffer.from("compact-overlay-capture");

    expect(
      browserSurfaceCaptureDataUrl(
        {
          toDataURL: () => oversizedPng,
          toJPEG: (quality) => {
            expect(quality).toBe(82);
            return compactJpeg;
          },
        },
        96,
      ),
    ).toBe(`data:image/jpeg;base64,${compactJpeg.toString("base64")}`);
  });

  it("fails closed when neither overlay capture encoding fits the IPC bound", () => {
    expect(
      browserSurfaceCaptureDataUrl(
        {
          toDataURL: () => `data:image/png;base64,${"a".repeat(128)}`,
          toJPEG: () => Buffer.alloc(128),
        },
        64,
      ),
    ).toBeNull();
  });

  it("captures without showing the page, and answers no capture when Chromium can't copy it", async () => {
    const png = "data:image/png;base64,AAAA";
    const capturePage = vi.fn(async () => ({
      toDataURL: () => png,
      toJPEG: () => Buffer.alloc(0),
    }));
    await expect(captureBrowserSurface({ capturePage }, 1024)).resolves.toBe(png);
    expect(capturePage).toHaveBeenCalledWith(undefined, {
      stayHidden: true,
      stayAwake: true,
    });

    capturePage.mockRejectedValueOnce(new Error("UnknownVizError"));
    await expect(captureBrowserSurface({ capturePage }, 1024)).resolves.toBeNull();
  });

  it("publishes concise action copy without leaking typed values", () => {
    expect(browserActionLabel("snapshot", {})).toBe("Reading page…");
    expect(browserActionLabel("scroll", { y: 720 })).toBe("Scrolling down…");
    expect(
      browserActionLabel("type", { text: "super secret", ref: "b2" }),
    ).toBe("Typing…");
    expect(browserActionLabel("open", { url: "https://example.com/a" })).toBe(
      "Opening example.com…",
    );
    expect(browserActionLabel("key", { key: "Enter" })).toBe("Pressing Enter…");
    expect(browserActionLabel("key", { key: "<script>" })).toBe(
      "Pressing a key…",
    );
    expect(browserActionLabel("select", { value: "secret" })).toBe(
      "Choosing an option…",
    );
    expect(browserActionLabel("wait", { text: "Done" })).toBe(
      "Waiting for the page…",
    );
  });

  it("parses only named keys and single characters as key chords", () => {
    expect(parseBrowserKeyChord("Enter")).toEqual({
      keyCode: "Enter",
      modifiers: [],
      text: "\r",
    });
    expect(parseBrowserKeyChord("shift+tab")).toEqual({
      keyCode: "Tab",
      modifiers: ["shift"],
      text: null,
    });
    expect(parseBrowserKeyChord("Cmd+A")).toEqual({
      keyCode: "A",
      modifiers: ["meta"],
      text: null,
    });
    expect(parseBrowserKeyChord("x")).toEqual({
      keyCode: "x",
      modifiers: [],
      text: "x",
    });
    expect(parseBrowserKeyChord("ArrowDown")?.keyCode).toBe("Down");
    expect(parseBrowserKeyChord("hello")).toBeNull();
    expect(parseBrowserKeyChord("Hyper+A")).toBeNull();
    expect(parseBrowserKeyChord("Shift+Shift+A")).toBeNull();
    expect(parseBrowserKeyChord("\u0007")).toBeNull();
    expect(parseBrowserKeyChord("")).toBeNull();
  });

  it("enriches visible element actions with bounded accessible labels", () => {
    expect(browserElementActionLabel("click", "  Explore   grants  ")).toBe(
      "Clicking Explore grants…",
    );
    expect(browserElementActionLabel("type", "Search the site")).toBe(
      "Typing in Search the site…",
    );
    expect(browserElementActionLabel("upload", "Evidence file")).toBe(
      "Uploading to Evidence file…",
    );
    expect(browserElementActionLabel("type", " \n ")).toBe("Typing…");
    expect(
      browserElementActionLabel("click", `Start ${"x".repeat(200)}`).length,
    ).toBeLessThanOrEqual(160);
  });

  it("accepts an exact renderer-owned rectangle", () => {
    expect(
      normalizeBrowserViewBounds({ x: 24, y: 80, width: 1_200, height: 720 }),
    ).toEqual({ x: 24, y: 80, width: 1_200, height: 720 });
  });

  it.each([
    [{ x: -1, y: 0, width: 100, height: 100 }],
    [{ x: 0.5, y: 0, width: 100, height: 100 }],
    [{ x: 0, y: 0, width: 0, height: 100 }],
    [{ x: 0, y: 0, width: 10_001, height: 100 }],
    [null],
  ])("rejects unsafe native-view bounds %#", (bounds) => {
    expect(normalizeBrowserViewBounds(bounds)).toBeNull();
  });

  it("maps renderer CSS pixels through the app zoom and keeps the guest inside the window", () => {
    expect(
      normalizeBrowserViewBoundsForHost(
        { x: 100, y: 80, width: 640, height: 480 },
        1.25,
        { width: 1_200, height: 900 },
      ),
    ).toEqual({ x: 125, y: 100, width: 800, height: 600 });
    expect(
      normalizeBrowserViewBoundsForHost(
        { x: 900, y: 80, width: 640, height: 480 },
        1,
        { width: 1_200, height: 900 },
      ),
    ).toBeNull();
    expect(
      normalizeBrowserViewBoundsForHost(
        { x: 100, y: 80, width: 640, height: 480 },
        Number.NaN,
        { width: 1_200, height: 900 },
      ),
    ).toBeNull();
  });

  it("uses the measured PiP rectangle as the live browser viewport", () => {
    expect(
      browserViewportForAttachedBounds({
        x: 120,
        y: 80,
        width: 760,
        height: 468,
      }),
    ).toEqual({ width: 760, height: 468 });
    expect(
      browserViewportForAttachedBounds({
        x: 12,
        y: 40,
        width: 280,
        height: 220,
      }),
    ).toEqual({ width: 280, height: 220 });
  });

  it("does not let an explicit resize desynchronize an attached live surface", () => {
    const attached = { width: 760, height: 468 };
    const requested = { width: 1_440, height: 1_000 };
    expect(browserViewportAfterExplicitResize(attached, requested, false)).toBe(
      attached,
    );
    expect(browserViewportAfterExplicitResize(attached, requested, true)).toBe(
      requested,
    );
  });

  it("blocks host invocations after Browser use is disabled even if the engine has an old binding", () => {
    expect(
      browserServiceInvocationBlockedReason({
        browserEnabled: false,
        trustedSurfaceAvailable: true,
      }),
    ).toBe("Browser use is disabled in Settings.");
    expect(
      browserServiceInvocationBlockedReason({
        browserEnabled: true,
        trustedSurfaceAvailable: false,
      }),
    ).toBe("Open the trusted Zeros window before using browser automation.");
    expect(
      browserServiceInvocationBlockedReason({
        browserEnabled: true,
        trustedSurfaceAvailable: true,
      }),
    ).toBeNull();
  });

  it("does not move a deferred browser event across a renderer reload", () => {
    expect(
      browserRendererEventIsCurrent({
        capturedEpoch: 4,
        currentEpoch: 4,
        sameWindow: true,
      }),
    ).toBe(true);
    expect(
      browserRendererEventIsCurrent({
        capturedEpoch: 4,
        currentEpoch: 5,
        sameWindow: true,
      }),
    ).toBe(false);
    expect(
      browserRendererEventIsCurrent({
        capturedEpoch: 4,
        currentEpoch: 4,
        sameWindow: false,
      }),
    ).toBe(false);
  });

  it("revokes on a renderer document replacement, not an embedded preview navigation", () => {
    expect(
      shouldRevokeBrowserSurfaceForNavigation({
        isMainFrame: true,
        isSameDocument: false,
      }),
    ).toBe(true);
    expect(
      shouldRevokeBrowserSurfaceForNavigation({
        isMainFrame: false,
        isSameDocument: false,
      }),
    ).toBe(false);
    expect(
      shouldRevokeBrowserSurfaceForNavigation({
        isMainFrame: true,
        isSameDocument: true,
      }),
    ).toBe(false);
  });

  it("does not let an agent click or type over a direct user takeover", () => {
    expect(browserAgentActionStillOwnsPage(7, 7)).toBe(true);
    expect(browserAgentActionStillOwnsPage(7, 8)).toBe(false);
  });

  it("revalidates the exact input semantics after a confirmation pause", () => {
    const password = {
      tagName: "INPUT",
      inputType: "password",
      label: "Account password",
    };
    expect(browserInputTargetStillMatches(password, password)).toBe(true);
    expect(
      browserInputTargetStillMatches(password, {
        ...password,
        inputType: "text",
      }),
    ).toBe(false);
    expect(
      browserInputTargetStillMatches(password, {
        ...password,
        label: "Public comment",
      }),
    ).toBe(false);
    expect(
      browserInputTargetStillMatches(password, {
        ...password,
        tagName: "TEXTAREA",
      }),
    ).toBe(false);
  });

  it("does not revive an invocation queued before a disable and re-enable", () => {
    expect(browserPolicySnapshotIsCurrent(4, 4)).toBe(true);
    expect(browserPolicySnapshotIsCurrent(4, 6)).toBe(false);
  });

  it("settles a failed semantic action that returned while still marked working", () => {
    expect(browserOperationNeedsReadySettlement("working")).toBe(true);
    expect(browserOperationNeedsReadySettlement("ready")).toBe(false);
    expect(browserOperationNeedsReadySettlement("awaiting-confirmation")).toBe(
      false,
    );
    expect(browserOperationNeedsReadySettlement("closed")).toBe(false);
  });

  it("names host DOM markers with an unguessable lease token", () => {
    expect(browserDomMarkers("0123456789abcdef01234567")).toEqual({
      refAttribute: "data-zeros-browser-ref-0123456789abcdef01234567",
      refScope: "0123456789abcdef01234567",
      pointerId: "__zeros-agent-pointer-0123456789abcdef01234567",
      annotationId: "__zeros-browser-annotations-0123456789abcdef01234567",
    });
    expect(() => browserDomMarkers("predictable")).toThrow(
      "browser DOM marker token",
    );
  });

  it("accepts a usable HTTPS document after a noisy load timeout", () => {
    expect(
      usableBrowserDocument({
        url: "https://example.com/dashboard",
        readyState: "interactive",
        hasDocumentElement: true,
      }),
    ).toBe(true);
  });

  it.each([
    [{ url: "about:blank", readyState: "complete", hasDocumentElement: true }],
    [
      {
        url: "file:///tmp/page",
        readyState: "complete",
        hasDocumentElement: true,
      },
    ],
    [
      {
        url: "https://example.com",
        readyState: "loading",
        hasDocumentElement: true,
      },
    ],
    [
      {
        url: "https://example.com",
        readyState: "complete",
        hasDocumentElement: false,
      },
    ],
  ])(
    "does not mistake an unusable document for a completed load %#",
    (state) => {
      expect(usableBrowserDocument(state)).toBe(false);
    },
  );
});
