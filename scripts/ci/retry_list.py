"""Build the retry issue from immutable job artifacts. Run on the default branch only."""
import io
import json
import os
import re
import subprocess
import time
import zipfile
import zlib
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

DAY = 86400
TITLE = "Tests that needed a second try"
HISTORY = "retry-history.json"
LIMIT = 4 * 1024 * 1024


def github(path, body=None):
    command = ["gh", "api", f"repos/{os.environ['GITHUB_REPOSITORY']}/{path}"]
    if body:
        command += ["--method", "POST" if path == "issues" else "PATCH", "--input", "-"]
    response = subprocess.run(command, input=json.dumps(body).encode() if body else None,
                              capture_output=True, timeout=60)
    # The attempt number is an untrusted part of the artifact name.
    if response.returncode and "/attempts/" in path and b"(HTTP 404)" in response.stderr:
        return None
    response.check_returncode()
    data = response.stdout
    return data if path.endswith("/zip") else json.loads(data)


def pages(api, path, key=None):
    for page in range(1, 10000):
        response = api(f"{path}per_page=100&page={page}")
        rows = response[key] if key else response
        yield rows
        if len(rows) < 100:
            return
    raise RuntimeError("Incomplete pagination")


def previous(api):
    # Never restore a checkpoint by artifact name alone. A fork can upload
    # an identically named archive, but cannot run this schedule on main.
    runs = api("actions/workflows/test-retries.yml/runs?event=schedule&branch=main&status=success&per_page=1")
    for run in runs["workflow_runs"]:
        for item in api(f"actions/runs/{run['id']}/artifacts")["artifacts"]:
            if item["name"] == "retry-history" and not item["expired"]:
                with zipfile.ZipFile(io.BytesIO(api(f"actions/artifacts/{item['id']}/zip"))) as archive:
                    return json.loads(archive.read(HISTORY))
    return {}


def records(api, item):
    # Never extract or execute PR files. Bound both compressed and plain size.
    if item["size_in_bytes"] <= LIMIT:
        data = api(f"actions/artifacts/{item['id']}/zip")
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                entry, = archive.infolist()
                if entry.filename == "test-retries.jsonl" and entry.file_size <= LIMIT:
                    result = {}
                    for line in archive.read(entry).decode().split("\n"):
                        if not line:
                            continue
                        row = json.loads(line)
                        name, outcome = row["name"], row["outcome"]
                        if not isinstance(name, str) or not name.strip() or outcome not in ("passed", "failed"):
                            raise ValueError()
                        name = name[:500].encode("utf8", "replace").decode()
                        result[name] = result.get(name, False) or outcome == "failed"
                    return result
        except (KeyError, ValueError, TypeError, RuntimeError, RecursionError, zlib.error, zipfile.BadZipFile):
            pass
    print(f"::warning::Invalid test retry artifact {item['id']}")
    return {}


def source(run):
    if run["event"] == "pull_request":
        prs = run["pull_requests"]
        if prs:
            return str(prs[0]["number"])
        # Fork runs can lack an associated PR. Never treat the fork's main as ours.
        return f"{(run.get('head_repository') or {}).get('id')}:{run['head_branch']}"
    if run["event"] in ("push", "schedule", "workflow_dispatch") and run["head_branch"] == "main":
        return "main"
    return None


def collect(api, state, now):
    cutoff = now - 14 * DAY
    seen = {key: row for key, row in state.get("items", {}).items() if row["time"] >= cutoff}
    # Artifact pages can overlap or shift during uploads. Re-read a window,
    # keeping unfinished runs in scope for up to three days.
    start = max(now - 3 * DAY, state.get("through", 0) - DAY)
    through = now
    attempts = {}
    for page in pages(api, "actions/artifacts?", "artifacts"):
        recent = False
        for item in page:
            stamp = int(datetime.fromisoformat(item["created_at"].replace("Z", "+00:00")).timestamp())
            if stamp < start:
                continue
            recent = True
            key = str(item["id"])
            match = re.fullmatch(r"test-retries-([1-9]\d{0,5})-.+", item["name"])
            if key in seen or not match or item.get("expired"):
                continue
            run_id, attempt = item["workflow_run"]["id"], int(match[1])
            pair = (run_id, attempt)
            if pair not in attempts:
                attempts[pair] = api(f"actions/runs/{run_id}/attempts/{attempt}")
            run = attempts[pair]
            if run is None:
                continue
            if run["status"] != "completed":
                through = min(through, stamp)
                continue
            origin = source(run)
            tests = records(api, item) if origin and run["conclusion"] != "cancelled" else {}
            seen[key] = dict(time=stamp, run=run_id, attempt=attempt, source=origin, tests=tests)
        if not recent:
            break
    return dict(items=seen, through=through)


def display(name):
    text = " ".join("".join(c if c.isprintable() else " " for c in name).split())
    return text.translate(str.maketrans("@`|<>[]", "＠ʼ¦＜＞［］"))[:300]


def render(state, repo):
    tests = defaultdict(dict)
    for item in state["items"].values():
        for name, failed in item["tests"].items():
            key = (item["run"], item["attempt"])
            prior = tests[name].get(key)
            tests[name][key] = (max(item["time"], prior[0] if prior else 0), item["source"], failed or bool(prior and prior[2]))
    rows = []
    for name, runs in tests.items():
        main = sum(origin == "main" for _, origin, _ in runs.values())
        failed = sum(broken for _, _, broken in runs.values())
        if not main and failed == len(runs) and len({origin for _, origin, _ in runs.values()}) == 1:
            continue
        run, attempt = max(runs, key=lambda key: (runs[key][0], key))
        stamp = runs[run, attempt][0]
        date = datetime.fromtimestamp(stamp, timezone.utc).strftime("%Y-%m-%d %H:%M")
        url = f"https://github.com/{repo}/actions/runs/{run}/attempts/{attempt}"
        row = f"| `{display(name)}` | {main} | {len(runs) - main} | {failed} | [{date}]({url}) |"
        rows.append((-len(runs), -stamp, row))
    return "\n".join([
        "Last 14 days, counted once per workflow attempt. The 40 most frequent tests are shown.",
        "", "| Test | Main | PRs | Failed twice | Last run (UTC) |", "| --- | ---: | ---: | ---: | --- |",
        *(row for _, _, row in sorted(rows)[:40]),
    ])


def update(api, repo, state, now):
    updated = collect(api, state, now)
    body = render(updated, repo)
    for page in pages(api, "issues?state=open&creator=github-actions%5Bbot%5D&"):
        for issue in page:
            if "pull_request" not in issue and issue["title"] == TITLE:
                if body != issue["body"]:
                    api(f"issues/{issue['number']}", dict(title=TITLE, body=body))
                return updated
    api("issues", dict(title=TITLE, body=body))
    return updated


if __name__ == "__main__":
    history = update(github, os.environ["GITHUB_REPOSITORY"], previous(github), int(time.time()))
    (Path(os.environ["RUNNER_TEMP"]) / HISTORY).write_text(json.dumps(history))
