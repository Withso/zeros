# The kernel counts watched files (epoll) for the whole account, whoever's space they are in, and a host that can't get one
# more ends at once. Nobody without root can change that. So this holds some back, and gives them up when none is left.
import os, select, sys, time

group = sys.argv[1]
with open("/proc/sys/fs/epoll/max_user_watches") as f: reserve = min(int(f.read()) // 4, 200_000)
EACH = 200
files = [os.pipe()[0] for _ in range(EACH)]
probe, own = select.epoll(), os.pipe()[0]

def hold():
    held = []
    try:
        while len(held) * EACH < reserve:
            held.append(select.epoll())
            for file in files: held[-1].register(file, select.EPOLLIN)
    except OSError: pass
    return held

def frozen(on):
    try:
        with open(group + "/cgroup.freeze", "w") as f: f.write("1" if on else "0")
    except OSError: pass

import resource
_, most = resource.getrlimit(resource.RLIMIT_NOFILE)
resource.setrlimit(resource.RLIMIT_NOFILE, (most, most))
held = hold()
print("ready", flush=True)
parent = os.getppid()
while os.getppid() == parent:
    try:
        probe.register(own, select.EPOLLIN)
        probe.unregister(own)
    except OSError:
        frozen(True)
        held.clear()
        print("full", flush=True)
        # The host ends the space that has them, and says so.
        if not sys.stdin.readline(): break
        held = hold()
        frozen(False)
    time.sleep(0.01)
