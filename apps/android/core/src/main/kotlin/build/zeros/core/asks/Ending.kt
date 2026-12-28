package build.zeros.core.asks

import kotlinx.serialization.json.JsonObject

/** How an ask came to its end. */
public enum class Ending {
    /** Someone answered, or waved it away. */
    Answered,

    /** Nobody answered in time. */
    NoTime,
    TurnStopped,
    WorkspaceStopped,

    /** It is over, and nobody said how. */
    Unknown,
    ;

    internal companion object {
        fun fromResult(reason: String?): Ending? =
            when (reason) {
                "answered" -> Answered
                "expired" -> NoTime
                "stopped", "turn-ended" -> TurnStopped
                else -> null
            }

        private const val DISMISSED = "dismissed "

        /** From the row of a tool, which an update of it looks like as well. Null while it says nothing of an end. */
        fun of(row: JsonObject): Ending? {
            val output = row.child("rawOutput") ?: return null
            val question = output.child("zerosQuestion")
            return when {
                question != null -> {
                    when (question.text("outcome")) {
                        "answered", "declined" -> Answered

                        // Without a reason it was the person who waved it away.
                        "skipped" -> question.text("summary")?.let(::of) ?: Answered

                        else -> null
                    }
                }

                output.text("zerosInputDismissal") != null -> {
                    output.text("zerosInputDismissal")?.let(::of) ?: Unknown
                }

                output.text("message") == "Approved" || output.text("message") == "Denied" -> {
                    Answered
                }

                else -> {
                    null
                }
            }
        }

        private fun of(reason: String): Ending? =
            when {
                !reason.startsWith(DISMISSED, ignoreCase = true) -> null
                "without an answer" in reason -> NoTime
                "turn stopped" in reason -> TurnStopped
                "workspace stopped" in reason -> WorkspaceStopped
                else -> Unknown
            }
    }
}
