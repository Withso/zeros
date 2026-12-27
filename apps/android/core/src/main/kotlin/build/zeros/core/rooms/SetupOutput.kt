package build.zeros.core.rooms

import kotlinx.serialization.Serializable

/** The last lines that a setup printed, as plain text. */
public data class SetupOutput(
    val lines: List<String>,
    /** The computer keeps only the first part of a very long output, so what came after these lines is missing. */
    val isCut: Boolean = false,
    /** How many lines stood before these. */
    val before: Int = 0,
) {
    internal companion object {
        /** Enough to show an error, and as many as the Mac gives to an agent. */
        const val LINES = 200
        private const val LONGEST_LINE = 2_000

        /** Colors and movements of a terminal. */
        private val CONTROLS = Regex("\u001B(?:\\[[0-?]*[ -/]*[@-~]|][^\u0007\u001B]*(?:\u0007|\u001B\\\\))")

        fun of(
            log: String,
            isCut: Boolean,
        ): SetupOutput {
            val lines =
                log
                    .replace(CONTROLS, "")
                    .split('\n')
                    .map(::settled)
                    .dropLastWhile { it.isBlank() }
            return SetupOutput(lines.takeLast(LINES), isCut, before = maxOf(0, lines.size - LINES))
        }

        /** A line that was written over and over, such as a progress bar, as it was in the end. */
        private fun settled(line: String): String {
            val last = line.split('\r').lastOrNull { it.isNotEmpty() }.orEmpty()
            return if (last.length <= LONGEST_LINE) last else last.take(LONGEST_LINE) + "…"
        }
    }
}

/** What the computer answers to `workspace.setupInfo`. Its states have other names than those of the document. */
@Serializable
internal class SetupAnswer(
    val command: String?,
    val state: String?,
    val log: String?,
    val truncated: Boolean?,
) {
    /** Null while it runs. */
    val ended: SetupRun.State?
        get() =
            when (state) {
                "passed" -> SetupRun.State.Succeeded
                "failed" -> SetupRun.State.Failed
                "stopped" -> SetupRun.State.Interrupted
                else -> null
            }
}
