import base64
import hashlib
import io
import json
import os
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
import ssl
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

import testflight_certificate as cleanup
from testflight_log import report


def identity(der, name="Apple Development: Test"):
    fingerprint = hashlib.sha1(der, usedforsecurity=False).hexdigest().upper()
    return f'  1) {fingerprint} "{name}"\n'


def certificate(kind="DEVELOPMENT", serial="aabb1234", identifier="OURID", content=b"ours"):
    return {"type": "certificates", "id": identifier,
            "attributes": {"certificateType": kind, "serialNumber": serial,
                           "certificateContent": base64.b64encode(content).decode()}}


def page(*rows, next_url=None, **extra):
    body = {"data": rows, "links": {"next": next_url}, **extra}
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
        self.serial = b"AABB1234"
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
            return b"serial=" + self.serial + b"\n" if data == b"ours" else b"serial=ABCD9999\n"
        if command[:2] == ("openssl", "dgst"):
            return bytes.fromhex("3006020101020102")
        raise AssertionError("unexpected command")

    def run_cleanup(self, *responses, snapshot=True, before=None):
        log = io.StringIO()
        with redirect_stdout(log), redirect_stderr(log):
            if snapshot:
                self.connection.getresponse.side_effect = before or [page()]
                cleanup.main("snapshot")
            self.connection.reset_mock()
            self.connection.getresponse.side_effect = responses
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

    def test_old_certificate_imported_during_archive(self):
        before = [page(next_url=self.next_url), page(certificate())]
        line = self.run_cleanup(page(certificate()), Mock(status=204), before=before)
        self.assertEqual(self.deleted, [])
        self.assertTrue(line.startswith("::warning::"))

    def test_failed_second_page_before_archive_blocks_removal(self):
        before = [page(next_url=self.next_url), Mock(status=503)]
        line = self.run_cleanup(page(certificate()), Mock(status=204), before=before)
        self.assertEqual(self.deleted, [])
        self.assertTrue(line.startswith("::warning::"))

    def test_both_serial_numbers_are_normalized(self):
        self.serial = b"00 AA:BB:1234"
        self.run_cleanup(page(certificate(serial="0aa:bb 12:34")), Mock(status=204))
        self.assertEqual(self.deleted, ["/v1/certificates/OURID"])

    def test_two_spellings_on_two_pages_are_two_hits(self):
        duplicate = certificate(serial="00:aa BB:12:34", identifier="OTHER")
        self.run_cleanup(page(certificate(), next_url=self.next_url), page(duplicate), Mock(status=204))
        self.assertEqual(self.deleted, [])

    def test_unclear_serial_or_content_blocks_removal(self):
        missing = certificate()
        del missing["attributes"]["certificateContent"]
        for rows in ([certificate(content=b"theirs")], [missing],
                     [certificate(), certificate(serial="not-hex", identifier="OTHER")]):
            with self.subTest(rows=rows):
                line = self.run_cleanup(page(*rows), Mock(status=204))
                self.assertEqual(self.deleted, [])
                self.assertTrue(line.startswith("::warning::"))

    def test_a_slow_list_runs_into_the_overall_limit(self):
        def slow_read():
            time.sleep(0.3)
            return page(certificate()).read()

        with patch.object(cleanup, "TIMEOUT", 0.05, create=True):
            line = self.run_cleanup(Mock(status=200, read=slow_read), Mock(status=204))
        self.assertEqual(self.deleted, [])
        self.assertTrue(line.startswith("::warning::"))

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

    def test_optional_paging_metadata(self):
        for fields in ({}, {"meta": {}}, {"meta": {"paging": {"limit": 200}}}):
            with self.subTest(fields=fields):
                self.run_cleanup(page(next_url=self.next_url, meta={"paging": {"total": 1}}),
                                 page(certificate(), **fields), Mock(status=204), before=[page(**fields)])
                self.assertEqual(self.deleted, ["/v1/certificates/OURID"])

    def test_reported_totals_must_be_valid_consistent_and_complete(self):
        for first, second in ((1, None), (1, True), (2, 1), (2, 2)):
            with self.subTest(first=first, second=second):
                self.run_cleanup(page(next_url=self.next_url, meta={"paging": {"total": first}}),
                                 page(certificate(), meta={"paging": {"total": second}}))
                self.assertEqual(self.deleted, [])

    def test_incomplete_or_ambiguous_list_never_deletes(self):
        for second in (page(certificate(identifier="OTHER")), page(next_url=self.next_url),
                       page(meta={"paging": []}),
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


class SignatureTests(unittest.TestCase):
    def test_snapshot_request_verifies_with_the_public_key(self):
        def integer(raw):
            value = raw.lstrip(b"\0")
            if value[0] & 128:
                value = b"\0" + value
            return bytes([2, len(value)]) + value

        with tempfile.TemporaryDirectory() as folder, patch.dict(
            os.environ, RUNNER_TEMP=folder, APP_STORE_CONNECT_KEY_ID="fixture",
            APP_STORE_CONNECT_ISSUER_ID="issuer"
        ), patch.object(cleanup, "identities", return_value=[]), patch.object(cleanup, "HTTPSConnection") as api:
            key, public, signature = [Path(folder) / name for name in ("AuthKey.p8", "public.pem", "signature")]
            cleanup.tool("openssl", "genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:prime256v1",
                         "-out", str(key))
            cleanup.tool("openssl", "pkey", "-in", str(key), "-pubout", "-out", str(public))
            api.return_value.getresponse.return_value = page(certificate())
            cleanup.main("snapshot")
            call = api.return_value.request.call_args
            self.assertIsNotNone(call, "No signed snapshot request")
            self.assertEqual(call.args[0], "GET")
            bearer = call.kwargs["headers"]["Authorization"].removeprefix("Bearer ")
            message, encoded = bearer.encode().rsplit(b".", 1)
            raw = base64.urlsafe_b64decode(encoded + b"==")
            self.assertEqual(len(raw), 64)
            pair = integer(raw[:32]) + integer(raw[32:])
            signature.write_bytes(bytes([48, len(pair)]) + pair)
            cleanup.tool("openssl", "dgst", "-sha256", "-verify", str(public),
                         "-signature", str(signature), data=message)
            snapshot = json.loads((Path(folder) / "signing-before.json").read_text())
            self.assertEqual(snapshot, {"local": [], "apple": ["OURID"]})


class LogTests(unittest.TestCase):
    def output(self, text):
        with redirect_stdout(io.StringIO()) as log:
            report(io.StringIO(text))
        return log.getvalue()

    def test_diagnostics_keep_paths_and_plain_words(self):
        path = "/Users/runner/work/zeros/zeros/apps/ios/Sources/ZerosUI/Session/Composer/ComposerView.swift"
        for message in (path + ":12:3: error: cannot find 'x' in scope", "error: key: value missing",
                        "error: cannot convert Array<String> to Int", f'"{path}":12:3: error: invalid type'):
            with self.subTest(message=message):
                self.assertIn(message, self.output(message + "\n"))

    def test_long_token_is_still_hidden(self):
        for suffix in ("", ".end"):
            self.assertEqual(self.output("upload " + "aZ9_" * 20 + suffix + "\n"), "upload ***" + suffix + "\n")

    def test_short_key_assignment_is_still_hidden(self):
        self.assertNotIn("hidden", self.output("key: hidden\n"))

    def test_structured_certificate_responses_stay_out_of_errors_and_tail(self):
        for body in ('{"certificateContent":"hidden","serialNumber":"1234"}',
                     '{\n  "certificateContent":\n  "hidden",\n  "serialNumber": "1234"\n}',
                     '<plist><dict>\n<key>serialNumber</key>\n<string>1234</string>\n</dict></plist>',
                     '<certificateContent>\nhidden\n</certificateContent>',
                     '<key>serialNumber</key><string>\n1234\n</string>',
                     'certificateContent = "hidden";',
                     '"certificateContent": "hidden"',
                     '<serialNumber>1234</serialNumber>'):
            with self.subTest(body=body):
                output = self.output("error: signing failed " + body + "\nerror: archive failed\n")
                self.assertIn("error: signing failed", output)
                self.assertIn("error: archive failed", output)
                self.assertNotRegex(output, "hidden|1234|certificateContent|serialNumber|<plist>")
