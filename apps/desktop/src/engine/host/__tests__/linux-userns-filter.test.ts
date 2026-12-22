import { describe, expect, it } from "vitest";
import { userNamespaceFilter } from "../linux-userns-filter";

/** Runs a classic BPF seccomp program the way the kernel does, for the instructions it uses. */
function decide(program: Buffer, call: { arch: number; nr: number; flags?: number }) {
  const data = Buffer.alloc(64);
  data.writeInt32LE(call.nr, 0);
  data.writeUInt32LE(call.arch, 4);
  data.writeUInt32LE((call.flags ?? 0) >>> 0, 16);
  let accumulator = 0;
  for (let pc = 0; pc < program.length / 8;) {
    const code = program.readUInt16LE(pc * 8), jt = program.readUInt8(pc * 8 + 2), jf = program.readUInt8(pc * 8 + 3);
    const k = program.readUInt32LE(pc * 8 + 4);
    if (code === 0x20) { accumulator = data.readUInt32LE(k); pc++; }
    else if (code === 0x06) return k;
    else if (code === 0x15) pc += 1 + (accumulator === k ? jt : jf);
    else if (code === 0x35) pc += 1 + (accumulator >= k ? jt : jf);
    else if (code === 0x45) pc += 1 + ((accumulator & k) !== 0 ? jt : jf);
    else throw new Error(`unexpected instruction ${code}`);
  }
  throw new Error("fell off the program");
}

const ALLOW = 0x7fff0000, EPERM = 0x00050001, ENOSYS = 0x00050026, CLONE_NEWUSER = 0x10000000, SIGCHLD = 17;

describe("the user namespace filter for a Bubblewrap without --disable-userns", () => {
  it.each([
    { arch: "x64" as const, audit: 0xc000003e, clone: 56, unshare: 272, setns: 308, read: 0, other: 0x40000003 },
    { arch: "arm64" as const, audit: 0xc00000b7, clone: 220, unshare: 97, setns: 268, read: 63, other: 0xc000003e },
  ])("refuses only new user namespaces on $arch", ({ arch, audit, clone, unshare, setns, read, other }) => {
    const program = userNamespaceFilter(arch)!;
    const call = (nr: number, flags?: number) => decide(program, { arch: audit, nr, ...(flags === undefined ? {} : { flags }) });
    expect(call(unshare, CLONE_NEWUSER)).toBe(EPERM);
    expect(call(unshare, CLONE_NEWUSER | 0x20000)).toBe(EPERM);
    expect(call(clone, CLONE_NEWUSER | SIGCHLD)).toBe(EPERM);
    expect(call(setns, 0)).toBe(EPERM);
    expect(call(435)).toBe(ENOSYS);
    expect(call(clone, SIGCHLD)).toBe(ALLOW);
    expect(call(clone, 0x3d0f00)).toBe(ALLOW);
    expect(call(unshare, 0x20000)).toBe(ALLOW);
    expect(call(read)).toBe(ALLOW);
    expect(decide(program, { arch: 0x40000003, nr: read })).toBe(EPERM);
    expect(decide(program, { arch: other === 0x40000003 ? audit : other, nr: other === 0x40000003 ? 0x40000000 | read : read })).toBe(EPERM);
  });

  it("has no program for a processor it has no system call numbers for", () => {
    expect(userNamespaceFilter("riscv64")).toBeNull();
    expect(userNamespaceFilter("arm")).toBeNull();
  });
});
