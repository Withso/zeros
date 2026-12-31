"""Show Xcode errors and the last 40 lines without signing material."""
from collections import deque
import re
import sys


# Actions masks the exact team, issuer and key IDs supplied as secrets.
PRIVATE = re.compile(r"""
    [\w.+%-]+@[\w.-]+
    | \bserial(?:[ _-]*(?:number|no\.?))?["']?\s*[:=]?\s*["']?(?:0x)?[a-f0-9][a-f0-9: ]*
    | \b(?:[a-f0-9]{2}:){5,}[a-f0-9]{2}\b
    | \b[a-f0-9]{16,}\b
    | \b[\w-]*(?:token|password|secret|key)["']?\s*[:=]\s*["']?[^"',;\s]+
    | \b(?:bearer|basic|token)\s+\S+
    | \beyJ[\w-]+\.[\w-]+\.[\w-]+
    | [a-z0-9+/_-]{64,}={0,2}
""", re.IGNORECASE | re.VERBOSE)


def report(stream):
    tail = deque(maxlen=40)
    in_key = False
    for line in stream:
        if "-----BEGIN " in line:
            in_key = True
        if in_key:
            in_key = "-----END " not in line
            line = "***\n"
        if "error:" in line.lower():
            sys.stdout.write(PRIVATE.sub("***", line))
        tail.append(line)
    sys.stdout.writelines(PRIVATE.sub("***", line) for line in tail)


if __name__ == "__main__":
    with open(sys.argv[1], errors="replace") as log:
        report(log)
