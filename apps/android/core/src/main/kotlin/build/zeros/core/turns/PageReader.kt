package build.zeros.core.turns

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
        for (turn in turns) {
            items += merges.before(turn)
            val progress = turn.progress(if (turn === turns.last()) state.isWorking else false)
            val feed = FeedReader(page, turn.rows, progress).read(turn.begunAt)
            items += feed.withEnd(turn, isOver = progress != Progress.Running)
            inBackground += feed.helpers.filter { it.isInBackground }
            isLive = progress == Progress.Running
        }
        // The line of an agent that works stays the last one.
        if (!isLive) items += merges.rest
        if (state.isWorking == true && !isLive && !state.isAskingPerson) items += page.lineAfterEnd(turns.lastOrNull())
        return ChatPage(
            items = items,
            startedAt = if (isComplete) rows.firstOrNull()?.entry?.at else null,
            background = Background(inBackground, page.tasks.running),
            open = page.open.toList(),
            endedTasks = page.tasks.ended,
        )
    }

    /** What changed after the answer stands below its end. */
    private fun Feed.withEnd(
        turn: Turn,
        isOver: Boolean,
    ): List<ChatItem> {
        val hasChanges = isOver && turn.hasChanges
        if (answer.isEmpty() && !hasChanges) return items
        // This one began the turn.
        val place = items.indexOfLast { it !is Turning || it.what == Turning.Change.ChatFinished } + 1
        val last = items.lastOrNull { it is Said && it.isAnswer }?.id ?: turn.id
        val end = TurnEnd("end-$last", answer, turn.details, turn.id, hasChanges)
        return items.take(place) + end + items.drop(place)
    }

    /** The agent works again, but nothing of that is here yet. */
    private fun Page.lineAfterEnd(turn: Turn?): Working {
        val compaction = turn?.rows?.lastOrNull { it.isWork }?.takeIf { it.isMakingRoom }
        val now = if (compaction == null) awaited ?: Now.Thinking else Now.MakingRoom
        return Working(WORKING, now, since = compaction?.entry?.at)
    }
}
