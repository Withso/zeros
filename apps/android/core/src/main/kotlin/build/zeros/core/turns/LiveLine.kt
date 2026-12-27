package build.zeros.core.turns

import build.zeros.core.turns.Entry.Call.Status

/** What an agent does now. It stands below everything else while the agent works. */
internal class LiveLine(
    private val rows: List<Row>,
    /** The last thing that the agent did. */
    private val newest: Row?,
    helpers: List<Helper>,
    /** What it waits for, if somebody said so. */
    private val awaited: Now?,
    /** When the turn or the task began. */
    private val begunAt: Long?,
) {
    private val waitingFor = helpers.filter { it.state == Step.State.Running }

    /** [last] is the group at the end of [items], if one stands there. The line stands for it while it can grow. */
    fun after(
        items: List<ChatItem>,
        last: Group?,
    ): Working {
        if (newest?.isMakingRoom == true) return Working(WORKING, Now.MakingRoom, newest.entry.at)
        val said = items.lastOrNull() as? Said
        if (said?.isBeingWritten == true) return Working(WORKING, Now.Writing, said.at)
        for (group in items.filterIsInstance<Group>().asReversed()) {
            val step = group.steps.lastOrNull { it.isToTell }
            if (step != null) return Working(WORKING, Now.Doing(step), step.startedAt, group.id)
        }
        val (now, since) =
            when {
                awaited != null -> awaited to quietSince()
                waitingFor.isEmpty() || newest?.entry is Entry.Thought -> Now.Thinking to quietSince()
                else -> Now.WaitingForHelpers(waitingFor.size) to waitingSince()
            }
        return Working(WORKING, now, since, last?.id)
    }

    /** A thought isn't told while it runs, and a step that only waits is told as what it waits for. */
    private val Step.isToTell: Boolean
        get() {
            val isWaiting = kind == Step.Kind.Wait && (waitingFor.isNotEmpty() || awaited != null)
            return state == Step.State.Running && kind != Step.Kind.Thought && !isWaiting
        }

    /** Since the last thing was over, or since the beginning. */
    private fun quietSince(): Long? = (rows.mapNotNull { it.endedAt } + listOfNotNull(begunAt)).maxOrNull()

    /** Another helper that is done doesn't end the waiting. */
    private fun waitingSince(): Long =
        (rows.filterNot { it.isHelper }.mapNotNull { it.endedAt } + waitingFor.minOf { it.startedAt }).max()

    /** Null for what goes on or never took time. */
    private val Row.endedAt: Long?
        get() =
            when (entry) {
                is Entry.Person -> entry.at
                is Entry.Words -> entry.updatedAt ?: entry.at
                is Entry.Thought -> if (this === newest) null else entry.updatedAt ?: entry.at
                is Entry.Call -> if (entry.status == Status.Running) null else entry.settledAt ?: entry.updatedAt
                is Entry.Switch, is Entry.Notice, is Entry.Silent, is Entry.Unknown -> null
            }
}

/** A chat has at most one such line, so it needs no id of its own. */
internal const val WORKING = "working"
