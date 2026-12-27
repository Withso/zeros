package build.zeros.core.pulls

import kotlin.test.Test
import kotlin.test.assertEquals

/** The texts are the Mac's (`pr-action-prompts.ts`), letter by letter. */
class PullRequestFixTest {
    private fun fix(
        hasConflicts: Boolean = false,
        vararg failed: PullRequestCheck,
    ) = PullRequestFix(412, "run-stream", "main", hasConflicts, failed.toList())

    private fun failed(
        name: String,
        url: String? = null,
    ) = PullRequestCheck(name, CheckOutcome.Failed, url = url)

    private val conflicts =
        "Merge the remote branch (main) into your branch and resolve conflicts. Then, commit and push your changes"

    @Test
    fun `conflicts are the job behind the Mac's Resolve`() {
        assertEquals(AgentJob(conflicts, "Resolve", "resolve"), fix(hasConflicts = true).job())
    }

    @Test
    fun `a failed job of GitHub Actions names its log`() {
        val url = "https://github.com/withso/zeros/actions/runs/11/job/22?pr=412"
        assertEquals(
            AgentJob(
                "The CI check `Simulator UI` is failing on PR #412 (branch `run-stream`). Details: $url " +
                    "Read the failed job’s log with `gh api repos/withso/zeros/actions/jobs/22/logs`. " +
                    "This works while other jobs are still running. " +
                    "Fix the root cause, verify the fix locally (build/tests), and commit and push so the check re-runs.",
            ),
            fix(false, failed("Simulator UI", url)).job(),
        )
    }

    @Test
    fun `any other check is found on its page`() {
        val other = "https://ci.example.com/o/r/actions/runs/123/job/456"
        val help =
            "Open the failing check’s own log from its details page. " +
                "Run `gh pr checks 412` to find the check if needed. " +
                "Fix the root cause, verify the fix locally (build/tests), and commit and push so the check re-runs."
        assertEquals(
            "The CI check `Lint` is failing on PR #412 (branch `run-stream`). Details: $other $help",
            fix(false, failed("Lint", other)).job().text,
        )
        assertEquals(
            "The CI check `Lint`, `Types` is failing on PR #412 (branch `run-stream`). $help",
            fix(false, failed("Lint"), failed("Types", other)).job().text,
        )
    }

    @Test
    fun `both are one job, each with the repository's own instructions`() {
        val job = fix(true, failed("Lint")).job(" Rebase never. ", "Run pnpm lint.")
        val parts = job.text.split("\n\n")
        assertEquals(conflicts, parts[0])
        assertEquals("This repository's instructions for this action:\nRebase never.", parts[1])
        assertEquals("The CI check `Lint` is failing on PR #412", parts[2].substringBefore(" (branch"))
        assertEquals("This repository's instructions for this action:\nRun pnpm lint.", parts[3])
        assertEquals(4, parts.size)
        assertEquals(null to null, job.shown to job.action)
        assertEquals(conflicts, fix(true).job("  ").text)
    }
}
