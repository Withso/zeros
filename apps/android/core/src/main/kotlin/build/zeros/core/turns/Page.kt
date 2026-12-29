package build.zeros.core.turns

/** What all turns of one page and all their helpers share. */
internal class Page(
    rows: List<Row>,
    val state: LiveState,
    private val ids: ItemIds,
    private val taskSteps: TaskSteps,
    seenTasks: SeenTasks,
) {
    /** What the agent of the chat and the people wrote, without the parts of its helpers. */
    val own: List<Row>

    val tasks: BackgroundTasks

    /** The groups that stand behind a live line. */
    val open = mutableListOf<Group>()

    private val helperOf = HashMap<String, Row>()
    private val partsOf: Map<String?, List<Row>>
    private val liveIds = state.background?.tasks?.mapTo(HashSet()) { it.id }

    init {
        val helpers = rows.filter { it.isHelper }
        helpers.forEach { row -> row.callId?.let { if (it !in helperOf) helperOf[it] = row } }
        // What belongs to a helper that this page doesn't know stays in the chat, so that nothing is hidden.
        val (parts, own) = rows.partition { row -> helperOf[row.entry.parent].let { it != null && it !== row } }
        this.own = own
        partsOf = parts.groupBy { it.entry.parent }
        taskSteps.update(own)
        val helperIds = helpers.flatMapTo(HashSet()) { (it.entry as Entry.Call).taskIds() }
        tasks = BackgroundTasks(rows, state.background, helperIds, seenTasks)
    }

    /** Everything that the helper of [row] did itself. */
    fun parts(row: Row): List<Row> =
        row.callId
            ?.takeIf { helperOf[it] === row }
            ?.let { partsOf[it] }
            .orEmpty()

    /** If the helper works now. Null if nobody knows. */
    fun isLive(helper: Entry.Call): Boolean? {
        // Codex never says which of its helpers work.
        val ids = helper.taskIds().ifEmpty { return if (state.isGone) false else null }
        return liveIds?.let { live -> ids.any { it in live } }
    }

    /** What the agent waits for while it does nothing itself. */
    val awaited: Now?
        get() {
            val background = state.background?.takeIf { it.isAwaited && it.tasks.isNotEmpty() } ?: return null
            return if (tasks.running.isEmpty()) Now.WaitingForHelpers(background.tasks.size) else Now.WaitingForTasks
        }

    /** What the line of the agent says instead of what it does. */
    val interruption: Working?
        get() =
            when {
                state.isStopping -> Working(WORKING, Now.Stopping, since = null)
                state.reconnectingSince != null -> Working(WORKING, Now.Reconnecting, state.reconnectingSince)
                else -> null
            }

    fun steps(
        row: Row,
        isRunning: Boolean,
    ): List<GroupStep> = taskSteps.complete(row, row.steps(isRunning))

    fun idOf(members: List<String>): String = ids.of(members)

    private val Row.callId: String? get() = (entry as? Entry.Call)?.callId?.takeIf { it.isNotEmpty() }
}

/**
 * The ids of what consists of several messages. It has the id of its first one, and keeps that when older ones join it
 * at the front.
 */
internal class ItemIds {
    private val given = HashSet<String>()

    fun of(members: List<String>): String =
        (members.firstOrNull { it in given } ?: members.first()).also { given += it }
}
