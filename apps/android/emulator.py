"""Run one managed-device shard in CI. Local Gradle tasks stay single-shot."""

import html
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

BUILD = Path("app/build")
DEVICE = os.environ["DEVICE"]
CI = os.environ.get("GITHUB_ACTIONS") == "true"
RESULTS = BUILD / "outputs/androidTest-results/managedDevice/debug" / DEVICE
ARG = "-Pandroid.testInstrumentationRunnerArguments."
TEST = f":app:{DEVICE}DebugAndroidTest"
SETUP = f":app:{DEVICE}Setup"
CRASH = re.compile(
    r"Process crashed|Instrumentation run failed|Test run failed to complete|Test failed with status -1", re.I
)


def log_text(text):
    # Test output must not be parsed as runner commands, including the legacy syntax.
    print(text.replace("::", ": :").replace("##[", "# #["), flush=True)


def gradle(task, *args, timeout=None):
    command = ["./gradlew", task, "--console=plain",
               "-Pandroid.testoptions.manageddevices.emulator.gpu=swiftshader_indirect", *args]
    if timeout is not None:
        command = ["timeout", "--kill-after=10s", str(timeout), *command]
    log = []
    with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                          text=True, errors="replace") as process:
        for line in process.stdout:
            log_text(line.rstrip("\n"))
            log.append(line)
    return process.returncode, "".join(log)


def show(message):
    log_text(message)
    if "GITHUB_STEP_SUMMARY" in os.environ:
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
            summary.write(f"<pre>{html.escape(message)}</pre>\n")


def results(attempt):
    files = list(RESULTS.glob("TEST-*.xml"))
    if len(files) != 1:
        sys.exit(f"{attempt}: expected one device report, found {len(files)}")
    root = ET.parse(files[0]).getroot()
    cases = list(root.iter("testcase"))
    failed = {}
    skipped = set()
    names = set()
    for case in cases:
        name = case.attrib["classname"] + "#" + case.attrib["name"]
        names.add(name)
        if case.find("skipped") is not None:
            skipped.add(name)
        for issue in case.findall("failure") + case.findall("error"):
            error = (issue.get("message") or issue.text or "Unknown failure").strip()
            failed[name] = error
            first = (error.splitlines() or ["Unknown failure"])[0]
            show(f"{attempt} failed: {' '.join(name.split())[:500]} — {first[:300]}")
    counts = dict(tests=len(cases), failures=len(list(root.iter("failure"))),
                  errors=len(list(root.iter("error"))), skipped=len(skipped))
    if (root.tag != "testsuites" or len(names) != len(cases) or not names - skipped
            or any(int(root.get(key, "-1")) != value for key, value in counts.items())
            or len(failed) != counts["failures"] + counts["errors"] or skipped.intersection(failed)):
        sys.exit(f"{attempt}: empty or inconsistent device report")
    show(f"{attempt}: {len(names) - len(skipped)} tests ran, {len(failed)} failed")
    return names, failed, skipped


def save_first_attempt():
    # A second managed-device invocation replaces the reports and screenshots.
    for folder in ("outputs/androidTest-results", "reports/androidTests",
                   "outputs/managed_device_android_test_additional_output",
                   "intermediates/managed_device_android_test_additional_output"):
        source = BUILD / folder
        if source.exists():
            saved = BUILD / "first" / folder
            saved.parent.mkdir(parents=True, exist_ok=True)
            source.rename(saved)


def test_failure(status, log):
    return (status == 1 and log.count("Execution failed for task") == 1
            and f"Execution failed for task '{TEST}'.\n> There were failing tests." in log
            and not CRASH.search(log))


def main():
    shard = [ARG + "numShards=" + os.environ["PARTS"],
             ARG + "shardIndex=" + str(int(os.environ["PART"]) - 1),
             ARG + "timeout_msec=180000"]
    if CI and list(RESULTS.glob("TEST-*.xml")):
        sys.exit("Unexpected device report before tests")
    status, log = gradle(TEST, *shard)
    if (CI and status == 1 and f"Execution failed for task '{SETUP}'." in log
            and log.count("Execution failed for task") == 1
            and re.search(r"Error reading Zip|Install Android Emulator[^\n]*failed", log)
            and not list(RESULTS.glob("TEST-*.xml"))):
        show("Emulator download failed. Retrying setup once.")
        if gradle(SETUP)[0]:
            return 1
        status, log = gradle(TEST, *shard)

    _, failed, _ = results("First run")
    if not failed:
        return status
    if not CI or len(failed) > 10 or not test_failure(status, log):
        return 1
    for name, error in failed.items():
        if (not re.fullmatch(r"build\.zeros(?:\.\w+)+#\w+", name, re.ASCII)
                or name.endswith("#testRunFailed")
                or CRASH.search(error) or len(name) > 480):
            return 1

    remaining = int(os.environ["EMULATOR_DEADLINE"]) - int(time.time())
    if remaining <= 0:
        show("No time left for a retry before report uploads.")
        return 1
    save_first_attempt()
    # A new managed device starts from its clean snapshot. Keep the managed-phone
    # marker used by launcher tests, but don't shard the filtered list again.
    status, log = gradle(TEST, ARG + "numShards=1", ARG + "shardIndex=0",
                         ARG + "timeout_msec=180000", ARG + "class=" + ",".join(failed), timeout=remaining)
    if status in (124, 137):
        show("Retry timed out. Saving the first run’s reports.")
        return 1
    names, repeated, skipped = results("Retry")
    if names != failed.keys() or skipped or CRASH.search(log):
        sys.exit("Retry did not run exactly the failed tests")
    if (not repeated and status != 0) or (repeated and not test_failure(status, log)):
        show("Gradle and the retry report disagree. No retry outcomes recorded.")
        return 1
    with (Path(os.environ["RUNNER_TEMP"]) / "test-retries.jsonl").open("a", encoding="utf-8") as record:
        for name in failed:
            outcome = "failed" if name in repeated else "passed"
            if outcome == "passed":
                show(f"Passed on retry: {name}")
                print(f"::warning::{DEVICE} passed on retry: {name}")
            print(json.dumps(dict(name=f"{DEVICE} / {name}", outcome=outcome)), file=record)
    return status


if __name__ == "__main__":
    sys.exit(main())
