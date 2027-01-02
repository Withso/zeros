import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

SCRIPT = Path(__file__).with_name("emulator.py")
FAILED = "<failure>missing &lt;button&gt;\nstack trace</failure>"
GRADLE_FAILURE = """Execution failed for task ':app:android17DebugAndroidTest'.
> There were failing tests. See the report at: file:///report"""


def report(*cases):
    failures = sum("<failure" in body for _, body in cases)
    rows = "".join(f'<testcase classname="build.zeros.T" name="{name}">{body}</testcase>'
                   for name, body in cases)
    return (f'<testsuites tests="{len(cases)}" failures="{failures}" errors="0" skipped="{sum("<skipped" in body for _, body in cases)}">'
            f'<testsuite>{rows}</testsuite></testsuites>')


class EmulatorTest(unittest.TestCase):
    def run_job(self, *attempts, ci=True, budget=3600):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            gradle = root / "gradlew"
            gradle.write_text("""#!/bin/sh
echo "$@" >> calls
n=$(wc -l < calls)
out=app/build/outputs/androidTest-results/managedDevice/debug/android17
mkdir -p "$out" app/build/outputs/managed_device_android_test_additional_output
echo "$n" > "app/build/outputs/managed_device_android_test_additional_output/$n.png"
if test -s "$n.xml"; then cp "$n.xml" "$out/TEST-android17.xml"; fi
cat "$n.log"
if grep -qx blocked "$n.log"; then exec tail --pid="$PPID" -f /dev/null; fi
exit "$(cat "$n.status")"
""")
            gradle.chmod(0o755)
            for i, (xml, status, log) in enumerate(attempts, 1):
                (root / f"{i}.xml").write_text(xml)
                (root / f"{i}.status").write_text(str(status))
                (root / f"{i}.log").write_text(log)
            summary = root / "summary"
            result = subprocess.run(
                [sys.executable, str(SCRIPT.resolve())], cwd=root,
                env=dict(PATH=os.environ["PATH"], GITHUB_ACTIONS=str(ci).lower(),
                         RUNNER_TEMP=folder, GITHUB_STEP_SUMMARY=str(summary),
                         EMULATOR_DEADLINE=str(int(time.time()) + budget),
                         DEVICE="android17", PART="3", PARTS="5"),
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=10,
            )
            self.log = result.stdout
            self.assertTrue((root / "calls").exists(), self.log)
            self.calls = (root / "calls").read_text().splitlines()
            self.summary = summary.read_text() if summary.exists() else ""
            record = root / "test-retries.jsonl"
            self.rows = [json.loads(line) for line in record.read_text().splitlines()] if record.exists() else []
            self.first_reports = [p.read_text() for p in (root / "app/build/first").rglob("TEST-*.xml")]
            self.pictures = [p.name for p in (root / "app/build").rglob("*.png")]
            return result.returncode

    def test_clean(self):
        self.assertEqual(0, self.run_job((report(("one", "")), 0, "")))
        self.assertIn("shardIndex=2", self.calls[0])
        self.assertEqual([], self.rows)

    def test_recovery(self):
        first = report(("one", ""), ("two", FAILED))
        self.assertEqual(0, self.run_job((first, 1, GRADLE_FAILURE), (report(("two", "")), 0, "")), self.log)
        self.assertEqual(2, len(self.calls))
        self.assertIn(".class=build.zeros.T#two", self.calls[1])
        self.assertIn(".numShards=1", self.calls[1])
        self.assertIn("::warning::", self.log)
        self.assertIn("build.zeros.T#two", self.summary)
        self.assertIn("missing &lt;button&gt;", self.summary)
        self.assertNotIn("stack trace", self.log)
        self.assertEqual([dict(name="android17 / build.zeros.T#two", outcome="passed")], self.rows)
        self.assertCountEqual(["1.png", "2.png"], self.pictures)

    def test_mixed_retry(self):
        first = report(("one", FAILED), ("two", FAILED))
        second = report(("one", FAILED), ("two", ""))
        self.assertNotEqual(0, self.run_job((first, 1, GRADLE_FAILURE), (second, 1, GRADLE_FAILURE)))
        self.assertIn(".class=build.zeros.T#one,build.zeros.T#two", self.calls[1])
        self.assertEqual(["failed", "passed"], [r["outcome"] for r in self.rows])
        self.assertIn("::warning::", self.log)

    def test_never_retry(self):
        for attempt in [
            ("", 0, ""), (report(), 0, ""), (report(("one", "<skipped/>")), 0, ""),
            (report(("one", FAILED)), 1, "daemon disappeared"),
            (report(("one", FAILED)), 1, GRADLE_FAILURE + "\nProcess crashed."),
            ("", 1, "Emulator did not boot"),
            (report(("one", "")), 1, "SDK failed"),
            (report(("one", FAILED)), 0, ""),
            (report(("one", FAILED), ("testRunFailed", FAILED)), 1, GRADLE_FAILURE),
            (report(("one", "<failure>Process crashed.</failure>")), 1, GRADLE_FAILURE),
            (report(("one", FAILED)).replace('tests="1"', 'tests="2"'), 1, GRADLE_FAILURE),
            (report(*[(f"t{i}", FAILED) for i in range(11)]), 1, GRADLE_FAILURE),
        ]:
            with self.subTest(attempt=attempt):
                self.assertNotEqual(0, self.run_job(attempt))
                self.assertEqual(1, len(self.calls))
        self.assertNotEqual(0, self.run_job((report(("one", FAILED)), 1, GRADLE_FAILURE), ci=False))
        self.assertEqual(1, len(self.calls))

    def test_bad_retry(self):
        for xml in ["", report(("wrong", "")), report(("one", "<skipped/>")), report(("one", FAILED))]:
            self.assertNotEqual(0, self.run_job((report(("one", FAILED)), 1, GRADLE_FAILURE), (xml, 0, "")))
            self.assertNotIn("::warning::", self.log)

    def test_expired_budget_does_not_start_retry(self):
        first = (report(("one", FAILED)), 1, GRADLE_FAILURE)
        self.assertNotEqual(0, self.run_job(first, (report(("one", "")), 0, ""), budget=-1))
        self.assertEqual(1, len(self.calls))
        self.assertIn("No time left", self.summary)
        self.assertEqual([], self.rows)

    def test_retry_timeout_preserves_first_report(self):
        first = report(("one", FAILED))
        self.assertNotEqual(0, self.run_job((first, 1, GRADLE_FAILURE), ("", 0, "blocked"), budget=2))
        self.assertEqual(2, len(self.calls))
        self.assertIn("Retry timed out", self.log)
        self.assertIn("Retry timed out", self.summary)
        self.assertEqual([first], self.first_reports)
        self.assertIn("1.png", self.pictures)
        self.assertEqual([], self.rows)

    def test_inconsistent_retry_has_no_records_or_warnings(self):
        first = (report(("one", FAILED), ("two", FAILED)), 1, GRADLE_FAILURE)
        passed = report(("one", ""), ("two", ""))
        mixed = report(("one", ""), ("two", FAILED))
        for retry in [(passed, 1, "daemon disappeared"), (mixed, 0, ""), (mixed, 1, "SDK failed")]:
            with self.subTest(retry=retry):
                self.assertNotEqual(0, self.run_job(first, retry))
                self.assertEqual([], self.rows)
                self.assertNotIn("::warning::", self.log)
                self.assertNotIn("Passed on retry", self.summary)

    def test_offline_device_can_recover(self):
        first = (report(("one", "<failure>device offline</failure>")), 1, GRADLE_FAILURE)
        self.assertEqual(0, self.run_job(first, (report(("one", "")), 0, "")))
        self.assertEqual([dict(name="android17 / build.zeros.T#one", outcome="passed")], self.rows)

    def test_untrusted_text(self):
        xml = report(("::error::&lt;img&gt;&#10;##[error]", "<failure>##[error]::add-mask::%0A</failure>"))
        self.assertNotEqual(0, self.run_job((xml, 1, "::error::test name\n##[error]\n" + GRADLE_FAILURE)))
        self.assertEqual(1, len(self.calls))
        self.assertNotIn("##[", self.log)
        self.assertNotIn("::error::", self.log)
        self.assertNotIn("<img>", self.summary)

    def test_download_only(self):
        install = ("", 1, "Error reading Zip\nExecution failed for task ':app:android17Setup'.")
        self.assertEqual(0, self.run_job(install, ("", 0, ""), (report(("one", "")), 0, "")))
        self.assertIn(":app:android17Setup", self.calls[1])
        self.assertNotIn("DebugAndroidTest", self.calls[1])
        self.assertNotEqual(0, self.run_job(install, install))
        self.assertEqual(2, len(self.calls))
        other = ("", 1, '"Install Android Emulator v.37" failed.\nExecution failed for task \':app:android17Setup\'.')
        self.assertEqual(0, self.run_job(other, ("", 0, ""), (report(("one", "")), 0, "")))

    def test_ten_failures(self):
        names = [f"t{i}" for i in range(10)]
        first = report(*[(name, FAILED) for name in names])
        second = report(*[(name, "") for name in names])
        self.assertEqual(0, self.run_job((first, 1, GRADLE_FAILURE), (second, 0, "")))
        self.assertEqual(10, len(self.rows))
