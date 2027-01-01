package build.zeros.core.turns

import build.zeros.core.asks.Answered
import build.zeros.core.chat.senderOf
import build.zeros.core.markdown.blocksOf
import build.zeros.core.turns.Entry.Call.Status
import build.zeros.core.turns.Turning.Change

/** How far an agent is with its turn or its task. */
internal enum class Progress { Running, Over, BrokenOff }

/** What one agent did in one turn, or a helper for its task, as items of a chat. */
internal class Feed(
    val items: List<ChatItem>,
    /** Also those in the background, which aren't in [items]. */
    val helpers: List<Helper>,
    /** All of the answer. Empty without one. */
    val answer: String,
)

internal class FeedReader(
    private val page: Page,
    private val rows: List<Row>,
    private val progress: Progress,
    /** 0 for the agent of the chat, 1 for its helpers, and so on. */
    private val depth: Int = 0,
    private val opening: Entry.Person? = null,
    private val turn: Turn? = null,
) {
    /** What still grows at the end of [items]. */
    private sealed interface Run {
        class Steps(
            val steps: MutableList<GroupStep> = mutableListOf(),
        ) : Run

        class Team(
            val helpers: MutableList<Helper> = mutableListOf(),
        ) : Run

        class Unreadables(
            val ids: MutableList<String> = mutableListOf(),
        ) : Run
    }

    private val isRunning = progress == Progress.Running
    private val isAsking = depth == 0 && page.state.isAskingPerson
    private val awaited = page.awaited.takeIf { depth == 0 }

    /** The last thing that the agent did. */
    private val newest = rows.lastOrNull { it.isWork }
    private val isRecovery = page.state.recoveryTurn != null && page.state.recoveryTurn == turn?.id
    private val ending = if (isRunning) emptySet() else ending()

    private val items = mutableListOf<ChatItem>()
    private val helpers = mutableListOf<Helper>()
    private var growing: Run? = null
    private var hasFinishedAnswer = false

    /** [begunAt] is when the turn or the task began. */
    fun read(begunAt: Long?): Feed {
        rows.forEach(::add)
        val steps = (growing as? Run.Steps)?.steps
        val interruption = page.interruption.takeIf { depth == 0 }
        // The card above the message field shows what waits for an answer.
        if (isRunning && isAsking) steps?.removeAll { it.step.state == Step.State.Running }
        endRun()
        when {
            !isRunning -> {}

            interruption != null -> {
                items += interruption
            }

            !isAsking -> {
                addLiveLine(isAfterSteps = steps != null, begunAt)
            }
        }
        val unfinished = !hasFinishedAnswer && (isRecovery || turn?.summary?.status == "failed")
        val answer = if (isRunning || unfinished) emptyList() else items.filterIsInstance<Said>().filter { it.isAnswer }
        return Feed(items, helpers, answer.joinToString("\n\n") { it.text.trim() })
    }

    private fun Entry.Person.asked(): Asked {
        val state = page.state
        val author =
            from?.ifBlank { null }?.let { Author(it) }
                ?: state.authors.senderOf(id, state.sentIds, null, state.unknownWriter)
        val asked =
            Asked(
                id = id,
                text = text,
                at = at,
                attachments = attachments,
                author = author,
                canChange = canChange && author == null,
                handoff = handoff,
                editText = editText,
                names = names,
                speed = summary?.speed,
            )
        return state.sentNames[id]?.applyTo(asked) ?: asked
    }

    /** A follow-up can lead back to the original only when the viewer wrote both. */
    private fun original(
        row: Row,
        entry: Entry.Person,
        asked: Asked,
    ): Asked? {
        val first = opening ?: return null
        if (row !== rows.first() || entry.joins != first.id || !entry.isOwn || asked.author != null) return null
        if (!first.isReadable || !first.canChange) return null
        return first.asked().takeIf { it.canChange }
    }

    private fun add(row: Row) {
        // The viewer card only names the pending review. Both tool and text plans belong in the chat.
        val plan = page.state.viewerPlan
        if (depth == 0 && plan != null && row.id == plan.id) {
            put(Said(row.id, plan.text, blocksOf(plan.text), row.entry.at, isAnswer = true))
            return
        }
        when (val entry = row.entry) {
            is Entry.Person -> {
                when {
                    entry.isNote -> {
                        grow { Run.Steps() }.steps += row.noteStep(entry)
                    }

                    entry.isChatFinished -> {
                        addTurning(row.id, Change.ChatFinished)
                    }

                    entry.isReadable -> {
                        val asked = entry.asked()
                        val original = original(row, entry, asked)
                        put(if (original == null) asked else asked.copy(original = original))
                    }

                    else -> {
                        grow { Run.Unreadables() }.ids += row.id
                    }
                }
            }

            is Entry.Words -> {
                addWords(row, entry)
            }

            is Entry.Thought -> {
                addStep(row, isRunning = isRunning && row === newest)
            }

            is Entry.Call -> {
                addCall(row, entry)
            }

            is Entry.Switch -> {
                entry.change()?.let { addTurning(row.id, it) }
            }

            is Entry.Unknown -> {
                grow { Run.Unreadables() }.ids += row.id
            }

            is Entry.Notice, is Entry.Silent -> {}
        }
    }

    private fun addWords(
        row: Row,
        entry: Entry.Words,
    ) {
        if (!entry.isShown || (depth == 0 && row.id in page.state.inCards)) return
        if (row.answered != null) return addDecision(row.id, row.answered)
        val isNewest = isRunning && row === newest
        val isAnswer = entry.isDeclaredAnswer || row in ending
        // Words without a phase may become the answer, so they stay in sight until something follows them.
        val stands = page.state.showsInBetween || isAnswer || (isNewest && entry.phase == null)
        if (entry.isNote || !stands) {
            grow { Run.Steps() }.steps += row.saidStep
        } else {
            if (isAnswer && entry.phase != "partial_answer") hasFinishedAnswer = true
            val isBeingWritten = isNewest && awaited == null && !isAsking
            val blocks = if (isBeingWritten) row.growingBlocks else row.blocks
            put(Said(row.id, entry.text, blocks, entry.at, isAnswer, isBeingWritten))
        }
    }

    private fun addCall(
        row: Row,
        entry: Entry.Call,
    ) {
        val change = entry.change()
        val presented = row.presented
        when {
            entry.isQuiet || entry.kind == BACKGROUND_TASK || (depth == 0 && row.id in page.state.inCards) -> {}

            row.answered != null && depth == 0 -> {
                addDecision(row.id, row.answered)
            }

            change != null -> {
                addTurning(row.id, change)
            }

            entry.kind == HARNESS_SWITCH -> {}

            presented != null -> {
                put(presented)
            }

            entry.isHelper -> {
                addHelper(row, entry)
            }

            entry.kind == COMPACTION -> {
                addCompaction(row, entry)
            }

            else -> {
                addStep(row, isRunning)
            }
        }
    }

    private fun addStep(
        row: Row,
        isRunning: Boolean,
    ) {
        val steps = page.steps(row, isRunning).ifEmpty { return }
        grow { Run.Steps() }.steps += steps
    }

    private fun addHelper(
        row: Row,
        entry: Entry.Call,
    ) {
        val helper = page.helperOf(row, entry, progress, depth) ?: return
        helpers += helper
        // Until it is done, one that goes on after the turn stands above the message field instead.
        if (depth > 0 || !helper.isInBackground) grow { Run.Team() }.helpers += helper
    }

    /** While it runs, only the live line says so. If one that the person asked for fails, a card says so. */
    private fun addCompaction(
        row: Row,
        entry: Entry.Call,
    ) {
        val isByPerson = entry.isCompactionByPerson
        val isLine = page.state.showsInBetween || isByPerson || row in ending
        when {
            entry.status == Status.Completed && isLine -> {
                addTurning(row.id, Change.MadeRoom)
            }

            entry.status == Status.Running || isByPerson -> {}

            else -> {
                addStep(row, isRunning)
            }
        }
    }

    private fun addDecision(
        id: String,
        answered: Answered,
    ) {
        endRun()
        if (answered is Answered.PlanReview) endPlan()
        items += Decided(id, answered)
    }

    private fun addTurning(
        id: String,
        change: Change,
    ) {
        endRun()
        if (change is Change.PlanApproved) endPlan()
        val before = items.lastOrNull() as? Turning
        val mode = (change as? Change.ToMode)?.mode
        if (mode == Turning.Mode.FullAccess && before?.what == Change.PlanApproved(mode = null)) {
            items[items.lastIndex] = before.copy(what = Change.PlanApproved(mode))
        } else {
            items += Turning(id, change)
        }
    }

    /** What the agent said to its plan can be copied and shared like an answer, though the turn goes on. */
    private fun endPlan() {
        val said = items.lastOrNull() as? Said ?: return
        if (depth == 0 && !said.isAnswer) items += TurnEnd("end-${said.id}", said.text.trim(), details = null)
    }

    private fun put(item: ChatItem) {
        endRun()
        items += item
    }

    private inline fun <reified R : Run> grow(new: () -> R): R {
        (growing as? R)?.let { return it }
        endRun()
        return new().also { growing = it }
    }

    private fun endRun() {
        when (val ended = growing) {
            is Run.Steps -> {
                val steps = ended.steps
                if (steps.isNotEmpty()) items += groupOf(page.idOf(steps.map { it.rowId }), steps)
            }

            is Run.Team -> {
                items += Helpers(page.idOf(ended.helpers.map { it.id }), ended.helpers)
            }

            is Run.Unreadables -> {
                items += Unreadable(page.idOf(ended.ids))
            }

            null -> {}
        }
        growing = null
    }

    private fun addLiveLine(
        isAfterSteps: Boolean,
        begunAt: Long?,
    ) {
        val last = if (isAfterSteps) items.lastOrNull() as? Group else null
        val line = LiveLine(rows, newest, helpers, awaited, begunAt).after(items, last)
        if (last != null && line.opens == last.id) {
            items.removeAt(items.lastIndex)
            page.open += last
        }
        items += line
    }

    /** The answer of an agent that doesn't name it: its last words, and what may stand between and behind them. */
    private fun ending(): Set<Row> {
        // Losing the chat doesn't undo an answer before the terminal notice. Earlier warnings still count.
        val notice = if (isRecovery) rows.lastOrNull { it.entry is Entry.Notice } else null
        val ending = rows.takeLastWhile { it === notice || it.mayFollowAnswer }
        return ending.dropWhile { it.entry !is Entry.Words || !it.entry.isShown || it.entry.isNote }.toSet()
    }
}
