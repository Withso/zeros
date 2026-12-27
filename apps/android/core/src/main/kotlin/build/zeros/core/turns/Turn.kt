package build.zeros.core.turns

/** A turn of the agent: what began it, and all that happened until somebody began the next one. */
internal class Turn(
    /** Null for what the agent did before anybody wrote. */
    private val opener: Row?,
) {
    val rows = mutableListOf<Row>()

    private val opening: Entry.Person? get() = opener?.entry as? Entry.Person
    private val summary: Entry.Summary? get() = opening?.summary

    val begunAt: Long? get() = summary?.startedAt ?: opening?.at

    val id: String? get() = opener?.id

    val hasChanges: Boolean get() = summary?.hasChanges == true

    val isStopped: Boolean get() = summary?.let { it.status == STOPPED || it.stopReason == STOPPED } == true

    val details: Details? get() = summary?.details(opening?.at)

    /** A message that was added to this turn while the agent worked. A page may not know what the turn began with. */
    fun owns(message: Entry.Person): Boolean = message.joins != null && (opener == null || message.joins == opener.id)

    /** For the last turn, [isWorking] says if the agent works, and null that nobody knows. */
    fun progress(isWorking: Boolean?): Progress {
        val status = summary?.status
        val isOver = status != null && status != RUNNING
        val isRunning =
            when (isWorking) {
                null -> status == RUNNING
                true -> !isOver || goesOnAfterEnd
                false -> false
            }
        return when {
            isRunning -> Progress.Running
            status == RUNNING || status == "completed" -> Progress.Over
            else -> Progress.BrokenOff
        }
    }

    /** An agent may go on by itself, for example because a helper reported to it. */
    private val goesOnAfterEnd: Boolean
        get() {
            val end = summary?.endedAt ?: return false
            return rows.any { it.isWork && !it.isCompaction && it.entry.at > end }
        }

    private companion object {
        const val RUNNING = "running"
        const val STOPPED = "cancelled"
    }
}

/** [opening] is what began the turn that [rows] start in the middle of. */
internal fun turnsOf(
    rows: List<Row>,
    opening: Row?,
): List<Turn> {
    val turns = mutableListOf<Turn>()
    for (row in rows) {
        val person = row.entry as? Entry.Person
        val last = turns.lastOrNull()
        val turn =
            when {
                person == null -> last ?: Turn(opening)
                last == null -> if (Turn(opening).owns(person)) Turn(opening) else Turn(row)
                last.owns(person) -> last
                else -> Turn(row)
            }
        if (turn !== last) turns += turn
        turn.rows += row
    }
    return turns
}
