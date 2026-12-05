import { beforeEach, expect, it, vi } from "vitest";

const secrets = vi.hoisted(() => new Map<string, string>());
vi.mock("../secret-store", () => {
  const read = (key: string) => secrets.get(key) ?? null;
  return {
    getSecret: read,
    readSecretValues: (keys: string[]) => Object.fromEntries(keys.map(key => [key, read(key)])),
    updateSecretValues: (keys: string[], update: (values: Record<string, string | null>) => Record<string, string | null>) => {
      const next = update(Object.fromEntries(keys.map(key => [key, read(key)])));
      for (const [key, value] of Object.entries(next)) if (value == null) secrets.delete(key); else secrets.set(key, value);
    },
    hasSecret: () => false,
    setSecret: vi.fn(),
    deleteSecret: vi.fn(),
    secretsFilePath: () => "/private/fixture/secrets.json",
  };
});
import { readCursorTeam, writeCursorTeam } from "../cursor-team-store";
import { readProviderCredentialsForEngine } from "../provider-credentials";

const A = "00000000-0000-4000-8000-00000000000a", B = "00000000-0000-4000-8000-00000000000b";
beforeEach(() => {
  secrets.clear();
  secrets.set("provider-accounts-cursor", JSON.stringify({ version: 1, initialized: true, methodSelected: true, method: "account", activeId: A,
    accounts: [A, B].map(id => ({ id, state: "connected", credential: { apiKey: `fixture-${id}`, expiresAtMs: 9_999_999_999_999 } })) }));
});

it("keeps a team per saved Cursor login and prunes removed logins", () => {
  writeCursorTeam(A, 9, [A, B]);
  writeCursorTeam(B, 4, [A, B]);
  expect([readCursorTeam(A), readCursorTeam(B)]).toEqual([9, 4]);
  writeCursorTeam(A, null, [A]);
  expect([readCursorTeam(A), readCursorTeam(B)]).toEqual([undefined, undefined]);
  expect(secrets.has("provider-accounts-cursor:teams")).toBe(false);
});

it("hands the engine only the selected login's team", () => {
  writeCursorTeam(B, 4, [A, B]);
  expect(readProviderCredentialsForEngine().accountProfiles?.cursor).not.toHaveProperty("teamId");
  writeCursorTeam(A, 9, [A, B]);
  expect(readProviderCredentialsForEngine().accountProfiles?.cursor).toMatchObject({ id: A, teamId: 9 });
});

it("ignores an unreadable companion entry", () => {
  secrets.set("provider-accounts-cursor:teams", "{ broken");
  expect(readCursorTeam(A)).toBeUndefined();
});
