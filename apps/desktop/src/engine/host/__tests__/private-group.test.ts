import { expect, it, vi } from "vitest";
import { DARWIN_ADMIN_GID, groupWriteIsPrivate, groupWriteIsTrusted, type PrivateGroupSource } from "../private-group";

const os = vi.hoisted(() => ({ unnamed: false }));
vi.mock("node:os", async load => {
  const real = await load<typeof import("node:os")>();
  const userInfo = ((...args: Parameters<typeof real.userInfo>) => {
    if (os.unnamed) throw Object.assign(new Error("no passwd entry"), { code: "ENOENT" });
    return real.userInfo(...args);
  }) as typeof real.userInfo;
  return { ...real, userInfo, default: { ...real, userInfo } };
});

// First in the file: the answer is cached per group.
it("refuses, without throwing, for an account that has no name", () => {
  os.unnamed = true;
  try { expect(groupWriteIsPrivate({ gid: process.getgid?.() ?? 0 })).toBe(false); }
  finally { os.unnamed = false; }
});

const PASSWD = "root:x:0:0:root:/root:/bin/bash\nme:x:1000:1000::/home/me:/bin/bash\nother:x:1001:1001::/home/other:/bin/bash\n";

function source(change: Partial<PrivateGroupSource> & { group?: string | null; passwd?: string | null } = {}): PrivateGroupSource {
  const { group = "me:x:1000:\n", passwd = PASSWD, ...rest } = change;
  return { platform: "linux", uid: 1000, gid: 1000, user: "me", getent: database => database === "group" ? group : passwd, ...rest };
}

it("accepts group write only through the account's own primary group with no other member", () => {
  expect(groupWriteIsPrivate({ gid: 1000 }, source())).toBe(true);
  expect(groupWriteIsPrivate({ gid: 1000 }, source({ group: "me:x:1000:me\n" }))).toBe(true);

  for (const doubt of [
    source({ platform: "darwin" }),
    source({ uid: undefined }),
    source({ user: "" }),
    source({ gid: 1001 }),
    source({ group: "staff:x:1000:\n" }),
    source({ group: "me:x:1000:other\n" }),
    source({ group: "me:x:1000:me,other\n" }),
    source({ group: "me:x:1000:\nme:x:1000:\n" }),
    source({ group: "me:x:1000::extra\n" }),
    source({ group: null }),
    source({ group: "" }),
    source({ passwd: null }),
    // Another account whose own primary group this is.
    source({ passwd: PASSWD + "guest:x:1002:1000::/home/guest:/bin/sh\n" }),
  ]) expect(groupWriteIsPrivate({ gid: 1000 }, doubt)).toBe(false);
  expect(groupWriteIsPrivate({ gid: 1001 }, source())).toBe(false);
});

it("answers for this machine without throwing", () => {
  const gid = process.getgid?.() ?? 0;
  expect(typeof groupWriteIsPrivate({ gid })).toBe("boolean");
  if (process.platform !== "linux") expect(groupWriteIsPrivate({ gid })).toBe(false);
});

it("trusts group write by macOS admin, whose members can sudo, and by no other shared group", () => {
  expect(DARWIN_ADMIN_GID).toBe(80);
  expect(groupWriteIsTrusted({ gid: 80 }, "darwin")).toBe(true);
  // The same group number elsewhere, or macOS staff, is an ordinary shared group.
  expect(groupWriteIsTrusted({ gid: 80 }, "linux")).toBe(false);
  expect(groupWriteIsTrusted({ gid: 20 }, "darwin")).toBe(false);
});
