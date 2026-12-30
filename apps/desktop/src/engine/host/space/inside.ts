// The first program inside a closed space. It starts what the host asks for, and leads everybody's network to the one door.
// Whoever is in the space can end or change it, so the host believes nothing it says beyond "this came from that space".
export const INSIDE = `
import base64, errno, fcntl, json, os, pty, queue, select, signal, socket, struct, subprocess, sys, termios, threading, time

control = socket.socket(fileno=int(sys.argv[1]))
port = int(sys.argv[2])
lock = threading.Lock()
running, typed, dialing = {}, {}, {}

def say(**what):
    with lock:
        try: control.sendall((json.dumps(what) + "\\n").encode())
        except OSError: os._exit(0)

def cut(*ends):
    for end in ends:
        try: end.shutdown(socket.SHUT_RDWR)
        except OSError: pass

def copy(source, target):
    try:
        while True:
            data = source.recv(65536)
            if not data: break
            target.sendall(data)
    except OSError: pass
    cut(source, target)

def door():
    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind(("127.0.0.1", port))
    server.listen(64)
    say(ready=True)
    while True:
        client, _ = server.accept()
        try:
            host = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            host.connect("/run/door.sock")
            for pair in ((client, host), (host, client)): threading.Thread(target=copy, args=pair, daemon=True).start()
        except (OSError, RuntimeError): client.close()

def give(data, target, host):
    # Once the host is gone, a server that reads nothing for this long keeps nobody here. One that reads gets all that was said.
    ready, left, gone = select.poll(), memoryview(data), False
    ready.register(target, select.POLLOUT)
    ready.register(host, 0)
    while left:
        found = ready.poll(2000 if gone else None)
        if not found: raise OSError()
        if not gone and any(which == host.fileno() for which, _ in found):
            gone = True
            ready.unregister(host)
        try: left = left[target.send(left, socket.MSG_DONTWAIT):]
        except BlockingIOError: pass
        except ConnectionError: return False
    return True

def hand(source, target, host, back=None):
    # A page's server and the host each may say their last and still listen. Once the host is gone, so is the connection.
    try:
        while True:
            data = source.recv(65536)
            if not data: break
            if target is host: target.sendall(data)
            elif not give(data, target, host):
                # The server takes no more. What it said before is often why, and goes to the host first.
                back.join()
                raise OSError()
        target.shutdown(socket.SHUT_WR)
        if source is not host: return
        gone = select.poll()
        gone.register(host, 0)
        gone.poll()
    except OSError: pass
    cut(source, target)

NOBODY = (errno.ECONNREFUSED, errno.EADDRNOTAVAIL, errno.ENETUNREACH, errno.EHOSTUNREACH, errno.EAFNOSUPPORT)

def dial(token, port, six):
    server, found = None, "+"
    try:
        server = socket.socket(socket.AF_INET6 if six else socket.AF_INET, socket.SOCK_STREAM)
        server.settimeout(5)
        # Given up before it began.
        if token not in dialing: raise OSError()
        dialing[token] = server
        server.connect(("::1" if six else "127.0.0.1", port))
        server.settimeout(None)
        server.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    except OSError as error: found = "-" if error.errno in NOBODY else "?"
    dialing.pop(token, None)
    if found != "+" and server: server.close()
    host = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        host.connect("/run/pages.sock")
        host.sendall((token + found).encode())
        if found == "+":
            back = threading.Thread(target=hand, args=(server, host, host), daemon=True)
            back.start()
            threading.Thread(target=hand, args=(host, server, host, back), daemon=True).start()
    except (OSError, RuntimeError): cut(host, *([server] if server else []))

def leave(token):
    server = dialing.pop(token, None)
    # One that still connects stops at once.
    if server: cut(server)

def read(name, source, child, credit):
    while True:
        try: data = os.read(source, 65536)
        # A terminal says its end this way.
        except OSError: break
        if not data: break
        # Whoever writes line by line, and fast, is passed on in larger pieces.
        until = time.monotonic() + 0.015
        while len(data) < 65536 and select.select([source], [], [], max(0, until - time.monotonic()))[0]:
            try: more = os.read(source, 65536 - len(data))
            except OSError: more = b""
            if not more: break
            data += more
        say(id=name, out=base64.b64encode(data).decode())
        # Only this terminal waits. Other jobs use the same control socket.
        if credit and child.returncode is None:
            credit.wait()
            credit.clear()

def follow(name, child, source, whole):
    credit = typed[name][2] if name in typed else None
    reader = threading.Thread(target=read, args=(name, source, child, credit), daemon=True)
    reader.start()
    if whole:
        # Whatever it left running ends with it, and can't keep its output open.
        child.wait()
        end(child.pid)
        if credit: credit.set()
        reader.join(1)
    else: reader.join()
    say(id=name, exit=child.wait())
    if not reader.is_alive(): os.close(source)
    running.pop(name, None)
    if name in typed: typed.pop(name)[1].put(None)

def end(session):
    """Everything started in it, also what a shell put into groups of their own."""
    for pid in os.listdir("/proc"):
        if not pid.isdigit(): continue
        try:
            with open("/proc/%s/stat" % pid) as f: own = int(f.read().rsplit(")", 1)[1].split()[3])
            if own == session: os.kill(int(pid), signal.SIGKILL)
        except (OSError, ValueError, IndexError): pass

def write(target, words):
    while True:
        data = words.get()
        try:
            while data: data = data[os.write(target, data):]
        except OSError: return
        if data is None: return

def resize(target, size): fcntl.ioctl(target, termios.TIOCSWINSZ, struct.pack("HHHH", size[1], size[0], 0, 0))

def start(request):
    name, size = request["id"], request.get("size")
    try:
        ends = pty.openpty() if size else os.pipe()
        argv = request["argv"]
        if size:
            resize(ends[0], size)
            argv = ["/usr/bin/setsid", "--ctty", *argv]
        child = subprocess.Popen(argv, cwd=request.get("cwd", "/workspace"), stdin=ends[1] if size else subprocess.DEVNULL, stdout=ends[1],
            stderr=subprocess.STDOUT, start_new_session=not size, env={**os.environ, **request.get("env", {})})
        os.close(ends[1])
        running[name] = child
        if size:
            typed[name] = (ends[0], queue.Queue(1000), threading.Event())
            threading.Thread(target=write, args=typed[name][:2], daemon=True).start()
        threading.Thread(target=follow, args=(name, child, ends[0], bool(size) or request.get("whole", False)), daemon=True).start()
    except (OSError, RuntimeError) as error: say(id=name, out=base64.b64encode(str(error).encode()).decode(), exit=126)

threading.Thread(target=door, daemon=True).start()
with control.makefile("r") as lines:
    for line in lines:
        request = json.loads(line)
        if "argv" in request: start(request)
        elif "page" in request:
            dialing[request["page"]] = None
            try: threading.Thread(target=dial, args=(request["page"], request["port"], request["six"]), daemon=True).start()
            # The host waits for no call longer than a moment.
            except RuntimeError: leave(request["page"])
        elif "leave" in request: leave(request["leave"])
        elif "stop" in request and request["stop"] in running:
            end(running[request["stop"]].pid)
        elif request.get("to") in typed:
            target, words, credit = typed[request["to"]]
            if "read" in request: credit.set()
            elif "size" in request: resize(target, request["size"])
            else:
                # Whoever types faster than anything reads loses it, as in any terminal, and nobody else waits.
                try: words.put_nowait(base64.b64decode(request["typed"]))
                except queue.Full: pass
os._exit(0)
`;
