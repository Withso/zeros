package build.zeros.core.transcripts

import build.zeros.core.transcripts.TranscriptEntry.Notice
import build.zeros.core.transcripts.TranscriptEntry.Origin
import build.zeros.core.transcripts.TranscriptEntry.Role
import build.zeros.core.transcripts.TranscriptEntry.Text
import build.zeros.core.transcripts.TranscriptEntry.Tool
import java.time.Instant

public enum class TranscriptKind(
    internal val wireName: String,
) {
    /** What each person wrote and what the agent answered in the end. */
    Concise("concise"),

    /** Also everything the agent thought, did and said on the way. */
    Full("full"),
}

/** What stands above a transcript. */
internal class TranscriptHead(
    val title: String?,
    val folder: String?,
    val writtenAt: Instant,
)

/** A session as the Mac copies it, down to the last character. Reads nothing and changes nothing. */
internal class TranscriptDocument(
    private val kind: TranscriptKind,
    private val head: TranscriptHead,
    private val clockTime: (Long) -> String,
) {
    /** The text, and how many messages of a full transcript or turns of a concise one are in it. */
    data class Written(
        val text: String,
        val count: Int,
        /** Older ones are missing, because all of them are too much. The text says so itself. */
        val isCut: Boolean,
    )

    fun write(entries: List<TranscriptEntry>): Written {
        val isFull = kind == TranscriptKind.Full
        val shown =
            TranscriptTools
                .withoutRepeatedTasks(if (isFull) entries else entries.filterNot { it.isQuiet })
                .filter { it !is Tool || (isFull && it.isQuiet) || TranscriptTools.isShown(it) }
                .map { if (it is Text && !it.isQuiet) it.withSentence() else it }
        val steps = shown.filterIsInstance<Tool>().mapTo(HashSet()) { it.callId }
        val (ofHelpers, own) = shown.partition { !it.parentToolId.isNullOrEmpty() && it.parentToolId in steps }
        val sections =
            TranscriptSections(ofHelpers.groupBy { it.parentToolId.orEmpty() }, head.folder?.trimmed(), clockTime)
        val turns = TranscriptTurn.of(own)
        return if (isFull) {
            assembled(everything(turns)) { sections.section(it) }
        } else {
            assembled(turns) { concise(it, sections) }
        }
    }

    /** What the chat says about a change of the model is newer than the text that was saved with it. */
    private fun Text.withSentence() = if (fallback == null) this else copy(text = fallback.sentence)

    private fun concise(
        turn: TranscriptTurn,
        sections: TranscriptSections,
    ): String {
        val hasMissedSignIn = turn.prompt?.hasMissedSignIn == true || needsSignIn(turn.events)
        val events = if (hasMissedSignIn) withoutSignIn(turn.events) else turn.events
        val repeated = turn.repeatedFailure
        val answers = answersOf(events.filterNot { it === repeated })
        return (listOfNotNull(turn.prompt) + answers).joinToString(GAP) { sections.section(it) }
    }

    private fun everything(turns: List<TranscriptTurn>): List<TranscriptEntry> {
        val lastWork = turns.indexOfLast { turn -> turn.events.any { it.isModelsWork } }
        val usage = HashMap<String, Notice>()
        for (turn in turns) if (turn.isLastPart) usage += usageNews(turn.allEvents)
        return turns.flatMapIndexed { index, turn ->
            val signIn =
                when {
                    !lacksSignIn(turn) -> null
                    index < turns.lastIndex && lastWork > index -> "Signed in"
                    else -> "Sign-in required"
                }
            everything(turn, signIn, usage)
        }
    }

    /** Whether the sign-in of the agent stopped it. */
    private fun lacksSignIn(turn: TranscriptTurn): Boolean {
        if (turn.prompt == null) return false
        val kind = lastFailureKind(turn.events)
        return if (kind.isNullOrEmpty()) turn.prompt.hasMissedSignIn || needsSignIn(turn.events) else kind == SIGN_IN
    }

    /** One turn as the chat shows it: an error that the agent got past is gone, and the last one stands at the end. */
    private fun everything(
        turn: TranscriptTurn,
        signIn: String?,
        usage: Map<String, Notice>,
    ): List<TranscriptEntry> {
        val repeated = turn.repeatedFailure
        val kept = if (signIn == null) turn.events else withoutSignIn(turn.events)
        val keptIds = kept.mapTo(HashSet()) { it.id }
        val events = turn.events.filter { it.id in keptIds || it.isQuiet || it === repeated }
        val failure = turn.id?.takeIf { turn.isLastPart }?.let { failureOf(it, turn.allEvents) }
        val ending = failure ?: signIn?.let { Text(Origin("sign-in"), Role.System, it) }
        val shown =
            events.mapNotNull { event ->
                if (event === repeated) return@mapNotNull repeated.asQuiet()
                if (event.isQuiet) return@mapNotNull event
                val row = if (event.isUsage) usage[event.id] else event
                row?.takeUnless { turn.id != null && it.isFailureOf(turn.id) }
            }
        return listOfNotNull(turn.prompt) + shown + listOfNotNull(ending)
    }

    private fun Text.asQuiet() = copy(origin = Origin(id, isMarkedQuiet = true), fallback = null)

    /** From the newest part backwards, so what is left out of a session that is too long is its beginning. */
    private fun <T> assembled(
        parts: List<T>,
        write: (T) -> String,
    ): Written {
        val top = heading()
        val kept = ArrayDeque<String>()
        var length = top.length
        for (part in parts.asReversed()) {
            val text = write(part).ifEmpty { null } ?: continue
            length += text.length + GAP.length
            if (length > LONGEST) {
                if (kept.isEmpty()) kept += TranscriptClipping.start(text, LONGEST - top.length - ROOM) + "\n…"
                return Written((listOf(top, CUT) + kept).joinToString(GAP) + "\n", kept.size, isCut = true)
            }
            kept.addFirst(text)
        }
        return Written((listOf(top) + kept).joinToString(GAP) + "\n", kept.size, isCut = false)
    }

    private fun heading(): String {
        val title =
            head.title
                .orEmpty()
                .trimmed()
                .ifEmpty { "Untitled chat" }
        // To the minute, and in UTC, so it means the same to everyone who gets the text.
        val time = "${head.writtenAt.toString().take(MINUTE)}Z"
        val facts = listOfNotNull(head.folder?.ifEmpty { null }, time, "${kind.wireName} transcript")
        return "# $title\n\n${facts.joinToString(" · ")}\n\n---"
    }

    private companion object {
        const val LONGEST = 2_000_000
        const val ROOM = 128
        const val MINUTE = 16
        const val GAP = "\n\n"
        const val CUT = "_… earlier messages omitted (transcript too large to copy in full)._"
    }
}
