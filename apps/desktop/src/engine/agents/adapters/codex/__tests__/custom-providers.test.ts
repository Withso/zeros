import { expect, it, vi } from "vitest";
import { manageCodexProviders } from "../custom-providers";

const gateway = {
  id: "example",
  name: "Example",
  canEdit: true,
  baseUrl: "https://gateway.example/v1",
  settings: {
    type: "customGateway",
    auth: { mode: "environmentVariable", envKey: "GATEWAY_KEY" },
  },
};

it("hides settings on method-not-found and surfaces other discovery errors", async () => {
  for (const [code, missing] of [
    [-32601, true],
    [-32000, false],
  ] as const) {
    const runtime = {
      requestTyped: vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error("private runtime detail"), { code }),
        ),
    };
    const result = manageCodexProviders(runtime as never, { op: "list" });
    if (missing)
      await expect(result).resolves.toMatchObject({ supported: false });
    else await expect(result).rejects.toThrow("Could not read Codex providers");
  }
});

it("enforces native edit and default permissions before any write", async () => {
  const runtime = {
    requestTyped: vi.fn().mockResolvedValue({
      data: [{ ...gateway, canEdit: false }],
      defaultProviderId: "openai",
      canChangeDefault: false,
    }),
  };
  for (const op of ["remove", "default"] as const)
    await expect(
      manageCodexProviders(runtime as never, { op, id: gateway.id }),
    ).rejects.toThrow();
  expect(
    runtime.requestTyped.mock.calls.every(
      ([method]) => method === "modelProvider/list",
    ),
  ).toBe(true);
});

it("never forwards key values or credential-bearing endpoints to native configuration", async () => {
  for (const patch of [
    { envKey: "sk-secret-fixture" },
    { baseUrl: "https://user:secret@example.test" },
    { baseUrl: "https://example.test/?token=secret" },
  ]) {
    const runtime = { requestTyped: vi.fn() };
    await expect(
      manageCodexProviders(runtime as never, {
        op: "gateway",
        name: "Example",
        baseUrl: "https://example.test",
        ...patch,
      }),
    ).rejects.toThrow();
    expect(runtime.requestTyped).not.toHaveBeenCalled();
  }
});

it.each([
  [
    { op: "bedrock", id: "amazon-bedrock-runtime", region: "us-east-1" },
    "account/bedrock/setup",
  ],
  [
    { op: "vertex", projectId: "zeros-fixture", location: "global" },
    "account/gcp/setup",
  ],
])(
  "saves cloud provider configuration without implicitly changing the user's default",
  async (command, setupMethod) => {
    const runtime = {
      requestTyped: vi.fn(async (method: string) =>
        method === "modelProvider/list"
          ? { data: [], defaultProviderId: "openai", canChangeDefault: false }
          : {},
      ),
    };
    await manageCodexProviders(runtime as never, command);
    expect(runtime.requestTyped.mock.calls.map(([method]) => method)).toEqual([
      "modelProvider/list",
      "modelProvider/config/write",
    ]);
    await expect(
      manageCodexProviders(runtime as never, {
        ...(command as object),
        makeDefault: true,
      }),
    ).rejects.toThrow();
    expect(
      runtime.requestTyped.mock.calls.map(([method]) => method),
    ).not.toContain(setupMethod);
  },
);

it("preserves case in environment variable names when writing and reading gateways", async () => {
  const row = {
    ...gateway,
    settings: {
      ...gateway.settings,
      auth: { ...gateway.settings.auth, envKey: "gateway_Token" },
    },
  };
  const runtime = {
    requestTyped: vi.fn(async (method: string) =>
      method === "modelProvider/list" ? { data: [row] } : { provider: row },
    ),
  };
  await expect(
    manageCodexProviders(runtime as never, { op: "list" }),
  ).resolves.toMatchObject({ providers: [{ envKey: "gateway_Token" }] });
  await manageCodexProviders(runtime as never, {
    op: "gateway",
    name: "Example",
    baseUrl: row.baseUrl,
    envKey: "gateway_Token",
  });
  expect(runtime.requestTyped).toHaveBeenCalledWith(
    "modelProvider/config/write",
    {
      settings: expect.objectContaining({ envKey: "gateway_Token" }),
    },
  );
});

it("correlates device notifications arriving during login with the returned login ID", async () => {
  const { runDeviceLogin } = await import("../provider-device");
  let notify!: (event: {
    providerId: string;
    loginId: string;
    status: string;
  }) => void;
  const release = vi.fn();
  const runtime = {
    onNotificationTyped: (_method: string, cb: typeof notify) => {
      notify = cb;
      return release;
    },
    requestTyped: async () => {
      notify({ providerId: "example", loginId: "old", status: "succeeded" });
      notify({ providerId: "other", loginId: "current", status: "succeeded" });
      notify({ providerId: "example", loginId: "current", status: "failed" });
      return {
        prompt: {
          loginId: "current",
          verificationUrl: "https://example.test",
          userCode: "ABC",
        },
      };
    },
  };
  await expect(
    runDeviceLogin(runtime as never, "example", {
      prompt: vi.fn(),
      signal: new AbortController().signal,
    }),
  ).resolves.toEqual({ status: "failed" });
  expect(release).toHaveBeenCalledOnce();
});

it("cancels only the active device ticket on the initiating connection", async () => {
  const { ProviderDeviceSession, runDeviceLogin } =
    await import("../provider-device");
  const session = new ProviderDeviceSession();
  const release = vi.fn();
  const runtime = {
    onNotificationTyped: () => release,
    requestTyped: vi.fn(async () => ({
      prompt: {
        loginId: "current",
        verificationUrl: "https://example.test",
        userCode: "ABC",
      },
    })),
  };
  const result = await session.run(
    { op: "deviceStart", id: "example" },
    (_command, handoff) =>
      runDeviceLogin(runtime as never, "example", handoff!),
  );
  if (!("ticket" in result)) throw Error("Missing device ticket");
  const ignored = vi.fn();
  expect(
    await session.run({ op: "deviceCancel", ticket: "other" }, ignored),
  ).toEqual({ status: "failed" });
  expect(
    await session.run({ op: "deviceStatus", ticket: result.ticket }, ignored),
  ).toEqual({ status: "waiting" });
  await session.run({ op: "deviceCancel", ticket: result.ticket }, ignored);
  await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
  expect(runtime.requestTyped).toHaveBeenCalledWith(
    "account/gatewayOAuth/cancel",
    undefined,
    { timeoutMs: 3000 },
  );
});

it("recognizes Codex's unknown-variant spelling of an unavailable list method", async () => {
  const runtime = {
    requestTyped: vi
      .fn()
      .mockRejectedValue(
        Object.assign(
          new Error(
            "Invalid requestTyped: unknown variant `modelProvider/list`, expected one of `initialize`",
          ),
          { code: -32600 },
        ),
      ),
  };
  await expect(
    manageCodexProviders(runtime as never, { op: "list" }),
  ).resolves.toMatchObject({ supported: false });
});

it("allows gateway metadata edits while preserving externally managed authentication", async () => {
  const external = {
    ...gateway,
    settings: { type: "customGateway", auth: { mode: "externallyConfigured" } },
  };
  const runtime = {
    requestTyped: vi.fn(async (method: string) =>
      method === "modelProvider/list"
        ? { data: [external] }
        : { provider: external },
    ),
  };
  const edit = {
    op: "gateway",
    id: external.id,
    name: external.name,
    baseUrl: external.baseUrl,
  };
  await expect(
    manageCodexProviders(runtime as never, { ...edit, envKey: "ANOTHER_KEY" }),
  ).rejects.toThrow();
  await expect(manageCodexProviders(runtime as never, edit)).rejects.toThrow();
  await manageCodexProviders(runtime as never, { ...edit, preserveAuth: true });
  expect(
    runtime.requestTyped.mock.calls.filter(
      ([method]) => method === "modelProvider/config/write",
    ),
  ).toHaveLength(1);
  expect(runtime.requestTyped).toHaveBeenCalledWith(
    "modelProvider/config/write",
    {
      settings: {
        type: "customGateway",
        providerId: external.id,
        name: external.name,
        baseUrl: external.baseUrl,
      },
    },
  );
});

it("checks effective GovCloud requirements after selecting the new AWS configuration", async () => {
  const runtime = {
    requestTyped: vi.fn(async (method: string) => {
      if (method === "modelProvider/list")
        return { data: [], canChangeDefault: true };
      if (method === "account/bedrock/checkGovCloudRequirements")
        return { shouldWarn: true };
      return {};
    }),
  };
  await expect(
    manageCodexProviders(runtime as never, {
      op: "bedrock",
      region: "us-gov-west-1",
      id: "amazon-bedrock-runtime",
      makeDefault: true,
    }),
  ).resolves.toEqual({ ok: true, warning: "govCloud" });
  expect(runtime.requestTyped.mock.calls.map(([method]) => method)).toEqual([
    "modelProvider/list",
    "account/bedrock/setup",
    "account/bedrock/checkGovCloudRequirements",
  ]);
});
