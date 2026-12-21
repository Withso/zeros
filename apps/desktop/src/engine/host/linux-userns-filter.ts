const CLONE_NEWUSER = 0x10000000;
const X32_SYSCALL_BIT = 0x40000000;
const ALLOW = 0x7fff0000;
const ERRNO = 0x00050000;
const EPERM = 1;
const ENOSYS = 38;

const ARCHITECTURES: Partial<Record<NodeJS.Architecture, { audit: number; clone: number; unshare: number; setns: number; x32: boolean }>> = {
  x64: { audit: 0xc000003e, clone: 56, unshare: 272, setns: 308, x32: true },
  arm64: { audit: 0xc00000b7, clone: 220, unshare: 97, setns: 268, x32: false },
};
const CLONE3 = 435;

type Step = { code: number; k: number; jt?: string; jf?: string } | { label: string };
const load = (offset: number): Step => ({ code: 0x20, k: offset });
const equal = (k: number, jt: string, jf?: string): Step => ({ code: 0x15, k, jt, ...(jf ? { jf } : {}) });
const ret = (k: number): Step => ({ code: 0x06, k });

/**
 * A classic BPF seccomp program for Bubblewrap's --seccomp that keeps a sandbox from creating user namespaces,
 * as --disable-userns does from Bubblewrap 0.8. Null on a processor it has no system call numbers for.
 */
export function userNamespaceFilter(arch: NodeJS.Architecture = process.arch): Buffer | null {
  const native = ARCHITECTURES[arch];
  if (!native) return null;
  const steps: Step[] = [
    load(4), equal(native.audit, "native", "deny"), { label: "native" },
    load(0),
    ...(native.x32 ? [{ code: 0x35, k: X32_SYSCALL_BIT, jt: "deny" }] : []),
    // clone3 passes its flags in memory a filter can't read. ENOSYS makes the C library fall back to clone.
    equal(CLONE3, "nosys"), equal(native.setns, "deny"), equal(native.unshare, "flags"), equal(native.clone, "flags"),
    ret(ALLOW),
    { label: "flags" }, load(16), { code: 0x45, k: CLONE_NEWUSER, jt: "deny" }, ret(ALLOW),
    { label: "deny" }, ret(ERRNO | EPERM),
    { label: "nosys" }, ret(ERRNO | ENOSYS),
  ];
  const labels = new Map<string, number>();
  const instructions: Array<Exclude<Step, { label: string }>> = [];
  for (const step of steps) {
    if ("label" in step) labels.set(step.label, instructions.length);
    else instructions.push(step);
  }
  const program = Buffer.alloc(instructions.length * 8);
  instructions.forEach((instruction, index) => {
    const offset = (label?: string) => label === undefined ? 0 : labels.get(label)! - index - 1;
    program.writeUInt16LE(instruction.code, index * 8);
    program.writeUInt8(offset(instruction.jt), index * 8 + 2);
    program.writeUInt8(offset(instruction.jf), index * 8 + 3);
    program.writeUInt32LE(instruction.k >>> 0, index * 8 + 4);
  });
  return program;
}
