package build.zeros.core.turns

import build.zeros.core.turns.Entry.Call.Status

/**
 * The helper that [call] sent out. [sender] says how far the agent is that did it, and [depth] how many helpers that
 * agent has above itself. Null while nobody knows what the helper is for.
 */
internal fun Page.helperOf(
    row: Row,
    call: Entry.Call,
    sender: Progress,
    depth: Int,
): Helper? {
    val parts = if (depth < DEEPEST) parts(row) else emptyList()
    if (call.helperName() == null && call.status == Status.Running && parts.isEmpty()) return null
    val state = stateOf(call, sender)
    val feed = FeedReader(this, parts, state.progress, depth + 1).read(begunAt = call.at)
    val endedAt = if (state == Step.State.Running) null else call.settledAt ?: call.updatedAt
    val report = if (endedAt == null || row.words.isEmpty()) null else row.toReport(endedAt)
    // Some agents write their report into their own feed too.
    val isInFeed = feed.items.any { it is Said && it.text.trim() == report?.text }
    val items = if (report == null || isInFeed) feed.items else feed.items + report
    val now = (items.lastOrNull() as? Working)?.now
    val told = if (report == null) items.lastOrNull { it is Said && it.isAnswer } as? Said else report
    return Helper(
        id = row.id,
        name = call.helperName() ?: call.title.ifBlank { "Agent" },
        task = call.helperTask(),
        state = state,
        startedAt = call.at,
        endedAt = endedAt,
        line = now?.let(Helper.Line::Doing) ?: told?.blocks?.firstLine()?.let(Helper.Line::Said),
        items = items,
        isInBackground = state == Step.State.Running && sender != Progress.Running,
    )
}

private fun Row.toReport(at: Long) = Said("report-$id", words, blocks, at, isAnswer = true)

/** A helper without an end was stopped with its agent, unless it goes on in the background. */
private fun Page.stateOf(
    call: Entry.Call,
    sender: Progress,
): Step.State =
    when {
        call.wasStopped() -> Step.State.Stopped
        call.status == Status.Completed -> Step.State.Done
        call.status == Status.Failed -> Step.State.Failed
        sender == Progress.Running -> Step.State.Running
        isLive(call) ?: (sender == Progress.Over) -> Step.State.Running
        else -> Step.State.Stopped
    }

private val Step.State.progress: Progress
    get() =
        when (this) {
            Step.State.Running -> Progress.Running
            Step.State.Done -> Progress.Over
            Step.State.Failed, Step.State.Stopped -> Progress.BrokenOff
        }

/** Helpers may send out helpers. Below this one, nobody looks any more. */
private const val DEEPEST = 8
