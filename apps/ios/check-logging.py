"""Check Swift logging calls without printing source, literals or compiler diagnostics."""
from pathlib import Path
import re
import subprocess
import sys


def unsafe(tree):
    # Use the selected Xcode's parser: comments and strings aren't calls, and
    # multiline arguments, nested calls and string interpolations remain children.
    stack = []
    levels = {"log", "trace", "debug", "info", "notice", "warning", "error", "critical", "fault"}
    for line in tree.splitlines():
        node = line.lstrip()
        if not node.startswith("("):
            continue
        indent = len(line) - len(node)
        while stack and stack[-1][0] >= indent:
            stack.pop()
        if node.startswith("(call_expr "):
            stack.append([indent, False])
        ref = re.search(r'\b(?:name|field)="([^"]+)"', node)
        if not ref or not stack:
            continue
        name = ref[1]
        if stack[-1][0] + 2 == indent:
            if name in {"print", "debugPrint", "NSLog"}:
                return True
            stack[-1][1] = name in levels
        if any(active for _, active in stack) and re.search("token|credential|authorization|password|secret", name, re.I):
            return True
    return False


root = Path(__file__).resolve().parent
failed = False
for directory in ("App", "Sources", "AppTests", "Tests", "UITests"):
    for source in (root / directory).rglob("*.swift"):
        parsed = subprocess.run(["xcrun", "swiftc", "-frontend", "-dump-parse", source],
                                capture_output=True, text=True)
        if parsed.returncode or unsafe(parsed.stdout):
            print(f"{source.relative_to(root)}: parse error or disallowed logging call", file=sys.stderr)
            failed = True
sys.exit(failed)
