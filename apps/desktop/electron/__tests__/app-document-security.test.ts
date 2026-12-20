import { expect, it, vi } from "vitest";
import { appDocumentPolicy, installAppDocumentPermissions } from "../app-document-security";

it("uses exact development origins and native main-frame ownership", () => {
  const policy = appDocumentPolicy({ devUrl: "http://localhost:5193", documentUrl: "file:///app/dist/index.html" });
  const request = { owned: true, isMainFrame: true, currentUrl: "http://localhost:5193/", requestingUrl: "http://localhost:5193/", requestingOrigin: "http://localhost:5193" };
  expect(policy.request(request)).toBe(true);
  for (const requestingUrl of ["", "null", "http://localhost:51930/", "http://localhost:5193.evil.test/", "file:///tmp/other.html", "data:text/html,hello"]) {
    expect(policy.request({ ...request, requestingUrl })).toBe(false);
  }
  expect(policy.request({ ...request, owned: false })).toBe(false);
  expect(policy.request({ ...request, isMainFrame: false })).toBe(false);
  expect(policy.request({ ...request, requestingOrigin: "null" })).toBe(false);
});

it("accepts only the packaged document with proven frame identity", () => {
  const policy = appDocumentPolicy({ documentUrl: "file:///app/dist/index.html" });
  const request = { owned: true, isMainFrame: true, currentUrl: "file:///app/dist/index.html#chat", requestingUrl: "file:///app/dist/index.html", requestingOrigin: "file://" };
  expect(policy.request(request)).toBe(true);
  for (const requestingUrl of ["file:///tmp/other.html", "file:///app/dist/index.html.evil", "file://foreign/app/dist/index.html", "null", ""]) {
    expect(policy.request({ ...request, requestingUrl })).toBe(false);
  }
  expect(policy.request({ ...request, currentUrl: "file:///tmp/other.html" })).toBe(false);
  expect(policy.request({ ...request, isMainFrame: undefined })).toBe(false);
});

// The default session outlives the main window: Electron still consults its permission handlers while the app quits,
// after the window is destroyed, when reading `win.webContents` throws "Object has been destroyed".
function fakeMainWindow() {
  let destroyed = false;
  const contents = {
    isDestroyed: () => destroyed,
    mainFrame: { url: "file:///app/dist/index.html" },
    session: {
      request: null as null | ((...args: unknown[]) => void),
      check: null as null | ((...args: unknown[]) => boolean),
      setPermissionRequestHandler(handler: (...args: unknown[]) => void) { this.request = handler; },
      setPermissionCheckHandler(handler: (...args: unknown[]) => boolean) { this.check = handler; },
    },
  };
  const win = {
    isDestroyed: () => destroyed,
    get webContents() {
      if (destroyed) throw new TypeError("Object has been destroyed");
      return contents;
    },
  };
  return { win, contents, destroy: () => { destroyed = true; } };
}

it("denies, without throwing, permission asks that arrive after the main window is destroyed", () => {
  const policy = appDocumentPolicy({ documentUrl: "file:///app/dist/index.html" });
  const frameAsks = { request: vi.fn(() => false), check: vi.fn(() => false), popup: vi.fn() };
  const { win, contents, destroy } = fakeMainWindow();
  installAppDocumentPermissions(win as never, policy, frameAsks);
  const details = { isMainFrame: true, requestingUrl: "file:///app/dist/index.html" };

  const live = vi.fn();
  contents.session.request!(contents, "fullscreen", live, details);
  expect(live).toHaveBeenCalledWith(true);
  expect(contents.session.check!(contents, "fullscreen", "file://", details)).toBe(true);

  destroy();
  const late = vi.fn();
  expect(() => contents.session.request!(contents, "fullscreen", late, details)).not.toThrow();
  expect(late).toHaveBeenCalledWith(false);
  expect(contents.session.check!(contents, "fullscreen", "file://", details)).toBe(false);
  expect(contents.session.check!(null, "fullscreen", "file://", details)).toBe(false);
  expect(frameAsks.request).not.toHaveBeenCalled();
});
