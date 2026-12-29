package build.zeros.core.pulls

/** What stands in the way of a pull request and an agent can put right. */
public data class PullRequestFix(
    private val number: Int,
    private val branch: String,
    private val base: String,
    private val hasConflicts: Boolean,
    private val failed: List<PullRequestCheck>,
) {
    /** The words of the Mac, each with what the repository's settings add for this kind of job. */
    public fun job(
        conflictInstructions: String? = null,
        errorInstructions: String? = null,
    ): AgentJob {
        val conflicts = if (hasConflicts) conflictText.withInstructions(conflictInstructions) else null
        val checks = if (failed.isEmpty()) null else checkText.withInstructions(errorInstructions)
        val isOnlyConflicts = checks == null
        return AgentJob(
            text = listOfNotNull(conflicts, checks).joinToString("\n\n"),
            shown = if (isOnlyConflicts) "Resolve" else null,
            action = if (isOnlyConflicts) "resolve" else null,
        )
    }

    private val conflictText
        get() =
            "Merge the remote branch ($base) into your branch and resolve conflicts. " +
                "Then, commit and push your changes"

    private val checkText: String
        get() {
            val address = failed.first().url
            val job = address?.let(ACTIONS_JOB::find)?.destructured
            val log =
                job?.let { (owner, name, id) ->
                    "Read the failed job’s log with `gh api repos/$owner/$name/actions/jobs/$id/logs`. " +
                        "This works while other jobs are still running."
                } ?: (
                    "Open the failing check’s own log from its details page. " +
                        "Run `gh pr checks $number` to find the check if needed."
                )
            val names = failed.joinToString("`, `") { it.name }
            return listOfNotNull(
                "The CI check `$names` is failing on PR #$number (branch `$branch`).",
                address?.let { "Details: $it" },
                log,
                "Fix the root cause, verify the fix locally (build/tests), and commit and push so the check re-runs.",
            ).joinToString(" ")
        }

    private fun String.withInstructions(instructions: String?): String {
        val extra = instructions?.trim()?.ifEmpty { null } ?: return this
        return "$this\n\nThis repository's instructions for this action:\n$extra"
    }

    private companion object {
        val ACTIONS_JOB = Regex("""^https://github\.com/([\w.-]+)/([\w.-]+)/actions/runs/\d+/job/(\d+)(?:[?#]|$)""")
    }
}
