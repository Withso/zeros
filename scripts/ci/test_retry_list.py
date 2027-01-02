import io
import json
import unittest
import zipfile

from retry_list import DAY, HISTORY, TITLE, previous, update


def archive(records):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as z:
        z.writestr("test-retries.jsonl", "\n".join(map(json.dumps, records)))
    return buffer.getvalue()


class RetryList(unittest.TestCase):
    def setUp(self):
        self.now = 1800000000
        self.artifacts = []
        self.runs = {}
        self.files = {}
        self.issues = []
        self.writes = []
        self.state = {}

    def add(self, run, names, pr=None, attempt=1, outcome="passed", status="completed", conclusion="success"):
        key = len(self.artifacts) + 1
        self.artifacts.insert(0, dict(id=key, name=f"test-retries-{attempt}-job", workflow_run=dict(id=run),
                                      created_at="2027-01-15T08:00:00Z", size_in_bytes=1000))
        self.files[key] = archive([dict(name=name, outcome=outcome) for name in names])
        self.runs[run, attempt] = dict(event="pull_request" if pr else "push", head_branch="main",
                                       pull_requests=[dict(number=pr)] if pr else [], status=status, conclusion=conclusion)
        return key

    def api(self, path, body=None):
        if body:
            self.writes.append(path)
            self.issues = [dict(body, number=7)]
        elif path.startswith("actions/artifacts?"):
            return dict(artifacts=self.artifacts)
        elif path.startswith("actions/artifacts/"):
            return self.files[int(path.split("/")[2])]
        elif path.startswith("actions/runs/"):
            return self.runs[int(path.split("/")[2]), int(path.split("/")[4])]
        elif path.startswith("issues?"):
            return self.issues
        else:
            raise AssertionError(path)

    def collect(self):
        self.state = update(self.api, "org/repo", self.state, self.now)
        return self.issues[0]["body"]

    def test_incremental_replay_and_deletion(self):
        self.add(7, ["recovered", "recovered"])
        self.add(8, ["recovered"], pr=1)
        self.add(9, ["broken"], outcome="failed", conclusion="failure")
        self.add(10, ["still running"], status="in_progress")
        self.add(11, ["cancelled"], conclusion="cancelled")
        body = self.collect()
        self.assertEqual(self.issues[0]["title"], TITLE)
        self.assertIn("`recovered` | 1 | 1 | 0 |", body)
        self.assertIn("`broken` | 1 | 0 | 1 |", body)
        self.assertNotIn("cancelled", body)
        self.assertNotIn("still running", body)
        del self.files[1]
        self.assertEqual(self.collect(), body)
        self.assertEqual(self.writes, ["issues"])
        self.runs[10, 1]["status"] = "completed"
        self.add(9, ["broken"], attempt=2)
        self.assertIn("`broken` | 2 | 0 | 1 |", self.collect())
        self.assertIn("/runs/9/attempts/2", self.collect())
        self.issues.clear()
        self.assertIn("still running", self.collect())
        self.assertEqual(self.writes, ["issues", "issues/7", "issues"])
        self.now += DAY * 15
        self.assertNotIn("broken", self.collect())

    def test_previous_is_only_from_the_successful_schedule(self):
        def api(path):
            if path.startswith("actions/workflows/"):
                self.assertIn("event=schedule&branch=main&status=success", path)
                return {"workflow_runs": [{"id": 5}]}
            if path == "actions/runs/5/artifacts":
                return {"artifacts": [dict(name="retry-history", expired=False, id=17)]}
            self.assertEqual(path, "actions/artifacts/17/zip")
            data = io.BytesIO()
            with zipfile.ZipFile(data, "w") as archive:
                archive.writestr(HISTORY, '{"through": 123}')
            return data.getvalue()

        self.assertEqual(previous(api), {"through": 123})

    def test_pagination_bad_fork_archive_and_old_jobs(self):
        self.add(1, ["legitimate"])
        bad = self.add(2, ["bad"], pr=3)
        self.files[bad] = b"invalid"
        self.add(3, ["stale"], pr=4, attempt=999)
        self.runs[3, 999] = None
        self.artifacts.insert(0, dict(self.artifacts[0], name="older-branch-report", id=4))
        def paginated(path, body=None):
            if path.startswith("actions/artifacts?") and path.endswith("page=1"):
                return {"artifacts": self.artifacts[:1] * 100}
            if path.startswith("issues?") and path.endswith("page=1"):
                return [dict(title="another")] * 100
            return self.api(path, body)
        self.issues = [dict(number=9, title=TITLE, body="old")]
        update(paginated, "org/repo", {}, self.now)
        self.assertIn("legitimate", self.issues[0]["body"])
        self.assertEqual(self.writes, ["issues/9"])

    def test_single_pr_and_fork(self):
        for run in (1, 2):
            self.add(run, ["new bug"], pr=4, outcome="failed")
        self.assertNotIn("new bug", self.collect())
        self.add(3, ["new bug"], pr=5, outcome="failed")
        self.assertIn("`new bug` | 0 | 3 | 3 |", self.collect())
        self.add(4, ["fork"], pr=6)
        self.runs[4, 1].update(pull_requests=[], head_repository=dict(id=123))
        self.assertIn("`fork` | 0 | 1 | 0 |", self.collect())

    def test_hostile_and_bounded(self):
        name = "@team\n` | [x](https://example.org) <!--" + "長" * 500
        self.add(1, [name] + [str(i) + "字" * 500 for i in range(100)])
        self.add(2, [name])
        body = self.collect()
        self.assertLess(len(body.encode()), 65000)
        self.assertEqual(body.count("](" + "https://github.com/org/repo/actions/runs/"), 40)
        for token in ["@team", "[x](", "<!--", "\n` |"]:
            self.assertNotIn(token, body)
        self.assertIn("team", next(line for line in body.splitlines() if "/runs/" in line))

    def test_long_pause_preserves_history_but_only_scans_three_days(self):
        self.add(1, ["recorded"])
        self.collect()
        self.add(2, ["too old to backfill"])
        self.add(3, ["recent"])
        self.artifacts[0]["created_at"] = "2027-01-17T08:00:00Z"
        self.now += 5 * DAY
        body = self.collect()
        self.assertIn("recorded", body)
        self.assertNotIn("too old to backfill", body)
        self.assertIn("recent", body)

    def test_interrupted_read_and_missed_schedule(self):
        self.add(1, ["first"])
        self.collect()
        self.add(2, ["second"])
        self.add(3, ["third"])
        previous = json.dumps(self.state)
        missing = self.files.pop(2)
        with self.assertRaises(KeyError):
            self.collect()
        self.assertEqual(previous, json.dumps(self.state))
        self.assertEqual(self.writes, ["issues"])
        self.files[2] = missing
        self.now += 2 * DAY
        self.assertIn("second", self.collect())
        self.assertIn("third", self.collect())


if __name__ == "__main__":
    unittest.main()
