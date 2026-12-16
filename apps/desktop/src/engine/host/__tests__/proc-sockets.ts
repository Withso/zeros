import * as fs from "node:fs";

/** Linux only: every socket the process tree holds, by kind, from /proc. */
export function procSocketsOf(rootPid: number): { inet: string[]; unixListening: string[] } {
  const pids = new Set<number>();
  const visit = (pid: number) => {
    if (pids.has(pid)) return;
    pids.add(pid);
    for (const task of fs.readdirSync(`/proc/${pid}/task`)) {
      const children = fs.readFileSync(`/proc/${pid}/task/${task}/children`, "utf8").trim();
      for (const child of children ? children.split(/\s+/) : []) visit(Number(child));
    }
  };
  visit(rootPid);
  const inodes = new Set<string>();
  for (const pid of pids) {
    for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) {
      try {
        const match = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(`/proc/${pid}/fd/${fd}`));
        if (match) inodes.add(match[1]);
      } catch {
        // The descriptor closed while it was being read.
      }
    }
  }
  const inet: string[] = [];
  for (const table of ["tcp", "tcp6", "udp", "udp6", "raw", "raw6"]) {
    let text: string;
    try {
      text = fs.readFileSync(`/proc/net/${table}`, "utf8");
    } catch (error) {
      // A kernel without IPv6 has no tcp6 or udp6 table.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const lines = text.trim().split("\n").slice(1);
    for (const line of lines) {
      const columns = line.trim().split(/\s+/);
      if (inodes.has(columns[9])) inet.push(`${table} ${columns[1]}`);
    }
  }
  const unixListening: string[] = [];
  for (const line of fs.readFileSync("/proc/net/unix", "utf8").trim().split("\n").slice(1)) {
    const [, , , flags, , , inode] = line.trim().split(/\s+/, 7);
    // __SO_ACCEPTCON: a listening socket.
    if (inodes.has(inode) && (parseInt(flags, 16) & 0x10000) !== 0) unixListening.push(line.replace(/^(?:\S+\s+){7}/, ""));
  }
  return { inet, unixListening: unixListening.sort() };
}
