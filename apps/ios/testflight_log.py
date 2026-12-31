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
    | \b(?:[\w-]*(?:token|password|secret)|[\w-]+key)["']?\s*[:=]\s*["']?[^"',;\s]+
    | \bkey\s*(?:=\s*\S+|:\s*\S+(?=\s*$))
    | \b(?:bearer|basic|token)\s+\S+
    | \beyJ[\w-]+\.[\w-]+\.[\w-]+
    | (?<![\w+/-])(?![\w+-]*/[\w+/-]*\.\w)[\w+/-]{64,}={0,2}
""", re.IGNORECASE | re.VERBOSE)


# Strip response bodies before saving the tail, which can start mid-response.
BODY = re.compile(r"""
    \{\s*(?:"|$) | ^\s*(?:}|"(?![^"]+":\d+:))
    | "?(?:certificateContent|serialNumber)"?\s*[:=]
    | (?:<key>[^<]*</key>\s*)? (?<!\w)<(?P<tag>plist|dict|key|string|data|certificateContent|serialNumber)\b
""", re.I | re.VERBOSE)


def report(stream):
    tail = deque(maxlen=40)
    end = None
    for line in stream:
        if end:
            if end in line:
                end = None
            line = ""
        elif "-----BEGIN " in line:
            if "-----END " not in line:
                end = "-----END "
            line = "***\n"
        elif body := BODY.search(line):
            if tag := body["tag"]:
                closing = f"</{tag}>"
                if closing not in line and not line[body.end():].lstrip().startswith("/>"):
                    end = closing
            line = line[:body.start()].rstrip() + "\n" if body.start() else ""
        if "error:" in line.lower():
            sys.stdout.write(PRIVATE.sub("***", line))
        tail.append(line)
    sys.stdout.writelines(PRIVATE.sub("***", line) for line in tail)


if __name__ == "__main__":
    with open(sys.argv[1], errors="replace") as log:
        report(log)
