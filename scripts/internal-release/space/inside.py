# The first program inside a closed space. It starts what the host asks for, and leads everybody's network to the one door.
# Whoever is in the space can end or change it, so the host believes nothing it says beyond "this came from that space".
import base64, json, os, signal, socket, subprocess, sys, threading

control = socket.socket(fileno=int(sys.argv[1]))
port = int(sys.argv[2])
lock = threading.Lock()
running = {}

def say(**what):
    with lock:
        try: control.sendall((json.dumps(what) + "\n").encode())
        except OSError: os._exit(0)

def copy(source, target):
    try:
        while True:
            data = source.recv(65536)
            if not data: break
            target.sendall(data)
    except OSError: pass
    for end in (source, target):
        try: end.shutdown(socket.SHUT_RDWR)
        except OSError: pass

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

def follow(name, child):
    while True:
        data = os.read(child.stdout.fileno(), 65536)
        if not data: break
        say(id=name, out=base64.b64encode(data).decode())
    say(id=name, exit=child.wait())
    running.pop(name, None)

def start(request):
    name = request["id"]
    try:
        child = subprocess.Popen(request["argv"], cwd=request.get("cwd", "/workspace"), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT, start_new_session=True, env={**os.environ, **request.get("env", {})})
        running[name] = child
        threading.Thread(target=follow, args=(name, child), daemon=True).start()
    except (OSError, RuntimeError) as error: say(id=name, out=base64.b64encode(str(error).encode()).decode(), exit=126)

threading.Thread(target=door, daemon=True).start()
with control.makefile("r") as lines:
    for line in lines:
        request = json.loads(line)
        if "argv" in request: start(request)
        elif "stop" in request and request["stop"] in running:
            try: os.killpg(running[request["stop"]].pid, signal.SIGKILL)
            except OSError: pass
os._exit(0)
