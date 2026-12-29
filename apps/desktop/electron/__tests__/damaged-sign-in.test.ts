import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The real store and the real session module: only the keystore and the network are fakes.
vi.mock("electron", () => ({
  app: { getPath: () => "/unused-electron-user-data" },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(`encrypted:${value}`, "utf8"),
    decryptString: (value: Buffer) => value.toString("utf8").replace(/^encrypted:/u, ""),
  },
}));
vi.mock("../workos-desktop-runtime", () => ({ workOSDesktopClientForMain: () => ({ refresh: vi.fn() }) }));
vi.mock("../workos-desktop-revocation", () => ({ requestWorkOSDesktopRevocation: async () => true }));

let auth: typeof import("../ipc/commands/auth-session");
let store: typeof import("../secret-store");
let directory: string, file: string;

/** The app starts again and reads the same folder. */
async function start() {
  vi.resetModules();
  store = await import("../secret-store");
  auth = await import("../ipc/commands/auth-session");
}

const signIn = () => auth.persistWorkOSSession({
  accessToken: "access", refreshToken: "refresh", expiresAt: Date.now() + 300_000, providerSubject: "user", sessionId: "session",
  clientKind: "desktop", email: "person@example.test", name: null, authenticationMethod: null, accountId: "00000000-0000-4000-8000-000000000001",
});
const user = () => auth.authGetSessionUser({}, {} as never);
const list = () => auth.authListAccounts({}, {} as never);
const signedIn = { accounts: [expect.objectContaining({ email: "person@example.test", active: true })], savedSignInLost: false };
const spoil = (entry: string) => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), [entry]: null }));

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-damaged-sign-in-"));
  file = path.join(directory, "secrets.json");
  vi.stubEnv("ZEROS_SHARED_SECRETS_DIR", directory);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await start();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

it.each([["empty", ""], ["full of zeros", "\0".repeat(256)], ["half written", "{\"auth-session:tokens\":\"ZW5j"]])("one sign-in brings the person back after the file was %s", async (_, content) => {
  await signIn();
  fs.writeFileSync(file, content);
  await start();

  expect(user()).toBeNull();
  expect(list()).toEqual({ accounts: [], savedSignInLost: true });

  await signIn();
  expect(user()).toMatchObject({ email: "person@example.test" });
  expect(list()).toEqual(signedIn);
  await start();
  expect(list()).toEqual(signedIn);
});

it("says the sign-in was lost when only its own entry is bad, and keeps the other keys", async () => {
  await signIn();
  store.setSecret("openai-api-key", "key");
  spoil("auth-session:tokens");
  await start();
  expect(list()).toEqual({ accounts: [], savedSignInLost: true });
  await signIn();
  expect(list()).toEqual(signedIn);
  expect(store.getSecret("openai-api-key")).toBe("key");
});

it("keeps a sign-in in a form it doesn't know until a sign-out or a new one", async () => {
  await signIn();
  store.setSecret("openai-api-key", "key");
  const later = { "auth-session:tokens": { later: true }, "auth-session:parked": { later: [1] } };
  const change = (entries: object) => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...entries }));
  const saved = () => JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  change(later);
  await start();
  expect(list()).toEqual({ accounts: [], savedSignInLost: true });
  store.setSecret("openai-api-key", "another key");
  expect(saved()).toMatchObject(later);

  await signIn();
  expect(list()).toEqual(signedIn);
  expect(saved()).toMatchObject({ "auth-session:tokens": expect.any(String), "auth-session:parked": later["auth-session:parked"] });

  change(later);
  await start();
  await auth.authClearSession({}, {} as never);
  expect(saved()).not.toHaveProperty("auth-session:tokens");
  expect(list()).toEqual({ accounts: [], savedSignInLost: false });
});

it("stays signed in, and says nothing, when another entry is bad", async () => {
  await signIn();
  store.setSecret("openai-api-key", "key");
  spoil("openai-api-key");
  await start();
  expect(user()).toMatchObject({ email: "person@example.test" });
  expect(list()).toEqual(signedIn);
  expect(store.getSecret("openai-api-key")).toBeNull();
});

it("says nothing at a first start or after a normal sign-out", async () => {
  const nobody = { accounts: [], savedSignInLost: false };
  expect(list()).toEqual(nobody);
  await signIn();
  await auth.authClearSession({}, {} as never);
  expect(list()).toEqual(nobody);
  await start();
  expect(list()).toEqual(nobody);
});

it("takes a sign-out after the damage was repaired as a sign-out", async () => {
  fs.writeFileSync(file, "");
  expect(list()).toMatchObject({ savedSignInLost: true });
  await signIn();
  expect(list()).toEqual(signedIn);
  await auth.authClearSession({}, {} as never);
  expect(list()).toEqual({ accounts: [], savedSignInLost: false });
});

it("says nothing when the file can't be opened, and signing in fails as before", async () => {
  await signIn();
  const before = fs.readFileSync(file, "utf8");
  await start();
  const read = vi.spyOn(fs, "readFileSync").mockImplementation(() => { throw Object.assign(new Error("fixture"), { code: "EACCES" }); });
  expect(user()).toBeNull();
  expect(list()).toEqual({ accounts: [] });
  await expect(signIn()).rejects.toThrow();
  read.mockRestore();
  expect(fs.readFileSync(file, "utf8")).toBe(before);
  expect(list()).toEqual(signedIn);
});

it("tells the window once when the damage is found while the app runs", async () => {
  await signIn();
  expect(list()).toEqual(signedIn);
  const changed = vi.fn();
  auth.onMainAuthSessionChanged(changed);
  fs.writeFileSync(file, "");

  for (let ask = 0; ask < 3; ask++) await expect(auth.authGetAccessToken({}, {} as never)).resolves.toEqual({ access_token: null, account: null });
  expect(changed).toHaveBeenCalledOnce();
  expect(list()).toEqual({ accounts: [], savedSignInLost: true });

  await signIn();
  expect(list()).toEqual(signedIn);
  changed.mockClear();
  await auth.authClearSession({}, {} as never);
  await auth.authGetAccessToken({}, {} as never);
  expect(changed).toHaveBeenCalledOnce();
});
