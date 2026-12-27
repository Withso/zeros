package build.zeros.core.turns

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

// What the call that sent out a helper says about it.

internal val Entry.Call.isHelper: Boolean get() = kind == "subagent" || kind == "task"

private val Entry.Call.output: JsonObject get() = rawOutput.fields ?: JsonObject(emptyMap())

/** Null while the agent hasn't said yet what the helper is for. */
internal fun Entry.Call.helperName(): String? {
    val name = input.words("description", "prompt", "task") ?: pathName() ?: title.takeUnless { it.matches(noName) }
    // A whole task can be long, and only its beginning is a name.
    return name
        ?.trim()
        ?.take(2 * LONGEST_NAME)
        ?.replace(spaces, " ")
        ?.cutTo(LONGEST_NAME)
}

/** `/root/check_the_rows` is "Check the rows". */
private fun Entry.Call.pathName(): String? =
    input
        .words("agentPath")
        ?.split('/')
        ?.lastOrNull { it.isNotBlank() }
        ?.replace(joints, " ")
        ?.replaceFirstChar { it.uppercaseChar() }

internal fun Entry.Call.helperTask(): String? = input.words("prompt", "task")

/** The same helper among the tasks that go on in the background. */
internal fun Entry.Call.taskIds(): List<String> = listOfNotNull(output.words("agentId"), input.words("resume"))

/** Somebody stopped it, so it neither did its task nor failed. */
internal fun Entry.Call.wasStopped(): Boolean =
    output["status"].string in stopped || output["_zerosToolCompletion"].string == "unreported"

/** What the helper told the agent, or why it failed. */
internal fun Entry.Call.report(): String {
    val hasFailed = status == Entry.Call.Status.Failed
    val told =
        content
            .mapNotNull { it["content"].fields }
            .filter { it["type"].string == "text" }
            .joinToString("") { it["text"].string.orEmpty() }
    val answer = (rawOutput as? JsonPrimitive)?.string
    return when {
        hasFailed && output["message"].string != null -> output["message"].string

        // Only says that the helper began.
        output["status"].string == "async_launched" || told.startsWith("Async agent launched successfully.") -> null

        told.isNotBlank() -> told

        output["report"].string != null -> output["report"].string

        answer != null -> answer

        hasFailed -> output.words("error", "summary", "stderr")

        else -> null
    }.orEmpty().trim()
}

private val noName = Regex("\\s*|sub_?agent|agent|task|spawn[ _]?agent|delegate", RegexOption.IGNORE_CASE)
private val stopped = setOf("stopped", "killed", "interrupted", "cancelled")
private val spaces = Regex("\\s+")
private val joints = Regex("[_-]+")
private const val LONGEST_NAME = 160
