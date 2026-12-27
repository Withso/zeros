package build.zeros.core.turns

import build.zeros.core.asks.Answered
import build.zeros.core.markdown.Block
import build.zeros.core.markdown.blocksOf
import kotlin.LazyThreadSafetyMode.NONE

/** An [entry] with all that was made of it, so that nothing is made twice while the message stays as it is. */
internal class Row(
    val entry: Entry,
    /** What the person said to the question or the plan in it. */
    val answered: Answered? = null,
) {
    val id: String get() = entry.id

    private val whileRunning by lazy(NONE) { stepsOf(isRunning = true) }
    private val afterwards by lazy(NONE) { stepsOf(isRunning = false) }

    /** Empty if there is nothing to show. For a thought, [isRunning] says that the agent still thinks it. */
    fun steps(isRunning: Boolean): List<GroupStep> = if (isRunning) whileRunning else afterwards

    /** What [words] consist of. */
    val blocks: List<Block> by lazy(NONE) { blocksOf(words) }

    /** The same while more words come. */
    val growingBlocks: List<Block> by lazy(NONE) { blocksOf(words, isBeingWritten = true) }

    /** What the agent showed with this call. */
    val presented: Said? by lazy(NONE) { (entry as? Entry.Call)?.presented() }

    /** The words of a message, the report of a helper, or why it failed. */
    val words: String by lazy(NONE) {
        when (entry) {
            is Entry.Words -> entry.text
            is Entry.Call -> entry.report()
            else -> ""
        }
    }

    /** A message as one of the steps. */
    val saidStep: GroupStep by lazy(NONE) {
        val step =
            Step(
                id = id,
                kind = Step.Kind.Said,
                subject = blocks.oneLine(),
                startedAt = entry.at,
                boxes = listOf(Box.Words(words, blocks)),
            )
        GroupStep(id, step, emptyList())
    }

    /** News from another chat, which the agent got as if a person had written it. */
    fun noteStep(note: Entry.Person): GroupStep =
        GroupStep(id, Step(id, Step.Kind.Said, subject = note.text.oneLine(), startedAt = note.at), emptyList())

    private fun stepsOf(isRunning: Boolean): List<GroupStep> =
        when (entry) {
            is Entry.Call -> entry.toSteps(isRunning)
            is Entry.Thought -> listOfNotNull(entry.toStep(isRunning))
            else -> emptyList()
        }.map { GroupStep(id, it, filesOf(it)) }

    /** What [step] read or changed. Two steps with the same one touched the same file. */
    private fun filesOf(step: Step): List<String> {
        if (step.kind !in ofFiles) return emptyList()
        val changed = step.boxes.filterIsInstance<Box.Change>().mapNotNull { it.path }
        val named = (entry as? Entry.Call)?.input?.words("file_path", "filePath", "path", "target_file", "targetFile")
        return changed.ifEmpty { listOf(named ?: step.subject ?: step.id) }
    }

    private companion object {
        val ofFiles = setOf(Step.Kind.Read, Step.Kind.Edit, Step.Kind.Write, Step.Kind.Delete, Step.Kind.Move)
    }
}
