package build.zeros.core.transcripts

import build.zeros.core.transcripts.TranscriptEntry.Notice
import build.zeros.core.transcripts.TranscriptEntry.Role
import build.zeros.core.transcripts.TranscriptEntry.Text
import build.zeros.core.transcripts.TranscriptEntry.Tool
import build.zeros.core.transcripts.TranscriptEntry.Unknown

/** What a person wrote and what the agent did because of it. */
internal class TranscriptTurn(
    /** Null for what happened before the first one, or if this version can't read it. */
    val prompt: Text?,
    /** Shared by the parts of one turn that a person wrote into while it ran. Null before the first message. */
    val id: String?,
    val events: MutableList<TranscriptEntry> = mutableListOf(),
) {
    /** With those of the parts before this one. */
    var allEvents: List<TranscriptEntry> = events
        private set

    /** Whether it is the last part, which is the one that says how the turn ended. */
    var isLastPart: Boolean = true
        private set

    val failure: Notice? get() = id?.let { id -> allEvents.lastOrNull { it.isFailureOf(id) } as? Notice }

    /** The failure once more, as an answer. */
    val repeatedFailure: Text? get() = failure?.let { answerThatRepeats(it, allEvents) }

    companion object {
        /** All turns, in order. */
        fun of(entries: List<TranscriptEntry>): List<TranscriptTurn> {
            val turns = mutableListOf<TranscriptTurn>()
            val strays = LinkedHashMap<String, MutableList<TranscriptEntry>>()
            val moved = HashSet<String>()

            fun begin(
                prompt: TranscriptEntry,
                steeredTurnId: String?,
            ) {
                val switches = turns.lastOrNull()?.takeSwitches(moved).orEmpty()
                turns.removeAll { it.isOnlyWaiting }
                val turn = TranscriptTurn(prompt as? Text, steeredTurnId ?: prompt.id)
                if (prompt !is Text) turn.events += prompt
                turn.events += switches
                turns += turn
            }

            for (entry in entries) {
                val turnId = entry.turnId
                when {
                    entry is Tool && TranscriptTools.isConnection(entry) -> {
                        continue
                    }

                    entry is Text && entry.role == Role.User -> {
                        begin(entry, entry.steeredTurnId)
                    }

                    entry is Unknown && entry.isPrompt -> {
                        begin(entry, entry.steeredTurnId)
                    }

                    !turnId.isNullOrEmpty() && turnId != turns.lastOrNull()?.id -> {
                        strays.getOrPut(turnId) { mutableListOf() } += entry
                    }

                    else -> {
                        if (turns.isEmpty()) turns += TranscriptTurn(prompt = null, id = null)
                        turns.last().events += entry
                    }
                }
            }
            turns.removeAll { it.isOnlyWaiting }
            return withStrays(turns, strays).also(::connect)
        }

        /** An agent can go on with a turn after the next message, or after its own first message is no longer here. */
        private fun withStrays(
            turns: List<TranscriptTurn>,
            strays: Map<String, List<TranscriptEntry>>,
        ): List<TranscriptTurn> {
            val owners = turns.associateBy { it.id }
            val (owned, others) = strays.toList().partition { (id, _) -> id in owners }
            for ((id, events) in owned) owners.getValue(id).events += events
            return others.map { (id, events) -> TranscriptTurn(prompt = null, id, events.toMutableList()) } + turns
        }

        private fun connect(turns: List<TranscriptTurn>) {
            for ((before, turn) in turns.zipWithNext()) {
                if (before.id == null || before.id != turn.id) continue
                before.isLastPart = false
                turn.allEvents = before.allEvents + turn.events
            }
        }
    }

    /** Before the first message, an agent that only waits makes no turn. */
    private val isOnlyWaiting: Boolean
        get() = prompt == null && events.all { it is Tool && TranscriptTools.isPause(it) }

    /** A change of the agent is saved just before the message it comes with, and belongs to that one. */
    private fun takeSwitches(moved: MutableSet<String>): List<TranscriptEntry> {
        val switches = events.takeLastWhile { it.isSwitchOfAgent && it.id !in moved }
        repeat(switches.size) { events.removeAt(events.lastIndex) }
        moved += switches.map { it.id }
        return switches
    }
}

internal val TranscriptEntry.isSwitchOfAgent: Boolean get() = this is Tool && kind == SWITCH_OF_AGENT

/**
 * What the agent answered in the end: the texts it calls an answer, or else those after its last step. That is what a
 * folded turn shows.
 */
internal fun answersOf(events: List<TranscriptEntry>): List<Text> {
    val shown = events.filterNot { it.isUsage || it.isUnseen }
    val sinceLastStep =
        shown
            .asReversed()
            .asSequence()
            .filterNot { it.isBesideTheAnswer }
            .takeWhile { it.canEndTurn }
            .mapTo(HashSet()) { it.id }
    return shown.filterIsInstance<Text>().filter {
        it.text.saysSomething && (it.isDeclaredAnswer || it.id in sinceLastStep)
    }
}

private val TranscriptEntry.isUnseen: Boolean
    get() =
        when (this) {
            is Notice -> code == TROUBLE_IS_OVER
            is Text -> (role == Role.Agent || role == Role.Thought) && text.isEmpty() && !isRedacted
            else -> false
        }

private val Text.isDeclaredAnswer: Boolean
    get() = role == Role.Agent && wakeup == null && (phase == "final_answer" || phase == "partial_answer")

/** It can come after the answer without making the answer less final. */
private val TranscriptEntry.isBesideTheAnswer: Boolean
    get() =
        when (this) {
            is Unknown -> true
            is Tool -> kind == "background_task"
            is Notice -> parentToolId.isNullOrEmpty() && code?.startsWith("claude-background-") == true
            is Text -> wakeup?.source == "provider_activity"
            else -> false
        }

private val TranscriptEntry.canEndTurn: Boolean
    get() =
        when (this) {
            is Text -> wakeup == null && (role == Role.System || (role == Role.Agent && phase != "commentary"))
            is Tool -> isSwitchOfAgent || kind == "budget_stop" || isRequestedSummary
            else -> false
        }

/** The person made the agent sum up the session, instead of the agent itself. */
private val Tool.isRequestedSummary: Boolean
    get() = kind == "compaction" && input.fields.textOf("trigger") == "manual"
