package build.zeros.core.turns

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** If the agent's program wrote down that a call has begun, but never how it ended. */
internal val Entry.Call.hasNoEnd: Boolean
    get() = rawOutput.fields?.get("_zerosToolCompletion").string == "unreported"

/**
 * If a call is only there for the agent's program, or if nobody can say yet what it is for: a call often comes before
 * its input, and "Reading a file" that turns into "Read Easing.swift" a moment later would only flicker.
 */
internal fun Entry.Call.isHidden(): Boolean =
    isOldConnection() ||
        isShortSleep() ||
        isLoadingOwnTools() ||
        (status == Entry.Call.Status.Running && !hasNoEnd && !isDescribed())

/** Older versions saved the connection to a computer as a call. */
private fun Entry.Call.isOldConnection(): Boolean {
    if (kind != "other" || status != Entry.Call.Status.Completed || !nativeId.isNullOrEmpty() || rawInput != null) {
        return false
    }
    val output = rawOutput.fields ?: return false
    val state = output["state"].string
    return output.size == 2 &&
        output["environment"].string != null &&
        state in setOf("connected", "disconnected") &&
        title == "Environment $state"
}

/** Codex waits a moment between two calls. A sleep that went wrong, or that says more than its length, is shown. */
private fun Entry.Call.isShortSleep(): Boolean {
    if (kind != "other" || nativeId.isNullOrEmpty() || content.isNotEmpty() || hasNoEnd) return false

    fun isSleep(value: JsonElement?): Boolean {
        val fields = value.fields ?: return false
        return fields["type"].string == "sleep" &&
            fields["id"].string == nativeId &&
            fields["durationMs"].number?.let { it >= 0 } == true &&
            fields.size == 3
    }
    return when (status) {
        Entry.Call.Status.Running -> isSleep(rawInput) && (rawOutput == null || isSleep(rawOutput))
        Entry.Call.Status.Completed -> isSleep(rawInput) && isSleep(rawOutput)
        Entry.Call.Status.Failed -> false
    }
}

/** An agent looks up a tool before it uses it. The tools of Zeros itself are nothing that a person added. */
private fun Entry.Call.isLoadingOwnTools(): Boolean {
    if (kind != "tool_search") return false
    if (status == Entry.Call.Status.Running) return true
    val asked = input["query"].string?.takeIf { it.startsWith("select:") }?.removePrefix("select:")
    val names =
        asked
            ?.split(',')
            ?.map { it.trim() }
            ?.filter { it.isNotEmpty() }
            .orEmpty()
            .ifEmpty { toolsFound(rawOutput) + content.flatMap { toolsFound(it) } }
    return names.isNotEmpty() && names.all(OWN_TOOL::matches)
}

private fun toolsFound(
    value: JsonElement?,
    depth: Int = 0,
): List<String> {
    if (depth > DEEPEST) return emptyList()
    value.elements?.let { items -> return items.take(MOST_TOOLS).flatMap { toolsFound(it, depth + 1) } }
    val fields = value.fields ?: return emptyList()
    val name = fields["tool_name"].string
    return if (fields["type"].string == "tool_reference" && name != null) {
        listOf(name)
    } else {
        toolsFound(fields["content"], depth + 1)
    }
}

private fun Entry.Call.isDescribed(): Boolean {
    val hasOwnTitle = !isPlaceholder(title)
    return when (kind) {
        "execute" -> {
            hasOwnTitle || input.command() != null
        }

        "read" -> {
            hasOwnTitle || path() != null
        }

        "edit" -> {
            hasOwnTitle || path() != null || !input["changes"].elements.isNullOrEmpty()
        }

        "list" -> {
            input.words("path", "dir", "directory", "command") != null ||
                (title.startsWith("List ") && !title.equals("List files", ignoreCase = true))
        }

        "search" -> {
            input.words(*PATTERNS, "command") != null || SEARCH_TITLE.containsMatchIn(title)
        }

        "fetch" -> {
            hasOwnTitle || input.words("url", "URL") != null
        }

        "web_search" -> {
            hasOwnTitle || input.words("query", "q") != null || !input["action"].fields.isNullOrEmpty()
        }

        "skill" -> {
            hasOwnTitle || input.skill() != null
        }

        else -> {
            true
        }
    }
}

/** Where the different agents say what they look for. */
internal val PATTERNS = arrayOf("pattern", "query", "glob", "globPattern", "searchTerm", "regex")

internal fun JsonObject.skill(): String? = words("skill", "command", "name")

/** If [title] is what a program calls a call before it knows anything about it. */
internal fun isPlaceholder(title: String): Boolean = title.isBlank() || PLACEHOLDER.matches(title.trim())

private val PLACEHOLDER =
    Regex(
        listOf(
            "Reading file",
            "Editing files?",
            "Running shell command",
            "Searching for files",
            "Searching web",
            "Fetching URL",
            "Finding tools",
            "Grep",
            "Glob",
            "Subagent",
            "Skill",
            "Bash",
            "Shell",
            "Execute",
            "Read",
            "Edit",
            "Write",
            "MultiEdit",
            "List",
            "List files",
            "Fetch",
            "WebFetch",
            "Web ?Search",
            "Agent",
            "Task",
            "Spawn[ _]?agent",
        ).joinToString("|"),
        RegexOption.IGNORE_CASE,
    )

private val SEARCH_TITLE = Regex("^(?:Grep|Glob)\\s+\\S")
private val OWN_TOOL = Regex("(?:mcp__zeros_workspace__|zeros_workspace[:.])[A-Za-z][A-Za-z0-9_]*")

private const val DEEPEST = 4
private const val MOST_TOOLS = 64
