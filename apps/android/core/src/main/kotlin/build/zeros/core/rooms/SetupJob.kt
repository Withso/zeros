package build.zeros.core.rooms

import build.zeros.core.pulls.AgentJob

/**
 * Nothing can run a setup a second time in the cloud, so an agent does it. The words are those of the Mac's "Fix with
 * agent".
 */
internal fun setupJob(
    state: SetupRun.State,
    command: String?,
    output: SetupOutput?,
    repository: String? = null,
): AgentJob {
    val lines = output?.lines.orEmpty()
    val parts =
        listOfNotNull(
            if (state == SetupRun.State.Interrupted) {
                "This workspace's setup was interrupted before it finished."
            } else {
                "This workspace's setup failed."
            },
            repository?.let { "Repository: $it" },
            command?.let { "Setup command:\n${fenced(it)}" },
            if (lines.isEmpty()) {
                "The setup log is no longer available; rerun the setup command to see the error."
            } else {
                "${heading(lines.size, output?.isCut == true)}:\n${fenced(lines.joinToString("\n"))}"
            },
            "Find the cause and fix it, in the repository's files (such as the script the command runs) or the " +
                "environment. Run the setup command again in this workspace to check it passes.",
            "If the command itself has to change, tell me the new command to save as the repository's setup command " +
                "in Zeros (Settings, the project's Scripts section). Don't edit Zeros settings files yourself.",
        )
    return AgentJob(text = parts.joinToString("\n\n"), shown = "Fix the setup")
}

private fun heading(
    count: Int,
    isCut: Boolean,
): String {
    val lines = if (count == 1) "Last 1 line" else "Last $count lines"
    val rest = if (isCut) "the part of the setup log that was kept (its end is missing)" else "the setup log"
    return "$lines of $rest"
}

/** With more ticks than any row of them inside. */
private fun fenced(text: String): String {
    val longest = Regex("`+").findAll(text).maxOfOrNull { it.value.length } ?: 0
    val ticks = "`".repeat(maxOf(longest, 2) + 1)
    return "$ticks\n$text\n$ticks"
}
