package build.zeros.core.turns

import build.zeros.core.markdown.blocksOf
import build.zeros.core.turns.Step.Kind
import build.zeros.core.turns.Step.State

/**
 * The step that a call is, in the words of the app. Null if the chat has nothing to show for it, and for helpers and
 * changes of the agent or the model, which stand in the chat itself.
 */
internal fun Entry.Call.toStep(isTurnRunning: Boolean): Step? {
    if (isQuiet || isHidden() || (kind in STANDS_IN_CHAT && tasks() == null)) return null
    // Work in the background that a helper does is the helper's own card.
    if (kind == "background_task" && input["taskType"].string == "local_agent") return null
    val step = CallReader(this, isTurnRunning).step()
    val choice = permission ?: return step
    return step.copy(result = Step.Result.Reply(choice))
}

/** The same as [toStep], with one step for each file when an agent changed several at once. */
internal fun Entry.Call.toSteps(isTurnRunning: Boolean): List<Step> {
    val step = toStep(isTurnRunning) ?: return emptyList()
    // Only a change of several files has a title.
    if (kind != "edit" || step.title == null || step.state == State.Failed) return listOf(step)
    return fileChanges().mapIndexed { index, change ->
        step.copy(
            id = "$id/$index",
            kind = change.kind,
            subject = change.path?.fileName(),
            title = null,
            result = if (permission != null) step.result else change.size.takeIf { step.state == State.Done },
            boxes = listOfNotNull(change.box),
        )
    }
}

/** Null for a thought that is over and has no words. */
internal fun Entry.Thought.toStep(isRunning: Boolean): Step? {
    val words = text.trim()
    if (words.isEmpty() && !isHidden && !isRunning) return null
    val end = if (isRunning) null else duration?.let { at + it } ?: updatedAt
    return Step(
        id = id,
        kind = Kind.Thought,
        title = if (isHidden) null else thoughtTitle(words, isRunning),
        state = if (isRunning) State.Running else State.Done,
        startedAt = at,
        endedAt = end?.coerceAtLeast(at),
        boxes = if (isHidden || words.isEmpty()) emptyList() else listOf(wordsOf(words, isRunning)),
    )
}

internal fun wordsOf(
    text: String,
    isBeingWritten: Boolean = false,
): Box.Words = Box.Words(text, blocksOf(text, isBeingWritten))

/** A thought often begins with what it is about, in bold or as a short line of its own. */
private fun thoughtTitle(
    words: String,
    isRunning: Boolean,
): String? {
    val line = words.substringBefore('\n').trim()
    val bold = BOLD.find(line)?.groupValues?.get(1)
    // The first line can still grow.
    val isWhole = !isRunning || '\n' in words
    val isShort = line.length <= LONGEST_THOUGHT_TITLE && !LIST_ITEM.containsMatchIn(line)
    val short = if (isWhole && isShort) line.trimStart('#', ' ') else null
    return (bold ?: short)
        ?.replace(MARKS, "")
        ?.asTitle()
        ?.takeIf { it.isNotEmpty() }
}

private val STANDS_IN_CHAT = setOf("subagent", "task", "harness_switch", "model_switch")
private val BOLD = Regex("^\\*\\*(.+?)\\*\\*")
private val LIST_ITEM = Regex("^(?:[-*+>|{`]|\\d+[.)]) ")
private val MARKS = Regex("[*`]+")
private const val LONGEST_THOUGHT_TITLE = 80
