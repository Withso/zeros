// What a closed space holds: its folders, files that are open but have no name any more, and file locks. It prints one JSON line.
// What it can't look into, or not in time, it calls unknown, never nothing.
// Its arguments: <group> <seconds> <"frozen" while nothing in the space can move, else "-"> <folder>...
export const COUNT = `
import json, os, resource, stat, subprocess, sys, threading, time

group, until, frozen, folders = sys.argv[1], time.monotonic() + float(sys.argv[2]), sys.argv[3] == "frozen", sys.argv[4:]
unknown, closed, opened = False, False, []
left = lambda: max(0.1, until - time.monotonic())
_, most = resource.getrlimit(resource.RLIMIT_NOFILE)
resource.setrlimit(resource.RLIMIT_NOFILE, (most, most))

def ask(*command):
    """Its answer, or None when it didn't end in time. It also notes when a folder was closed to it."""
    global closed
    # It ends with this program, also when that one is killed.
    child, out = subprocess.Popen(("/usr/bin/setpriv", "--pdeathsig", "KILL", *command), env={"LC_ALL": "C", "PATH": "/usr/bin:/bin"}, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE), []
    def complaints():
        global closed
        for line in child.stderr:
            # A file that went meanwhile is no reason to doubt the rest.
            if b"No such file" not in line: closed = True
    readers = [threading.Thread(target=complaints, daemon=True), threading.Thread(target=lambda: out.append(child.stdout.read()), daemon=True)]
    for reader in readers: reader.start()
    try: child.wait(left())
    except subprocess.TimeoutExpired: child.kill(); return None
    for reader in readers: reader.join(5)
    return out[0] if out else None

def open_closed():
    """A folder without rights hides what is in it. Its owner may change them, and does so only while nobody else can use that."""
    while time.monotonic() < until:
        found = ask("/usr/bin/find", *folders, "-xdev", "-type", "d", "!", "-perm", "-u=rx", "-print0")
        if found is None: return False
        names = [name for name in found.split(b"\\0") if name]
        if not names: return True
        for name in names:
            # By the folder itself, not by its name: Git, which the app runs outside, may put a link in its place meanwhile.
            folder = os.open(name, os.O_PATH | os.O_NOFOLLOW | os.O_DIRECTORY)
            mode = stat.S_IMODE(os.fstat(folder).st_mode)
            opened.append((folder, mode))
            os.chmod("/proc/self/fd/%d" % folder, mode | 0o500)
    return False

def holds():
    """Bytes and files. A du says only one of them."""
    global unknown
    answers = {}
    asked = [threading.Thread(target=lambda what=what: answers.update({what: ask("/usr/bin/du", what, "-s", "-x", "--", *folders)})) for what in ("--block-size=1", "--inodes")]
    for one in asked: one.start()
    for one in asked: one.join()
    if None in answers.values(): unknown = True
    return [sum(int(line.split(b"\\t")[0]) for line in (answers[what] or b"").splitlines() if b"\\t" in line) for what in ("--block-size=1", "--inodes")]

def nameless():
    """Files that programs hold open after their last name went, and how many locks they hold."""
    global unknown
    disks, seen, size, locks = {os.stat(folder).st_dev for folder in folders}, set(), 0, 0
    try:
        with open(group + "/cgroup.procs") as f: pids = f.read().split()
    except OSError: pids = []
    for pid in pids:
        own = set()
        try:
            for name in os.listdir("/proc/%s/fd" % pid):
                if time.monotonic() > until: unknown = True; return size, locks
                try: file = os.stat("/proc/%s/fd/%s" % (pid, name))
                except FileNotFoundError: continue
                this = (file.st_dev, file.st_ino)
                if stat.S_ISSOCK(file.st_mode):
                    # Files that were sent and not taken yet are in no program's list.
                    with open("/proc/%s/fdinfo/%s" % (pid, name)) as f:
                        if any(line.startswith("scm_fds:") and int(line.split()[1]) for line in f): unknown = True
                if not stat.S_ISREG(file.st_mode) or this in own: continue
                own.add(this)
                if file.st_nlink == 0 and file.st_dev in disks and this not in seen: size += file.st_blocks * 512
                seen.add(this)
                with open("/proc/%s/fdinfo/%s" % (pid, name)) as f: locks += sum(line.startswith("lock:") for line in f)
            with open("/proc/%s/maps" % pid) as f:
                for line in f:
                    if not line.endswith("(deleted)\\n"): continue
                    parts = line.split()
                    disk = os.makedev(*(int(part, 16) for part in parts[3].split(":")))
                    if disk in disks and (disk, int(parts[4])) not in seen: unknown = True
        except (FileNotFoundError, ProcessLookupError): continue
        # A program can close these to everybody with one call.
        except OSError: unknown = True
    return size, locks

try:
    if frozen and not open_closed(): unknown = True
    closed = False
    size, files = holds()
finally:
    for folder, mode in reversed(opened):
        try: os.chmod("/proc/self/fd/%d" % folder, mode)
        except OSError: pass
bare, locks = nameless()
print(json.dumps({"bytes": size + bare, "files": files, "locks": locks, "unknown": unknown or closed, "closed": closed}))
`;
