package build.zeros.core.turns

import build.zeros.core.trouble.Stopped

/** Makes a page from what each message says. It remembers what the pages before it said that no message says. */
internal class PageReader {
    private val ids = ItemIds()
    private val taskSteps = TaskSteps()
    private val seenTasks = SeenTasks()

    fun read(
        rows: List<Row>,
        opening: Row?,
        isComplete: Boolean,
        state: LiveState,
    ): ChatPage {
        val page = Page(rows, state, ids, taskSteps, seenTasks)
        val turns = turnsOf(page.own, opening)
        val merges = Merges(state.merges, turns)
        val items = mutableListOf<ChatItem>()
        val inBackground = mutableListOf<Helper>()
        var isLive = false
        var previous: Entry.Summary? = null
        var explicit: Turning.Change? = null
        for (turn in turns) {
            val answered =
                turn.rows.any { row ->
                    val words = row.entry as? Entry.Words
                    words != null && words.isShown && !words.isNote && row.answered == null
                }
            if (answered) {
                val change = turn.summary?.changeFrom(previous)
                if (change != null && change != explicit) items += Turning("switch-${turn.id}", change, turn.id)
                previous = turn.summary
                explicit = null
            }
            items += merges.before(turn)
            val progress = turn.progress(if (turn === turns.last()) state.isWorking else false)
            val original = if (turn === turns.first()) opening?.entry as? Entry.Person else null
            val feed = FeedReader(page, turn.rows, progress, opening = original, turn = turn).read(turn.begunAt)
            explicit =
                feed.items.asReversed().firstNotNullOfOrNull { item ->
                    (item as? Turning)?.what?.takeIf { it is Turning.Change.ToModel || it is Turning.Change.ToAgent }
                } ?: explicit
            val isOver = progress != Progress.Running
            items += feed.withEnd(turn, isOver, turn.stoppedBy(state).takeIf { isOver })
            inBackground += feed.helpers.filter { it.isInBackground }
            isLive = progress == Progress.Running
        }
        // The line of an agent that works stays the last one.
        if (!isLive) items += merges.rest
        if (state.isWorking == true && !isLive) {
            val line = page.interruption ?: if (state.isAskingPerson) null else page.lineAfterEnd(turns.lastOrNull())
            if (line != null) items += line
        }
        return ChatPage(
            items = items,
            startedAt = if (isComplete) rows.firstOrNull()?.entry?.at else null,
            background = Background(inBackground, page.tasks.running),
            open = page.open.toList(),
            endedTasks = page.tasks.ended,
            unheardTasks = page.tasks.unheard,
        )
    }

    /** The last group of steps opens the files of this turn. */
    private fun Feed.withEnd(
        turn: Turn,
        isOver: Boolean,
        stopped: Stopped?,
    ): List<ChatItem> {
        val hasChanges = isOver && turn.hasChanges && turn.summary?.status != "running"
        val ends = mutableListOf<ChatItem>()
        if (answer.isNotEmpty() || hasChanges) {
            val last = items.lastOrNull { it is Said && it.isAnswer }?.id ?: turn.id
            ends += TurnEnd("end-$last", answer, turn.details, turn.id, hasChanges)
        }
        if (stopped != null) ends += StoppedTurn("stopped-${turn.id}", stopped)
        if (ends.isEmpty()) return items
        // "Chat finished" began the turn.
        val place = items.indexOfLast { it !is Turning || it.what == Turning.Change.ChatFinished } + 1
        val result = (items.take(place) + ends + items.drop(place)).toMutableList()
        val id = turn.id
        if (hasChanges && id != null) {
            // The same group may be open while older history brings its first steps.
            val key = "files-$id"
            val last = items.indexOfLast { it is Group }
            if (last >= 0) {
                result[last] = (items[last] as Group).copy(id = key, changedTurn = id)
            } else {
                val before = items.indexOfFirst { it is Said && it.isAnswer }.takeIf { it >= 0 } ?: place
                result.add(before, Group(key, emptyList(), emptyList(), changedTurn = id))
            }
        }
        return result
    }

    private fun Turn.stoppedBy(state: LiveState): Stopped? =
        if (state.stopped == null) Stopped.Unknown.takeIf { isStopped } else state.stopped[id]

    /** The agent works again, but nothing of that is here yet. */
    private fun Page.lineAfterEnd(turn: Turn?): Working {
        val compaction = turn?.rows?.lastOrNull { it.isWork }?.takeIf { it.isMakingRoom }
        val now = if (compaction == null) awaited ?: Now.Thinking else Now.MakingRoom
        return Working(WORKING, now, since = compaction?.entry?.at)
    }
}
