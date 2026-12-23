import { once } from "node:events";
import { createServer } from "node:http";
import { chromium, type Browser } from "@playwright/test";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
  WORKSPACE_CLIENT_PROTOCOL, checkWorkspaceRequest, negotiateWorkspaceSession,
  type WorkspaceScope, type WorkspaceSession,
} from "@zeros/protocol/workspace-client";

const scope: WorkspaceScope = {
  placement: "cloud", accountId: "member", deviceId: "device", owner: "organization",
  ownerId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222",
  projectId: "project", repositoryId: "second", chatId: "chat", accessRevision: "rev2",
};

it("negotiates a scoped read from Chromium using only the public browser WebSocket API", async () => {
  const bundle = await build({
    entryPoints: ["@zeros/protocol/workspace-client"], platform: "browser", target: "es2022",
    format: "iife", globalName: "workspaceClient", bundle: true, write: false,
  });
  // The page comes from the server itself: a browser lets a page that a test made up open no socket on this computer.
  const http = createServer((_, response) => { response.setHeader("content-type", "text/html").end("<!doctype html>"); });
  const server = new WebSocketServer({ server: http, path: "/fixture", maxPayload: 4096 });
  let browser: Browser | undefined;
  try {
    await once(http.listen(0, "127.0.0.1"), "listening");
    const address = http.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    const origin = `http://127.0.0.1:${address.port}`;
    const exchanges: string[] = [];
    server.on("connection", (socket, request) => {
      if (request.url !== "/fixture" || request.headers.origin !== origin || request.headers.authorization ||
          request.headers.cookie || socket.protocol !== WORKSPACE_CLIENT_PROTOCOL) return socket.close(1008);
      let session: WorkspaceSession | undefined;
      socket.on("message", bytes => {
        const input: unknown = JSON.parse(bytes.toString());
        if (!session) {
          const welcome = negotiateWorkspaceSession(input, scope, ["history"]);
          if (!welcome.ok) return socket.close(1008);
          session = welcome.value;
          exchanges.push("hello");
          return socket.send(JSON.stringify(session));
        }
        const read = checkWorkspaceRequest(session, input, Date.now());
        if (!read.ok || read.value.method !== "history") return socket.close(1008);
        exchanges.push(read.value.method);
        socket.send(JSON.stringify({
          scope, connectionId: session.connectionId, requestId: read.value.requestId,
          result: { method: "history", messages: [{ id: "item", role: "agent", text: "ready" }], before: null },
        }));
      });
    });

    browser = await chromium.launch();
    const page = await browser.newPage();
    await page.goto(origin + "/");
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    const result = await page.evaluate(async target => {
      const api = (window as unknown as { workspaceClient: typeof import("@zeros/protocol/workspace-client") }).workspaceClient;
      const socket = new WebSocket(`ws://${location.host}/fixture`, api.WORKSPACE_CLIENT_PROTOCOL);
      const exchange = (value: unknown) => new Promise<unknown>((resolve, reject) => {
        socket.onclose = () => reject(new Error("Fixture closed before reply"));
        socket.onmessage = event => resolve(JSON.parse(event.data));
        socket.send(JSON.stringify(value));
      });
      try {
        await new Promise<void>((resolve, reject) => {
          socket.onopen = () => resolve();
          socket.onerror = () => reject(new Error("Fixture unavailable"));
        });
        const session = await api.openWorkspaceReader(
          { connect: exchange, request: exchange, close: () => socket.close() }, target, ["history", "pending"],
        );
        if (!session.ok) throw new Error(session.code);
        const reader = session.value;
        const reply = await reader.read({ method: "history", limit: 1 });
        const unavailable = await reader.read({ method: "pending" });
        const retained = await reader.read({
          scope: { ...target, accountId: "previous" }, requestId: crypto.randomUUID(), connectionId: crypto.randomUUID(),
          method: "history", before: "previous", limit: 1,
        } as never);
        reader.close();
        return { capabilities: reader.capabilities, reply, unavailable, retained };
      } finally {
        socket.close();
      }
    }, scope);
    expect(result).toEqual({
      capabilities: ["history"],
      unavailable: { ok: false, code: "unsupported" },
      retained: { ok: false, code: "invalid-frame" },
      reply: { ok: true, value: { method: "history", messages: [{ id: "item", role: "agent", text: "ready" }], before: null } },
    });
    expect(exchanges).toEqual(["hello", "history"]);
  } finally {
    await browser?.close();
    for (const peer of server.clients) peer.terminate();
    await new Promise<void>(resolve => server.close(() => http.close(() => resolve())));
  }
});
