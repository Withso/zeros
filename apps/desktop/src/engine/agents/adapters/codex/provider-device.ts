import { randomUUID } from "node:crypto";
import { normalizeExternalHttpUrl } from "@zeros/protocol/external-url";
import type {
  CodexProviderCommand,
  ProviderDevice,
  ProviderResult,
} from "@zeros/protocol/codex-providers";
import type { CodexAppServerHandle } from "./app-server";
import type { GatewayOAuthLoginResponse } from "./generated/v2/GatewayOAuthLoginResponse";

export type DeviceHandoff = {
  prompt: (value: Omit<ProviderDevice, "ticket">) => void;
  signal: AbortSignal;
};

/** The process receiving gatewayOAuth/login owns the device poll and cancel. Hold
 * its utility boundary until completion, cancellation, or the checkout expires. */
export async function runDeviceLogin(
  runtime: CodexAppServerHandle,
  id: string,
  handoff: DeviceHandoff,
): Promise<ProviderResult> {
  if (handoff.signal.aborted) throw new Error("Device sign-in cancelled.");
  let settle!: (status: "succeeded" | "failed") => void;
  const done = new Promise<"succeeded" | "failed">((resolve) => {
    settle = resolve;
  });
  const cancel = () => settle("failed");
  handoff.signal.addEventListener("abort", cancel, { once: true });
  let loginId: string | undefined;
  const early = new Map<string, "succeeded" | "failed">();
  const unsubscribe = runtime.onNotificationTyped(
    "account/gatewayOAuth/changed",
    (event) => {
      if (
        event.providerId !== id ||
        !event.loginId ||
        (event.status !== "succeeded" && event.status !== "failed")
      )
        return;
      if (!loginId) early.set(event.loginId, event.status);
      else if (loginId === event.loginId) settle(event.status);
    },
  );
  try {
    const { prompt } = await runtime.requestTyped<
      "account/gatewayOAuth/login",
      GatewayOAuthLoginResponse
    >(
      "account/gatewayOAuth/login",
      { modelProvider: id, deviceAuth: true },
      { timeoutMs: 20_000 },
    );
    const url = prompt && normalizeExternalHttpUrl(prompt.verificationUrl);
    if (
      !url ||
      !prompt?.loginId ||
      !prompt.userCode ||
      prompt.userCode.length > 64
    )
      throw new Error("No device prompt.");
    loginId = prompt.loginId;
    const completed = early.get(loginId);
    early.clear();
    if (completed) settle(completed);
    if (!handoff.signal.aborted)
      handoff.prompt({ userCode: prompt.userCode, verificationUrl: url });
    const status = await done;
    if (handoff.signal.aborted)
      await runtime.requestTyped(
        "account/gatewayOAuth/cancel",
        undefined,
        { timeoutMs: 3000 },
      );
    return { status };
  } finally {
    unsubscribe();
    handoff.signal.removeEventListener("abort", cancel);
  }
}

type Perform = (
  command: CodexProviderCommand,
  handoff?: DeviceHandoff,
) => Promise<ProviderResult>;
export class ProviderDeviceSession {
  private active?: {
    ticket: string;
    controller: AbortController;
    status: "waiting" | "succeeded" | "failed";
  };

  dispose() {
    this.active?.controller.abort();
    this.active = undefined;
  }

  async run(
    command: CodexProviderCommand,
    perform: Perform,
  ): Promise<ProviderResult> {
    if (command.op === "deviceStatus" || command.op === "deviceCancel") {
      if (!this.active || command.ticket !== this.active.ticket)
        return { status: "failed" };
      if (command.op === "deviceCancel") {
        this.dispose();
        return { ok: true };
      }
      return { status: this.active.status };
    }
    if (command.op !== "deviceStart") return perform(command);
    if (this.active?.status === "waiting")
      throw new Error("Another device sign-in is in progress.");
    const flow = (this.active = {
      ticket: randomUUID(),
      controller: new AbortController(),
      status: "waiting" as "waiting" | "succeeded" | "failed",
    });
    const timer = setTimeout(() => flow.controller.abort(), 10 * 60_000);
    timer.unref();
    return new Promise<ProviderDevice>((resolve, reject) => {
      void perform(command, {
        signal: flow.controller.signal,
        prompt: (value) => resolve({ ...value, ticket: flow.ticket }),
      })
        .then((result) => {
          flow.status =
            "status" in result && result.status === "succeeded"
              ? "succeeded"
              : "failed";
        })
        .catch(() => {
          flow.status = "failed";
        })
        .finally(() => {
          clearTimeout(timer);
          reject(new Error("Could not start device sign-in."));
        });
    });
  }
}
