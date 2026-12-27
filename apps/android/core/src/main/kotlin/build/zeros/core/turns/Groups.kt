package build.zeros.core.turns

/** One row of a sheet: what the message [rowId] says, or a part of that. [files] is empty if it is about no file. */
internal class GroupStep(
    val rowId: String,
    val step: Step,
    val files: List<String>,
)

internal fun groupOf(
    id: String,
    steps: List<GroupStep>,
): Group =
    Group(
        id = id,
        steps = steps.map { it.step },
        counts = countsOf(steps),
        failed = steps.count { it.step.state == Step.State.Failed },
    )

private fun countsOf(steps: List<GroupStep>): List<Count> {
    val done = steps.groupBy { it.step.kind.activity }
    val counts = (done - null).map { (activity, those) -> countOf(checkNotNull(activity), those) }
    if (counts.isNotEmpty()) return counts
    // Only what nobody would count, so it is named after the most telling of them.
    val rest = steps.groupBy { it.step.kind.loneActivity }
    val activity =
        listOf(Activity.Used, Activity.Said, Activity.Thought).firstOrNull { it in rest } ?: return emptyList()
    return listOf(countOf(activity, rest.getValue(activity)))
}

/** A file counts once, however often it was read or changed. Everything else counts each time. */
private fun countOf(
    activity: Activity,
    steps: List<GroupStep>,
) = Count(
    activity = activity,
    times = steps.flatMapTo(HashSet()) { it.files }.size + steps.count { it.files.isEmpty() },
    isRunning = steps.any { it.step.state == Step.State.Running },
)

/** Null for what is no work of its own. */
private val Step.Kind.activity: Activity?
    get() =
        when (this) {
            Step.Kind.Read, Step.Kind.Search, Step.Kind.List, Step.Kind.WebPage -> Activity.Explored

            Step.Kind.Picture -> Activity.SawPictures

            Step.Kind.Edit, Step.Kind.Delete, Step.Kind.Move -> Activity.Edited

            Step.Kind.Write -> Activity.Wrote

            Step.Kind.Command -> Activity.Ran

            Step.Kind.WebSearch -> Activity.Searched

            Step.Kind.Tool, Step.Kind.Skill, Step.Kind.PullRequest, Step.Kind.Other -> Activity.Used

            Step.Kind.Tasks, Step.Kind.Question, Step.Kind.Approval, Step.Kind.MadeRoom, Step.Kind.Wait,
            Step.Kind.Thought, Step.Kind.Said,
            -> null
        }

private val Step.Kind.loneActivity: Activity
    get() =
        when (this) {
            Step.Kind.Thought -> Activity.Thought
            Step.Kind.Said -> Activity.Said
            else -> Activity.Used
        }
