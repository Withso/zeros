package build.zeros.core.transcripts

import build.zeros.core.transcripts.TranscriptEntry.Notice
import build.zeros.core.transcripts.TranscriptEntry.Role
import build.zeros.core.transcripts.TranscriptEntry.Text
import build.zeros.core.transcripts.TranscriptEntry.Tool
import build.zeros.core.transcripts.TranscriptPatterns.SPACE
import build.zeros.core.transcripts.TranscriptPatterns.anyCase

/** The notice that ended this turn, or an attempt at it. */
internal fun TranscriptEntry.isFailureOf(turnId: String): Boolean =
    this is Notice && isError && !isRecoverable && parentToolId.isNullOrEmpty() && !isQuiet && isAbout(turnId)

private fun Notice.isAbout(turnId: String) = failure == null || failure.turnId == turnId

/** What the Mac says at the end of a turn that failed. Null if the turn went on after its last failure. */
internal fun failureOf(
    turnId: String,
    events: List<TranscriptEntry>,
): Notice? {
    var hasGoneOn = false
    for (event in events.asReversed()) {
        if (event is Notice && event.isEndOfTrouble && event.isAbout(turnId)) return null
        if (event is Notice && event.isFailureOf(turnId)) {
            val words = if (hasGoneOn) null else TranscriptFailureWords.of(event)
            return words?.let { event.copy(message = it, rawMessage = event.message) }
        }
        if (event.isModelsWork) hasGoneOn = true
    }
    return null
}

private val Notice.isEndOfTrouble: Boolean
    get() = code == TROUBLE_IS_OVER && parentToolId.isNullOrEmpty()

/** The agent's work in the background goes on. The chat needs this message only to know that. */
internal const val TROUBLE_IS_OVER = "claude-background-recovered"

/** Older agents saved the same error twice, as an answer and as a notice. This is that answer. */
internal fun answerThatRepeats(
    failure: Notice,
    events: List<TranscriptEntry>,
): Text? {
    val before = events.takeWhile { it !== failure }
    val last = before.lastOrNull { it is Text && it.role == Role.Agent && it.parentToolId.isNullOrEmpty() } as? Text
    return last?.takeIf { it.fallback == null && it.wakeup == null && repeats(it.text, failure.message) }
}

private fun repeats(
    answer: String,
    message: String,
): Boolean {
    val said = comparable(answer)
    return said.isNotEmpty() && message.isNotEmpty() &&
        (listOf(message) + message.split("\n")).any { comparable(it) == said }
}

private fun comparable(text: String) =
    failureLine(text)
        .trimmed()
        .replace(SPACES, " ")
        .replace(LAST_POINT, "")
        .lowercase()

/** The message without the agent's name in front. */
internal fun failureLine(message: String): String =
    TranscriptSecrets.readable(message).replace(CLAUDES_MARK, "").replace(AGENT_NAME, "")

private val SPACES = Regex("$SPACE+")
private val LAST_POINT = Regex("""[.!]\z""")
private val CLAUDES_MARK = Regex("^\u2237$SPACE*")
private val AGENT_NAME = anyCase("^(?:Claude Code error|Claude|Codex|Cursor):$SPACE*")

/** The person has to sign the agent in before this turn can go on. */
internal fun needsSignIn(events: List<TranscriptEntry>): Boolean {
    val kind = lastFailureKind(events)
    return if (kind.isNullOrEmpty()) events.any { it.isSignInText } else kind == SIGN_IN
}

internal fun lastFailureKind(events: List<TranscriptEntry>): String? =
    events
        .filterIsInstance<Notice>()
        .lastOrNull {
            it.isError && !it.isRecoverable && it.failure != null && it.parentToolId.isNullOrEmpty() && !it.isQuiet
        }?.failure
        ?.kind

/** Without what only says that the sign-in failed. */
internal fun withoutSignIn(events: List<TranscriptEntry>): List<TranscriptEntry> =
    events.filterNot { event ->
        when (event) {
            is Text -> {
                event.isSignInText
            }

            is Notice -> {
                !event.isRecoverable && event.parentToolId.isNullOrEmpty() &&
                    if (event.failure == null) saysSignInFailed(event.message) else event.failure.kind == SIGN_IN
            }

            is Tool -> {
                event.kind == "model_switch" && event.input.fields.textOf("toModel") == TranscriptFallback.NO_MODEL
            }

            else -> {
                false
            }
        }
    }

internal const val SIGN_IN = "auth-required"
