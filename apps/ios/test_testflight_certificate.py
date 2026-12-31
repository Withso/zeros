import hashlib
import io
import json
import os
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
import ssl
import tempfile
import unittest
from unittest.mock import Mock, patch

import testflight_certificate as cleanup


def identity(der, name="Apple Development: Test"):
    fingerprint = hashlib.sha1(der, usedforsecurity=False).hexdigest().upper()
    return f'  1) {fingerprint} "{name}"\n'


def certificate(kind="DEVELOPMENT", serial="aabb1234", identifier="OURID"):
    return {"type": "certificates", "id": identifier,
            "attributes": {"certificateType": kind, "serialNumber": serial}}


def page(*rows, next_url=None):
    body = {"data": rows, "links": {"next": next_url}}
    return Mock(status=200, read=Mock(return_value=json.dumps(body).encode()))


class CertificateTests(unittest.TestCase):
    next_url = "https://api.appstoreconnect.apple.com/v1/certificates?cursor=second"

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        (Path(folder.name) / "AuthKey.p8").write_text("private fixture")
        env = patch.dict(os.environ, RUNNER_TEMP=folder.name, APP_STORE_CONNECT_KEY_ID="fixture",
                         APP_STORE_CONNECT_ISSUER_ID="issuer")
        env.start()
        self.addCleanup(env.stop)
        self.before = ""
        self.after = identity(b"ours") + identity(b"distribution", "Apple Distribution: Test")
        self.pem = ssl.DER_cert_to_PEM_cert(b"unrelated") + ssl.DER_cert_to_PEM_cert(b"ours")
        self.connection = Mock()
        for target, args in [("HTTPSConnection", {"return_value": self.connection}),
                             ("tool", {"side_effect": self.tool})]:
            mock = patch.object(cleanup, target, **args)
            mock.start()
            self.addCleanup(mock.stop)

    def tool(self, *command, data=None):
        if command[:2] == ("security", "find-identity"):
            rows = self.after if "-v" in command else self.before
            if "-v" in command:
                return (rows + f"  {len(rows.splitlines())} valid identities found\n").encode()
            return (rows + f"  {len(rows.splitlines())} identities found\n  0 valid identities found\n").encode()
        if command[:2] == ("security", "find-certificate"):
            return self.pem.encode()
        if command[:2] == ("openssl", "x509"):
            return b"serial=AABB1234\n" if data == b"ours" else b"serial=ABCD9999\n"
        if command[:2] == ("openssl", "dgst"):
            return bytes.fromhex("3006020101020102")
        raise AssertionError("unexpected command")

    def run_cleanup(self, *responses, snapshot=True):
        self.connection.getresponse.side_effect = responses
        log = io.StringIO()
        with redirect_stdout(log), redirect_stderr(log):
            if snapshot:
                cleanup.main("snapshot")
            cleanup.main("revoke")
        lines = log.getvalue().splitlines()
        self.assertEqual(len(lines), 1)
        self.assertNotRegex(lines[0], r"(?i)bearer|fixture|aabb|OURID|sensitive|eyJ")
        self.requests = [call.args[:2] for call in self.connection.request.call_args_list]
        self.deleted = [path for method, path in self.requests if method == "DELETE"]
        return lines[0]

    def test_only_the_matching_identity(self):
        line = self.run_cleanup(page(certificate(serial="ABCD9999", identifier="OTHER"), certificate()),
                                Mock(status=204))
        self.assertEqual(self.deleted, ["/v1/certificates/OURID"])
        self.assertEqual(line, "Revoked the development certificate ending in 1234.")

    def test_wrong_types_other_serial_duplicate_or_missing(self):
        cases = [[certificate(kind)] for kind in ("DISTRIBUTION", "IOS_DISTRIBUTION", "DEVELOPER_ID_APPLICATION",
                                                  "PUSH", "MAC_APP_DEVELOPMENT", "UNKNOWN", None)]
        cases += [[], [certificate(serial="FFFF1234")], [certificate(), certificate(identifier="OTHER")],
                  [certificate(identifier="../other")], [certificate(), certificate("DISTRIBUTION", identifier="OTHER")]]
        for rows in cases:
            with self.subTest(rows=rows):
                self.connection.reset_mock()
                self.run_cleanup(page(*rows))
                self.assertEqual(self.deleted, [])

    def test_next_page(self):
        self.run_cleanup(page(next_url=self.next_url), page(certificate("IOS_DEVELOPMENT")), Mock(status=204))
        self.assertEqual(self.requests[1], ("GET", "/v1/certificates?cursor=second"))
        self.assertEqual(self.deleted, ["/v1/certificates/OURID"])

    def test_incomplete_or_ambiguous_list_never_deletes(self):
        for second in (page(certificate(identifier="OTHER")), page(next_url=self.next_url),
                       Mock(status=403), OSError("sensitive response"),
                       Mock(status=200, read=Mock(return_value=b'{"data":{},"links":{}}'))):
            self.connection.reset_mock()
            self.run_cleanup(page(certificate(), next_url=self.next_url), second)
            self.assertEqual(self.deleted, [])

    def test_no_redirect_or_foreign_link(self):
        for reply in (Mock(status=302), page(certificate(), next_url="https://example.org/v1/certificates")):
            self.connection.reset_mock()
            self.run_cleanup(reply)
            self.assertEqual(len(self.requests), 1)
            self.assertEqual(self.deleted, [])

    def test_missing_snapshot_old_identity_or_no_unique_private_key(self):
        self.run_cleanup(snapshot=False)
        self.after = ""
        self.run_cleanup()
        self.after = identity(b"ours", "Apple Distribution: Test")
        self.run_cleanup()
        self.after = identity(b"public copy only")
        self.run_cleanup()
        self.after = identity(b"ours") + identity(b"second")
        self.run_cleanup()
        self.before = self.after = identity(b"ours")
        self.run_cleanup()
        self.connection.request.assert_not_called()

    def test_failed_snapshot_cannot_authorize_removal(self):
        self.before = "unreadable keychain output\n"
        self.assertTrue(self.run_cleanup().startswith("::warning::"))
        self.connection.request.assert_not_called()

    def test_delete_error_is_one_warning_without_api_details(self):
        line = self.run_cleanup(page(certificate()), OSError("sensitive response"))
        self.assertEqual(len(self.deleted), 1)
        self.assertTrue(line.startswith("::warning::"))
