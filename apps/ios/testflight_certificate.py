"""Revoke only the Apple Development identity added during this archive."""
import base64
import hashlib
from http.client import HTTPSConnection
import json
import os
from pathlib import Path
import re
import ssl
import subprocess
import sys
import time
from urllib.parse import urlsplit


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


def local_serial(before):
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
            return re.fullmatch(r"serial=([a-fA-F0-9]+)", line.decode().strip())[1].upper()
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


def matching_id(serial, bearer):
    path = CERTIFICATES + "?fields%5Bcertificates%5D=serialNumber,certificateType&limit=200"
    seen = set()
    ids = set()
    matches = []
    while path:
        if path in seen or len(seen) >= 50:
            raise ValueError()
        seen.add(path)
        page = request("GET", path, bearer)
        if not isinstance(page["data"], list):
            raise ValueError()
        for row in page["data"]:
            if row["type"] != "certificates" or row["id"] in ids:
                raise ValueError()
            ids.add(row["id"])
            if row["attributes"]["serialNumber"].upper() == serial:
                matches.append(row)
        link = page["links"].get("next")
        if link is None:
            break
        url = urlsplit(link)
        if (url.scheme, url.netloc, url.path) != ("https", HOST, CERTIFICATES) or not url.query:
            raise ValueError()
        path = CERTIFICATES + "?" + url.query

    if len(matches) != 1:
        return None
    row = matches[0]
    if row["attributes"]["certificateType"] not in ("DEVELOPMENT", "IOS_DEVELOPMENT"):
        return None
    if not re.fullmatch(r"[A-Za-z0-9_-]+", row["id"]):
        return None
    return row["id"]


def main(action):
    folder = Path(os.environ["RUNNER_TEMP"])
    snapshot = folder / "signing-before.json"
    reason = "could not verify the runner’s signing identities"
    try:
        if action == "snapshot":
            # Include invalid identities in case archiving makes a pre-existing one valid.
            with snapshot.open("w") as file:
                json.dump([fingerprint.lower() for fingerprint, _ in identities()], file)
            return
        if action != "revoke":
            raise ValueError()
        before = json.loads(snapshot.read_text())
        if not isinstance(before, list):
            raise ValueError()
        serial = local_serial(before)
        if not serial:
            print("No single new Apple Development identity with a private key.")
            return
        reason = "could not sign the request"
        bearer = token(folder / "AuthKey.p8")
        reason = "could not verify the certificate list"
        identifier = matching_id(serial, bearer)
        if not identifier:
            print("::warning::No unique matching development certificate. Nothing revoked.")
            return
        reason = "could not confirm revocation"
        request("DELETE", CERTIFICATES + "/" + identifier, bearer)
        print("Revoked the development certificate ending in " + serial[-4:] + ".")
    except Exception:
        # Tool errors, URLs and API responses can carry private signing details.
        # An incomplete snapshot leaves cleanup to report the failure once at the end.
        if action == "revoke":
            print("::warning::Certificate cleanup " + reason + ".")


if __name__ == "__main__":
    main(sys.argv[1])
