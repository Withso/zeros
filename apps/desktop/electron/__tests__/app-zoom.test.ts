import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clampAppZoom, readPersistedAppZoom, setAppZoom, stepAppZoom } from "../app-zoom";

const dirs: string[] = [];
const tmp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-zoom-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe("app zoom", () => {
  it("keeps the zoom between 80 and 150 percent on a 10 percent step", () => {
    expect(clampAppZoom(0.5)).toBe(0.8);
    expect(clampAppZoom(2)).toBe(1.5);
    expect(clampAppZoom(1.1000000001)).toBe(1.1);
    expect(clampAppZoom("1.2")).toBeNull();
    expect(stepAppZoom(1, 1)).toBe(1.1);
    expect(stepAppZoom(0.8, -1)).toBe(0.8);
    expect(stepAppZoom(1.3, 0)).toBe(1);
  });

  it("applies a zoom and reads it back on the next launch", () => {
    const userData = tmp(), contents = { getZoomFactor: () => 1, setZoomFactor: vi.fn(), send: vi.fn() };
    expect(readPersistedAppZoom(userData)).toBeNull();
    setAppZoom(contents, userData, 1.2);
    expect(contents.setZoomFactor).toHaveBeenCalledWith(1.2);
    expect(contents.send).toHaveBeenCalledWith("zeros:event", { name: "app-zoom-changed", payload: 1.2 });
    expect(readPersistedAppZoom(userData)).toBe(1.2);
    fs.writeFileSync(path.join(userData, "zoom.json"), "{not json");
    expect(readPersistedAppZoom(userData)).toBeNull();
  });
});
