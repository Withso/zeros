package build.zeros.core.turns

/**
 * The steps with which an agent changes its list of tasks. Each shows the whole list, which is known only from all such
 * steps before it. They are read once, and again when older ones come in front or one of them changes.
 */
internal class TaskSteps {
    private var rows = emptyList<Row>()
    private var list = TaskList()
    private val steps = HashMap<Row, List<Step>>()

    fun update(own: List<Row>) {
        val now = own.filter { it.changesTasks }
        if (now.size < rows.size || now.subList(0, rows.size) != rows) {
            rows = emptyList()
            list = TaskList()
            steps.clear()
        }
        for (row in now.drop(rows.size)) steps[row] = list.toSteps(row.entry as Entry.Call, isTurnRunning = true)
        rows = now
    }

    /** The [plain] steps of [row] with the list as it was then. */
    fun complete(
        row: Row,
        plain: List<GroupStep>,
    ): List<GroupStep> {
        val told = steps[row] ?: return plain
        return plain.zip(told) { step, withList ->
            GroupStep(step.rowId, step.step.copy(result = withList.result, boxes = withList.boxes), step.files)
        }
    }

    private val Row.changesTasks: Boolean
        get() = entry is Entry.Call && (entry.kind == "task_create" || entry.kind == "task_update")
}
