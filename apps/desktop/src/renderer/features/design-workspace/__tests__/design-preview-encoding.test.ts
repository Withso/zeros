import { describe, expect, it, vi } from "vitest";

import { downscaleDesignPreview, createDesignPreviewEncoder, type DesignPreviewEncodeReply, type DesignPreviewEncodeRequest } from "../state/design-preview-encoding";

function fakeWorker(answer: (request: DesignPreviewEncodeRequest) => DesignPreviewEncodeReply | null) {
  const listeners: Record<string, ((event: MessageEvent) => void)[]> = { message: [], error: [] };
  const worker = {
    posted: [] as DesignPreviewEncodeRequest[], terminated: false,
    postMessage(request: DesignPreviewEncodeRequest) {
      worker.posted.push(request);
      const reply = answer(request);
      if (reply) queueMicrotask(() => listeners.message.forEach(listener => listener({ data: reply } as MessageEvent)));
    },
    addEventListener(type: string, listener: (event: MessageEvent) => void) { listeners[type].push(listener); },
    terminate() { worker.terminated = true; },
    fail() { listeners.error.forEach(listener => listener({} as MessageEvent)); },
    reply(data: DesignPreviewEncodeReply) { listeners.message.forEach(listener => listener({ data } as MessageEvent)); },
  };
  return worker;
}

describe("design preview encoding", () => {
  it("encodes and downscales in one worker, matching replies to their requests", async () => {
    const worker = fakeWorker(request => ({ id: request.id, blob: new Blob([request.op]) }));
    const create = vi.fn(() => worker);
    const encoder = createDesignPreviewEncoder(create);
    const [encoded, reduced] = await Promise.all([encoder.encode(new Blob(["png"]), "overview"),
      encoder.downscale(new Blob(["png"]), 16, 12, "mini")]);
    expect([await encoded.text(), await reduced.text()]).toEqual(["encode", "downscale"]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(worker.posted.map(request => request.op)).toEqual(["encode", "downscale"]);
    expect(worker.posted[1]).toMatchObject({ width: 16, height: 12, level: "mini" });
  });

  it("spreads a burst of pictures over a bounded pool, starting another worker only when all are busy", async () => {
    const held: Array<() => void> = [];
    const workers: Array<ReturnType<typeof fakeWorker>> = [];
    const create = vi.fn(() => {
      const worker = fakeWorker(request => {
        held.push(() => worker.reply({ id: request.id, blob: new Blob([request.op]) }));
        return null;
      });
      workers.push(worker);
      return worker;
    });
    const encoder = createDesignPreviewEncoder(create, 3);
    const first = encoder.encode(new Blob(["png"]), "thumbnail");
    held.shift()!();
    await first;
    expect(create).toHaveBeenCalledTimes(1);
    const burst = Array.from({ length: 6 }, () => encoder.encode(new Blob(["png"]), "thumbnail"));
    expect(create).toHaveBeenCalledTimes(3);
    expect(workers.map(worker => worker.posted.length)).toEqual([3, 2, 2]);
    while (held.length) held.shift()!();
    expect((await Promise.all(burst)).length).toBe(6);
  });

  it("matches out-of-order replies and reuses an idle worker before starting another", async () => {
    const workers: Array<ReturnType<typeof fakeWorker>> = [];
    const create = vi.fn(() => {
      const worker = fakeWorker(() => null);
      workers.push(worker);
      return worker;
    });
    const encoder = createDesignPreviewEncoder(create, 3);
    const png = new Blob(["png"]);
    const first = encoder.encode(png, "thumbnail"), second = encoder.encode(png, "thumbnail");
    const [a, b] = [workers[0]!.posted[0]!, workers[1]!.posted[0]!];
    workers[1]!.reply({ id: b.id, blob: new Blob(["second"]) });
    expect(await (await second).text()).toBe("second");
    const third = encoder.encode(png, "thumbnail");
    expect(create).toHaveBeenCalledTimes(2);
    expect(workers.map(worker => worker.posted.length)).toEqual([1, 2]);
    workers[1]!.reply({ id: workers[1]!.posted[1]!.id, blob: new Blob(["third"]) });
    workers[0]!.reply({ id: a.id, blob: new Blob(["first"]) });
    expect(await Promise.all([first, third].map(async picture => (await picture).text()))).toEqual(["first", "third"]);
  });

  it("finishes every pending picture on this thread when one pooled worker dies", async () => {
    const workers: Array<ReturnType<typeof fakeWorker>> = [];
    const encoder = createDesignPreviewEncoder(() => {
      const worker = fakeWorker(() => null);
      workers.push(worker);
      return worker;
    }, 2);
    const png = new Blob(["png"]);
    const pending = [encoder.encode(png, "thumbnail"), encoder.encode(png, "thumbnail")];
    workers[1]!.fail();
    expect(await Promise.all(pending)).toEqual([png, png]);
    expect(workers.every(worker => worker.terminated)).toBe(true);
  });

  it("rejects a picture the worker could not encode", async () => {
    const encoder = createDesignPreviewEncoder(() => fakeWorker(request => ({ id: request.id, error: "bad picture" })));
    await expect(encoder.encode(new Blob(["png"]), "detail")).rejects.toThrow("bad picture");
  });

  it("finishes pending and later pictures on this thread when the worker dies or cannot start", async () => {
    // Without OffscreenCanvas the in-thread encoder keeps the PNG it was given.
    const worker = fakeWorker(() => null);
    const encoder = createDesignPreviewEncoder(() => worker);
    const png = new Blob(["png"]);
    const pending = encoder.encode(png, "overview");
    worker.fail();
    expect(await pending).toBe(png);
    expect(worker.terminated).toBe(true);
    expect(await encoder.encode(png, "overview")).toBe(png);
    expect(worker.posted).toHaveLength(1);
    const unavailable = createDesignPreviewEncoder(() => { throw new Error("no workers"); });
    expect(await unavailable.encode(png, "overview")).toBe(png);
    expect(await createDesignPreviewEncoder(null).encode(png, "overview")).toBe(png);
  });
});

it("converts the resized pixels once without decoding the intermediate miniature again", async () => {
  const bitmap = { width: 64, height: 48, close: vi.fn() };
  const decode = vi.fn(async () => bitmap);
  vi.stubGlobal("createImageBitmap", decode);
  vi.stubGlobal("OffscreenCanvas", class {
    getContext() { return { drawImage() {} }; }
    async convertToBlob({ type }: {type: string}) {
      return new Blob([type === "image/png" ? "longer" : "tiny"], { type });
    }
  });
  try {
    expect((await downscaleDesignPreview(new Blob(["input"]), 64, 48, "mini")).type).toBe("image/webp");
    expect(decode).toHaveBeenCalledOnce();
    expect(bitmap.close).toHaveBeenCalledOnce();
  } finally { vi.unstubAllGlobals(); }
});
