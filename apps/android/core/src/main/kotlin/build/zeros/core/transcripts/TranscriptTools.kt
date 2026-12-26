package build.zeros.core.transcripts

import build.zeros.core.transcripts.TranscriptEntry.Tool
import build.zeros.core.transcripts.TranscriptEntry.ToolStatus
import build.zeros.core.transcripts.TranscriptPatterns.SPACE
import build.zeros.core.transcripts.TranscriptPatterns.anyCase
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** Which steps of an agent a chat shows. */
internal object TranscriptTools {
    /** One that runs counts from when it says what it does. One that ended always counts. */
    fun isShown(tool: Tool): Boolean =
        !isConnection(tool) && !isPause(tool) && !isSearchForOwnTools(tool) &&
            (!tool.isUnderWay || tool.hasUnknownEnd || isDescribed(tool))

    /** Older Codex saved its connection to the computer as a step. */
    fun isConnection(tool: Tool): Boolean {
        val output = tool.output.fields
        val state = output.textOf("state")
        return tool.kind == "other" && tool.status == ToolStatus.Completed && tool.nativeCallId.isNullOrEmpty() &&
            tool.input == null && output.size == 2 &&
            output.textOf("environment").let { it != null && it.length <= LONGEST_NAME } &&
            (state == "connected" || state == "disconnected") && tool.title == "Environment $state"
    }

    /** Codex waits on purpose between two steps. */
    fun isPause(tool: Tool): Boolean {
        fun isSleep(value: JsonElement?): Boolean {
            val fields = value.fields
            val duration = fields["durationMs"].asNumber
            return fields.textOf("type") == "sleep" && fields.textOf("id") == tool.nativeCallId &&
                duration != null && duration >= 0 && fields.size == PAUSE_FIELDS
        }
        return tool.kind == "other" && !tool.nativeCallId.isNullOrEmpty() && tool.status != ToolStatus.Failed &&
            !tool.hasUnknownEnd && tool.content.isEmpty() && tool.links.isEmpty() && isSleep(tool.input) &&
            if (tool.output == null) tool.status != ToolStatus.Completed else isSleep(tool.output)
    }

    /** The agent looks up how to use its tools. That counts only if it found others than those of Zeros. */
    private fun isSearchForOwnTools(tool: Tool): Boolean {
        if (tool.kind != "tool_search") return false
        if (tool.isUnderWay) return true
        val query =
            tool.input.fields
                .textOf("query")
                .orEmpty()
        val chosen =
            if (query.startsWith(SELECT)) {
                query
                    .removePrefix(SELECT)
                    .split(",")
                    .map { it.trimmed() }
                    .filter { it.isNotEmpty() }
            } else {
                emptyList()
            }
        val found = chosen.ifEmpty { mutableListOf<String>().also { addToolNames(tool.output, 0, it) } }
        return found.isNotEmpty() && found.all { OWN_TOOL.matches(it.trimmed()) }
    }

    private fun addToolNames(
        value: JsonElement?,
        depth: Int,
        names: MutableList<String>,
    ) {
        if (depth > DEEPEST || names.size >= MOST_NAMES) return
        if (value is JsonArray) return value.take(MOST_NAMES).forEach { addToolNames(it, depth + 1, names) }
        val fields = value.fields
        val name = fields.textOf("tool_name")
        if (fields.textOf("type") == "tool_reference" && name != null) {
            names += name
        } else {
            for (inner in listOf("content", "rawOutput")) fields[inner]?.let { addToolNames(it, depth + 1, names) }
        }
    }

    private fun isDescribed(tool: Tool): Boolean {
        val input = tool.input.fields
        val hasTitle = tool.title.trimmed().let { it.isNotEmpty() && !PLACEHOLDER.matches(it) }
        val isNamed = DESCRIPTIONS[tool.kind].orEmpty().any { input.textOf(it).orEmpty().saysSomething }
        return isNamed ||
            when (tool.kind) {
                "execute", "read", "fetch", "skill", "task" -> hasTitle
                "edit" -> hasTitle || (input["changes"] as? JsonArray).orEmpty().isNotEmpty()
                "web_search" -> hasTitle || input["action"].fields.isNotEmpty()
                "subagent" -> hasTitle || tool.hasOwnSession
                "list" -> LIST_TITLE.containsMatchIn(tool.title)
                "search" -> SEARCH_TITLE.containsMatchIn(tool.title)
                else -> true
            }
    }

    /**
     * Claude saves a helper agent twice: as the step that started it and as a task in the background. The task goes,
     * unless it tells of a failure that the step doesn't.
     */
    fun withoutRepeatedTasks(entries: List<TranscriptEntry>): List<TranscriptEntry> {
        val helpers =
            entries
                .filterIsInstance<Tool>()
                .filter { (it.kind == "subagent" || it.kind == "task") && isShown(it) }
                .groupBy { helperId(it) }
        return entries.filterNot { it is Tool && it.kind == "background_task" && isRepeated(it, helpers) }
    }

    private fun helperId(tool: Tool): String? =
        (tool.output.fields.valueOf("agentId") ?: tool.input.fields["resume"]).asText?.ifEmpty { null }

    private fun isRepeated(
        task: Tool,
        helpers: Map<String?, List<Tool>>,
    ): Boolean {
        val input = task.input.fields
        val isOther = input.textOf("taskType").let { !it.isNullOrEmpty() && it != "local_agent" }
        val same = input.textOf("taskId")?.let { helpers[it] }
        if (isOther || same == null) return false
        val hasFailed = task.status == ToolStatus.Failed
        if (!hasFailed && !task.hasUnknownEnd) return true
        val details =
            listOf("error", "summary").mapNotNull { name ->
                task.output.fields
                    .textOf(name)
                    ?.trimmed()
                    ?.ifEmpty { null }
            }
        return same.any { helper ->
            (!hasFailed || helper.status == ToolStatus.Failed) &&
                (!task.hasUnknownEnd || helper.hasUnknownEnd) &&
                report(helper).let { report -> details.all { it in report } }
        }
    }

    /** What a helper agent answered. */
    private fun report(tool: Tool): String {
        val output = tool.output.fields
        val hasFailed = tool.status == ToolStatus.Failed
        val answer =
            tool.content
                .map { it["content"].fields }
                .filter { it.textOf("type") == "text" }
                .joinToString("") { it.textOf("text").orEmpty() }
        val raw = tool.output
        return when {
            hasFailed && output.textOf("message") != null -> output.textOf("message").orEmpty()
            output.textOf("status") == "async_launched" || answer.trimmed().startsWith(LAUNCHED) -> ""
            answer.isNotEmpty() -> answer
            output.textOf("report") != null -> output.textOf("report").orEmpty()
            output.textOf("status") == "completed" -> ""
            raw.asText != null -> raw.asText.orEmpty()
            hasFailed && raw is JsonArray -> raw.readableItems().take(LONGEST_RAW)
            hasFailed && raw is JsonObject -> raw.toReadableJson().take(LONGEST_RAW)
            else -> ""
        }
    }

    private const val SELECT = "select:"
    private const val LAUNCHED = "Async agent launched successfully."
    private const val LONGEST_NAME = 160
    private const val PAUSE_FIELDS = 3
    private const val DEEPEST = 4
    private const val MOST_NAMES = 64
    private const val LONGEST_RAW = 20_000
    private val OWN_TOOL = Regex("(?:mcp__zeros_workspace__|zeros_workspace[:.])[A-Za-z][A-Za-z0-9_]*")

    /** The fields that say what a step does. */
    private val DESCRIPTIONS =
        mapOf(
            "execute" to listOf("command", "cmd", "script"),
            "read" to listOf("path", "file_path", "filePath", "targetFile", "target_file"),
            "edit" to listOf("file_path", "path", "filePath", "target_file", "targetFile"),
            "list" to listOf("path", "dir", "directory", "command"),
            "search" to listOf("pattern", "query", "glob", "globPattern", "searchTerm", "command", "regex"),
            "fetch" to listOf("url", "URL"),
            "web_search" to listOf("query", "q"),
            "skill" to listOf("skill", "command", "name"),
            "subagent" to listOf("description", "prompt", "task", "agentPath", "name"),
            "task" to listOf("description", "prompt", "task", "agentPath", "name"),
        )

    /** Titles that agents give a step before they know what it does. */
    private val PLACEHOLDER =
        anyCase(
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
                "WebSearch",
                "Web search",
                "Agent",
                "Task",
                "Spawn[ _]?agent",
            ).joinToString("|"),
        )
    private val LIST_TITLE = Regex("""^List$SPACE+(?!files\z)[^${TranscriptPatterns.SPACES}]""")
    private val SEARCH_TITLE = Regex("""^(?:Grep|Glob)$SPACE+[^${TranscriptPatterns.SPACES}]""")
}
