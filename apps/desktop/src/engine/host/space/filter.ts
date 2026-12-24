// The system calls a closed space may not make, as a classic BPF program for Bubblewrap's --seccomp.
const ALLOW = 0x7fff0000, ERRNO = 0x00050000, EPERM = 1, ENOSYS = 38, EOPNOTSUPP = 95, EAFNOSUPPORT = 97, EPROTONOSUPPORT = 93;
const CLONE_NEWUSER = 0x10000000, X32 = 0x40000000, TIOCSTI = 0x5412, RLIMIT_CORE = 4;
const X64 = { audit: 0xc000003e, clone: 56, unshare: 272, setns: 308, ioctl: 16, socket: 41, socketpair: 53, fallocate: 285, keyctl: 250, add_key: 248, request_key: 249, bpf: 321, perf_event_open: 298, userfaultfd: 323, io_setup: 206, setrlimit: 160, prlimit64: 302 };
const NUMBERS: Record<string, typeof X64> = {
  x64: X64,
  arm64: { audit: 0xc00000b7, clone: 220, unshare: 97, setns: 268, ioctl: 29, socket: 198, socketpair: 199, fallocate: 47, keyctl: 219, add_key: 217, request_key: 218, bpf: 280, perf_event_open: 241, userfaultfd: 282, io_setup: 0, setrlimit: 164, prlimit64: 261 },
};
/** Unix, IPv4, IPv6 and the kernel's own answers about them. Others reach past the network's namespace, such as the one to a virtual machine's host. */
const FAMILIES = [1, 2, 10], NETLINK = 16;
/** Of the kernel's answers those about its network and its sockets. */
const ANSWERS = [0, 4];
type Step = { code: number; k: number; jt?: string; jf?: string } | { label: string };
const load = (offset: number): Step => ({ code: 0x20, k: offset });
const equal = (k: number, jt?: string, jf?: string): Step => ({ code: 0x15, k, jt, jf });
const ret = (k: number): Step => ({ code: 0x06, k });

/** Null on a processor whose numbers aren't here: then there is no space. */
export function spaceFilter(arch: string = process.arch): Buffer | null {
  const n = NUMBERS[arch];
  if (!n) return null;
  const steps: Step[] = [
    // A 32-bit program has other numbers for the same calls, so none runs.
    load(4), equal(n.audit, "native", "deny"), { label: "native" }, load(0),
    ...(arch === "x64" ? [{ code: 0x35, k: X32, jt: "deny" }] : []),
    // Reserves any size at once, faster than anybody can look. Programs write instead.
    equal(n.fallocate, "unsupported"),
    // io_uring can do the same, and more, past this filter. clone3 hides its flags from it. Programs fall back from both.
    ...[425, 426, 427, 435].map(k => equal(k, "absent")),
    // One number for the whole computer: whoever takes it leaves none for a database. Programs read in the ordinary way instead.
    equal(n.io_setup, "absent"),
    // The kernel keeps one keyring for the whole account.
    ...[n.keyctl, n.add_key, n.request_key, n.userfaultfd].map(k => equal(k, "absent")),
    ...[n.bpf, n.perf_event_open, n.setns].map(k => equal(k, "deny")),
    equal(n.unshare, "flags"), equal(n.clone, "flags"), equal(n.ioctl, "terminal"),
    equal(n.socket, "family"), equal(n.socketpair, "family"),
    equal(n.setrlimit, "limit"), equal(n.prlimit64, "limits"), ret(ALLOW),
    { label: "family" }, load(16), ...FAMILIES.map(k => equal(k, "allow")), equal(NETLINK, "netlink"), ret(ERRNO | EAFNOSUPPORT), { label: "netlink" }, load(32), ...ANSWERS.map(k => equal(k, "allow")), ret(ERRNO | EPROTONOSUPPORT), { label: "allow" }, ret(ALLOW),
    { label: "flags" }, load(16), { code: 0x45, k: CLONE_NEWUSER, jt: "deny" }, ret(ALLOW),
    { label: "terminal" }, load(24), equal(TIOCSTI, "deny"), ret(ALLOW),
    // A crash is written down by a program of the computer's, outside, unless this limit is 1. Whoever sets it wants no such record
    // either, and some end when they can't, such as GnuPG. So they hear yes, and it stays.
    { label: "limit" }, load(16), equal(RLIMIT_CORE, "kept"), ret(ALLOW),
    { label: "limits" }, load(24), equal(RLIMIT_CORE, "changes"), ret(ALLOW),
    { label: "changes" }, load(32), equal(0, undefined, "kept"), load(36), equal(0, undefined, "kept"), ret(ALLOW),
    { label: "kept" }, ret(ERRNO),
    { label: "deny" }, ret(ERRNO | EPERM), { label: "absent" }, ret(ERRNO | ENOSYS), { label: "unsupported" }, ret(ERRNO | EOPNOTSUPP),
  ];
  const labels = new Map<string, number>(), program: Exclude<Step, { label: string }>[] = [];
  for (const step of steps) if ("label" in step) labels.set(step.label, program.length); else program.push(step);
  const bytes = Buffer.alloc(program.length * 8);
  program.forEach((step, at) => {
    const offset = (label?: string) => label === undefined ? 0 : labels.get(label)! - at - 1;
    bytes.writeUInt16LE(step.code, at * 8);
    bytes.writeUInt8(offset(step.jt), at * 8 + 2);
    bytes.writeUInt8(offset(step.jf), at * 8 + 3);
    bytes.writeUInt32LE(step.k >>> 0, at * 8 + 4);
  });
  return bytes;
}
