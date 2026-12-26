package build.zeros.core.transcripts

import build.zeros.core.transcripts.TranscriptEntry.Notice
import build.zeros.core.transcripts.TranscriptEntry.Role
import build.zeros.core.transcripts.TranscriptEntry.Text
import build.zeros.core.transcripts.TranscriptEntry.Tool
import build.zeros.core.transcripts.TranscriptEntry.ToolStatus
import build.zeros.core.transcripts.TranscriptPatterns.ANY
import build.zeros.core.transcripts.TranscriptPatterns.END
import build.zeros.core.transcripts.TranscriptPatterns.WORD_EDGE
import build.zeros.core.transcripts.TranscriptPatterns.anyCase
import kotlinx.serialization.json.JsonArray

/** The chat doesn't show it. Only a full transcript tells of it. */
internal val TranscriptEntry.isQuiet: Boolean
    get() =
        when (this) {
            is Text -> isQuietText(this)
            is Tool -> origin.isMarkedQuiet || isDiagnosis(this)
            is Notice -> origin.isMarkedQuiet || isRoutine(this)
            else -> origin.isMarkedQuiet
        }

private fun isQuietText(text: Text): Boolean {
    val fallback = text.fallback.takeIf { text.role == Role.Agent }
    return when {
        fallback?.provider == "claude" -> {
            fallback.reason != "refusal" && (text.origin.isMarkedQuiet || fallback.scope != "session")
        }

        text.origin.isMarkedQuiet -> {
            true
        }

        fallback?.provider == "codex" -> {
            fallback.reason == "unknown" && fallback.scope == "local"
        }

        else -> {
            text.role == Role.Agent && text.phase == "commentary" &&
                ((text.isFeedback && CLAUDE_ROUTINE.containsMatchIn(text.text)) || isGapInHelper(text))
        }
    }
}

/** Written by Claude's program about itself, not by the model. */
internal val Text.isFeedback: Boolean get() = sourceId.startsWith("claude-feedback-")

private fun isGapInHelper(text: Text) =
    !text.parentToolId.isNullOrEmpty() &&
        text.text in setOf("Subagent details were truncated.", "Some subagent details could not be loaded.")

private fun isRoutine(notice: Notice) =
    CODEX_ADVICE.containsMatchIn(notice.id) ||
        notice.code == "mcp_startup_status" ||
        (notice.id.startsWith("notice-claude-feedback-") && CLAUDE_ROUTINE.containsMatchIn(notice.message))

/** Older cloud computers saved what agents said about themselves as steps. */
private fun isDiagnosis(tool: Tool): Boolean {
    if (tool.kind != "other") return false
    val input = tool.input.fields
    val output = tool.output.fields
    val isHookPrompt = tool.title == "hookPrompt" && input.textOf("type") == "hookPrompt"
    if (isHookPrompt && input.textOf("id").let { it != null && it == tool.nativeCallId }) return true
    if (!tool.nativeCallId.isNullOrEmpty()) return false
    val event = input.textOf("eventName")
    return when (tool.title) {
        "Model verification" -> {
            tool.callId.startsWith("model-verification-") && output["verifications"] is JsonArray
        }

        "Import agent configuration" -> {
            input.textOf("importId") != null && output["results"] is JsonArray
        }

        else -> {
            event != null && tool.title == "Hook · $event" && tool.status != ToolStatus.Failed &&
                output.textOf("status") !in setOf("blocked", "failed", "stopped")
        }
    }
}

private val CODEX_ADVICE =
    Regex("^notice-$ANY+-(?:warning|guardianWarning|configWarning|deprecationNotice)-[0-9]+$END")

private val CLAUDE_ROUTINE =
    Regex(
        """^(?:Hook [^\n]+ failed\.|""" +
            listOf(
                "Installing Claude plugins…",
                """Claude plugin installation finished\.""",
                """Claude authentication (?:is in progress|finished)\.""",
                """Claude is (?:using extra usage|nearing its usage limit)\.""",
                """Claude usage is available again\.""",
                """Claude could not (?:persist some session files|synchronize its session details)\.""",
                """$ANY+ completed its external request\.""",
            ).joinToString("|") { "$it$END" } + ")",
    )

private const val USAGE_CODE = "claude-rate-limit:"

/** From the least to the most urgent. */
private val USAGE =
    listOf(
        "Claude usage is available again.",
        "Claude is using extra usage.",
        "Claude is nearing its usage limit.",
        "Claude has reached its included usage limit. Extra usage is available.",
        "Claude has reached its usage limit. Wait for the limit to reset before retrying.",
    )

/** How much of the subscription is left. A model that says the same sentence is not meant. */
internal val TranscriptEntry.isUsage: Boolean
    get() =
        parentToolId.isNullOrEmpty() &&
            when (this) {
                is Notice -> code?.startsWith(USAGE_CODE) == true
                is Text -> role == Role.Agent && isFeedback && text.trimmed() in USAGE
                else -> false
            }

/**
 * The notices about usage that say something new in a turn, by the message they stand for. Several limits can be told of
 * at once. When one is over, the notice repeats what is still true of the others.
 */
internal fun usageNews(events: List<TranscriptEntry>): Map<String, Notice> {
    val current = LinkedHashMap<String, Notice>()
    val news = HashMap<String, Notice>()
    var last: String? = null
    for (event in events) {
        if (!event.isUsage) continue
        if (event is Notice) {
            current -= OLD_USAGE_CODE
            current[event.code.orEmpty()] = event
        } else if (event is Text) {
            val origin = TranscriptEntry.Origin(event.id)
            current[OLD_USAGE_CODE] =
                Notice(origin, isError = false, event.text.trimmed(), OLD_USAGE_CODE, isRecoverable = true)
        }
        // The last one of those that are equally urgent.
        val worst = current.values.reduce { worst, next -> if (next.urgency >= worst.urgency) next else worst }
        if (worst.message == last) continue
        last = worst.message
        news[event.id] = worst.copy(origin = worst.origin.copy(id = event.id))
    }
    return news
}

private const val OLD_USAGE_CODE = "${USAGE_CODE}legacy"

private val Notice.urgency: Int get() = USAGE.indexOf(message).takeIf { it >= 0 } ?: USAGE.indexOf(USAGE[2])

private val SIGN_IN_FAILURE =
    anyCase(
        "^(?:Failed to authenticate|Authentication (?:required|failed)|OAuth session expired|Invalid API key|" +
            "Unauthorized|Not (?:logged|signed) in)$WORD_EDGE",
    )

internal fun saysSignInFailed(text: String): Boolean = SIGN_IN_FAILURE.containsMatchIn(text.trimmed())

/** Older agents only wrote that the sign-in failed, as if it were an answer. */
internal val TranscriptEntry.isSignInText: Boolean
    get() = this is Text && role != Role.User && parentToolId.isNullOrEmpty() && saysSignInFailed(text)

/** The model itself went on with the turn. What helpers, Zeros or the agent's program did doesn't prove that. */
internal val TranscriptEntry.isModelsWork: Boolean
    get() =
        parentToolId.isNullOrEmpty() && !isQuiet &&
            when (this) {
                is Text -> {
                    (role == Role.Agent || role == Role.Thought) && wakeup == null && !isFeedback && !isSignInText &&
                        (text.saysSomething || isRedacted)
                }

                is Tool -> {
                    (input != null || isUnderWay) && kind !in BOOKKEEPING
                }

                else -> {
                    false
                }
            }

private val BOOKKEEPING =
    setOf("model_switch", "mode_switch", "background_task", "compaction", "budget_stop", SWITCH_OF_AGENT)

internal const val SWITCH_OF_AGENT = "harness_switch"
