"""Revoke only the Apple Development identity added during this archive."""
import base64
import hashlib
from http.client import HTTPSConnection
import json
import os
from pathlib import Path
import re
import signal
import ssl
import subprocess
import sys
import time
from urllib.parse import urlsplit


TIMEOUT = 60
HOST = "api.appstoreconnect.apple.com"
CERTIFICATES = "/v1/certificates"


def tool(*command, data=None):
    return subprocess.run(command, input=data, capture_output=True, check=True, timeout=10).stdout


def identities(*flags):
    output = tool("security", "find-identity", *flags, "-p", "codesigning").decode()
    counts = re.findall(r"^[ \t]*([0-9]+) (?:valid )?identities found", output, re.MULTILINE)
    rows = re.findall(r'^[ \t]*[0-9]+\)[ \t]+([0-9A-Fa-f]{40})[ \t]+"([^"\n]+)"', output, re.MULTILINE)
    if not counts or len(rows) != sum(map(int, counts)):
        raise ValueError()
    return rows


def normalize(serial):
    digits = serial.replace(":", "").replace(" ", "")
    if not re.fullmatch("[0-9a-fA-F]+", digits):
        raise ValueError()
    return digits.upper().lstrip("0") or "0"


def local_certificate(before):
    # find-identity requires a private key. find-certificate alone also lists public copies.
    found = [fingerprint.lower() for fingerprint, name in identities("-v")
             if name.startswith("Apple Development: ")]
    if len(found) != 1 or found[0] in before:
        return None
    certs = tool("security", "find-certificate", "-a", "-p", "-c", "Apple Development").decode()
    for pem in re.findall(r"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----", certs, re.DOTALL):
        der = ssl.PEM_cert_to_DER_cert(pem)
        if hashlib.sha1(der, usedforsecurity=False).hexdigest() == found[0]:
            line = tool("openssl", "x509", "-inform", "DER", "-noout", "-serial", data=der)
            serial = re.fullmatch(r"serial=(.+)", line.decode().rstrip("\r\n"))[1]
            return normalize(serial), der
    return None


def encode(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=")


def token(key):
    now = int(time.time())
    header = {"alg": "ES256", "kid": os.environ["APP_STORE_CONNECT_KEY_ID"], "typ": "JWT"}
    claims = {"iss": os.environ["APP_STORE_CONNECT_ISSUER_ID"], "iat": now, "exp": now + 300,
              "aud": "appstoreconnect-v1"}
    message = b".".join(encode(json.dumps(part).encode()) for part in (header, claims))
    # OpenSSL emits a DER sequence of two integers. ES256 uses two fixed-width 32-byte values.
    der = tool("openssl", "dgst", "-sha256", "-sign", str(key), data=message)
    second = 4 + der[3]
    values = (der[4:second], der[second + 2:])
    signature = b"".join(int.from_bytes(value, "big").to_bytes(32, "big") for value in values)
    return (message + b"." + encode(signature)).decode()


def request(method, path, bearer):
    connection = HTTPSConnection(HOST, timeout=10)
    try:
        connection.request(method, path, headers={"Authorization": "Bearer " + bearer})
        response = connection.getresponse()
        if response.status != (200 if method == "GET" else 204):
            raise ValueError()
        if method == "GET":
            return json.loads(response.read())
    finally:
        connection.close()


def certificates(bearer):
    fields = "serialNumber,certificateType,certificateContent"
    path = CERTIFICATES + "?fields%5Bcertificates%5D=" + fields + "&limit=200"
    seen = set()
    rows = {}
    total = None
    while path:
        if path in seen or len(seen) >= 50:
            raise ValueError()
        seen.add(path)
        page = request("GET", path, bearer)
        if not isinstance(page["data"], list):
            raise ValueError()
        paging = page.get("meta", {}).get("paging", {})
        if not isinstance(paging, dict):
            raise ValueError()
        if "total" in paging:
            count = paging["total"]
            if type(count) is not int or (total is not None and total != count):
                raise ValueError()
            total = count
        for row in page["data"]:
            identifier = row["id"]
            if (row["type"] != "certificates" or identifier in rows
                    or not re.fullmatch(r"[A-Za-z0-9_-]+", identifier)):
                raise ValueError()
            rows[identifier] = row
        link = page["links"].get("next")
        if link is None:
            break
        url = urlsplit(link)
        if (url.scheme, url.netloc, url.path) != ("https", HOST, CERTIFICATES) or not url.query:
            raise ValueError()
        path = CERTIFICATES + "?" + url.query

    if total is not None and len(rows) != total:
        raise ValueError()
    return rows


def matching_id(before, serial, der, bearer):
    matches = [row for row in certificates(bearer).values()
               if normalize(row["attributes"]["serialNumber"]) == serial]
    if len(matches) != 1 or matches[0]["id"] in before:
        return None
    row = matches[0]
    attributes = row["attributes"]
    if attributes["certificateType"] not in ("DEVELOPMENT", "IOS_DEVELOPMENT"):
        return None
    if base64.b64decode(attributes["certificateContent"], validate=True) != der:
        return None
    return row["id"]


def timed_out(signum, frame):
    raise TimeoutError()


def main(action):
    folder = Path(os.environ["RUNNER_TEMP"])
    snapshot = folder / "signing-before.json"
    reason = "could not verify the pre-archive snapshot"
    previous = signal.signal(signal.SIGALRM, timed_out)
    try:
        signal.setitimer(signal.ITIMER_REAL, TIMEOUT)
        if action == "snapshot":
            # Include invalid identities in case archiving makes a pre-existing one valid.
            with snapshot.open("w") as file:
                local = [fingerprint.lower() for fingerprint, _ in identities()]
                apple = list(certificates(token(folder / "AuthKey.p8")))
                json.dump({"local": local, "apple": apple}, file)
            return
        if action != "revoke":
            raise ValueError()
        before = json.loads(snapshot.read_text())
        for field, pattern in (("local", "[0-9a-f]{40}"), ("apple", "[A-Za-z0-9_-]+")):
            if not isinstance(before[field], list) or not all(re.fullmatch(pattern, x) for x in before[field]):
                raise ValueError()
        reason = "could not verify a single new Apple Development identity with a private key"
        local = local_certificate(before["local"])
        if not local:
            raise ValueError()
        serial, der = local
        reason = "could not sign the request"
        bearer = token(folder / "AuthKey.p8")
        reason = "could not verify a unique new development certificate"
        identifier = matching_id(before["apple"], serial, der, bearer)
        if not identifier:
            raise ValueError()
        reason = "could not confirm revocation"
        request("DELETE", CERTIFICATES + "/" + identifier, bearer)
        print("Revoked the development certificate ending in " + serial[-4:] + ".")
    except TimeoutError:
        if action == "revoke":
            print("::warning::Certificate cleanup timed out.")
    except Exception:
        # Tool errors, URLs and API responses can carry private signing details.
        # An incomplete snapshot leaves cleanup to report the failure once at the end.
        if action == "revoke":
            print("::warning::Certificate cleanup " + reason + ".")
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


if __name__ == "__main__":
    main(sys.argv[1])
