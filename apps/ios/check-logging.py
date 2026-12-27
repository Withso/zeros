"""Check Swift logging calls without printing source, literals or compiler diagnostics."""
import json
from pathlib import Path
import re
import subprocess
import sys


LEVELS = {"log", "trace", "debug", "info", "notice", "warning", "error", "critical", "fault"}
SECRET = re.compile(r"token|credential|authorization|password|secret|api_?key|bearer|jwt|cookie|ticket|grant", re.I)


def nodes(tree):
    if isinstance(tree, dict):
        yield tree
        for child in tree.values():
            yield from nodes(child)
    elif isinstance(tree, list):
        for child in tree:
            yield from nodes(child)


def identifier(node):
    if node.get("_kind") in {"unresolved_dot_expr", "unresolved_decl_ref_expr", "unresolved_member_expr"}:
        return node.get("field") or node.get("name", "")
    return ""


def unsafe(tree):
    for call in nodes(tree):
        if call.get("_kind") != "call_expr":
            continue
        fn = call["fn"]
        name = identifier(fn)
        receiver = fn.get("base", {})
        if name in {"print", "debugPrint", "NSLog", "os_log", "dump"}:
            return True
        if (name == "write" and identifier(receiver) == "standardError"
                and identifier(receiver.get("base", {})) == "FileHandle"):
            return True
        args = call["args"].get("args", [])
        if name == "precondition":
            args = args[1:2]  # The condition itself is not emitted.
        elif name == "appendInterpolation":
            if not any(arg.get("label") == "privacy" and identifier(arg["expr"]) == "public" for arg in args):
                continue
        elif name not in LEVELS and name not in {"fatalError", "preconditionFailure"}:
            continue
        if any(SECRET.search(identifier(ref)) for ref in nodes(args)):
            return True
    return False


def check(source, fixture=None):
    parsed = subprocess.run(["xcrun", "swiftc", "-frontend", "-dump-parse", "-dump-ast-format", "json", source],
                            input=fixture, capture_output=True, text=True)
    if parsed.returncode:
        return None
    try:
        tree = json.loads(parsed.stdout)
        return unsafe(tree) if isinstance(tree, dict) and tree.get("_kind") == "source_file" else None
    except (ValueError, KeyError):
        return None


# Keep each canary independent: recognizing print must not mask a missed interpolation.
fixtures = [
    (True, 'print("fixture")'),
    (True, r'logger.info("\(token)")'),
    (True, 'os_log("fixture")'),
    (True, 'Swift.dump(value)'),
    (True, 'FileHandle.standardError.write(data)'),
    (True, r'fatalError("\(session.jwt)")'),
    (True, r'precondition(ready, "\(bearer)")'),
    (True, r'preconditionFailure("\(grant)")'),
    (True, r'logger.debug("\(session.cookie, privacy: .private)")'),
    (True, r'let msg: OSLogMessage = "\(apiKey, privacy: .public)"'),
    (False, r'logger.info("token refreshed: \(status, privacy: .public)")'),
    (False, 'precondition(!token.isEmpty, "missing credential")'),
    (False, 'file.write(data)'),
]
fixtures += [(True, rf'logger.info("\({name}, privacy: .public)")')
             for name in ("apiKey", "bearer", "jwt", "cookie", "ticket", "grant", "authorization")]

root = Path(__file__).resolve().parent
failed = False
for index, (expected, fixture) in enumerate(fixtures, 1):
    if check("-", fixture) != expected:
        print(f"Logging guard self-test failed: fixture {index}", file=sys.stderr)
        failed = True
for directory in ("App", "ShareExtension", "Sources", "AppTests", "Tests", "UITests"):
    for source in (root / directory).rglob("*.swift"):
        if check(source) is not False:
            print(f"{source.relative_to(root)}: parse error or disallowed logging call", file=sys.stderr)
            failed = True
sys.exit(failed)
