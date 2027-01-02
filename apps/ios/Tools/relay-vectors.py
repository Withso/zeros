"""Compare the device fixtures with the two upstream test folders, offline."""
import json
from pathlib import Path
import re
import sys

fixtures = Path(__file__).resolve().parents[1] / "Tests/ZerosCoreTests/Fixtures/Relay"


def compare(name, expected):
    path = fixtures / (name + ".json")
    if "--write" in sys.argv:
        path.write_text(json.dumps(expected, indent=2) + "\n")
    if json.loads(path.read_text()) != expected:
        sys.exit("Fixture mismatch")


def check(noise, relay):
    for name, source in [("cacophony", "Cacophony 8ee9d41e, Unlicense"), ("snow", "Snow 043f45f2, Apache-2.0")]:
        [vector] = json.loads((noise / (name + ".json")).read_text())
        if vector["protocol_name"] != "Noise_NK_25519_ChaChaPoly_SHA256":
            sys.exit("Unexpected protocol")
        fields = ("init_prologue", "init_ephemeral", "init_remote_static", "handshake_hash", "messages")
        compare(name, {"source": source, **{k: vector[k] for k in fields if k in vector}})
    text = (relay / "vectors.test.ts").read_text().split(").toEqual([", 1)[1].split("]);", 1)[0]
    values = re.findall(r'"([a-f0-9]{64})"', text)
    if len(values) != 7:
        sys.exit("Unexpected digest list")
    compare("admit", {"certificate": values[0], "device": values[3]})


try:
    check(Path(sys.argv[1]), Path(sys.argv[2]))
except Exception:
    sys.exit("Cannot compare relay fixtures")
