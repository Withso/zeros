package build.zeros.core.asks

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

// Redaction can replace different values with identical text anywhere in the input.
private val MASK = Regex("""(?:\[|<)(?:redacted|omitted|truncated|hidden)(?:]|>)""", RegexOption.IGNORE_CASE)

/** Reads `AGENT_PERMISSION_REQUEST`: something the agent wants to do, or Claude's plan. */
internal class PermissionReader(
    private val frame: JsonObject,
    private val chatId: String,
    private val changesOf: (String) -> List<FileChange>,
    private val call: JsonObject = frame.child("request")?.child("toolCall") ?: NOTHING,
) {
    private val request = frame.child("request") ?: NOTHING
    private val input = call.child("rawInput") ?: NOTHING
    private val name = call.words("title")
    private val toolCallId = call.words("toolCallId")
    private val agent = AskFrame.agent(frame["agentId"])
    private val executionId = request.words("executionId") ?: request.words("sessionId")
    private val isExplicit = request.flag("requiresExplicitApproval") == true
    private val reason = input.words("description") ?: input.words("reason")
    private val folder = input.words("cwd")
    private val extras = request.texts("contextItems").filter { it.isNotBlank() }
    private val chatCommand =
        input
            .words("command")
            ?.takeIf {
                agent == ServerValue.Known(AgentId.Claude) && name == "Bash" &&
                    !isExplicit && request.flag("allowLocalPolicies") != false &&
                    request.child("mcpTool") == null && outside() == null && network() == null
            }?.let { input.toString() }
            ?.takeUnless { MASK.containsMatchIn(it) }

    private val choices = request.children("options").mapNotNull(::choice).distinctBy { it.optionId }

    fun read(): AskFrame.Asked? {
        // It was decided before anyone could be asked.
        if (request.text("autoResolution") != null) return null
        val permissionId = frame.words("permissionId") ?: return null
        val id = AskFrame.PERMISSION + permissionId
        val ask =
            when {
                executionId == null || choices.isEmpty() -> null
                isPlan -> plan(id)
                else -> approval(id)
            }
        val route =
            executionId?.let {
                Route.OfPermission(chatId, it, permissionId, first(Approval.Kind.Once), first(Approval.Kind.Deny))
            }
        return AskFrame.Asked(
            ask = ask ?: Unknown(id, chatId, agent, executionId, request.words("title") ?: name),
            route = route.takeIf { ask != null },
            nativeRequestId = request.words("nativeRequestId"),
            toolCallId = toolCallId,
        )
    }

    private fun first(kind: Approval.Kind): String? = choices.find { it.kind == ServerValue.Known(kind) }?.optionId

    private val isPlan: Boolean
        get() {
            val isGate = request.flag("useOptionNames") == true && request.flag("allowLocalPolicies") == false
            // A tool of somebody else can have any name and any input, and a yes to a plan would let it run.
            val isForeign = request.child("mcpTool") != null || name.orEmpty().startsWith(MCP)
            val isNamed = PLAN.matches(name.orEmpty()) || (call.text("kind") == MODE && input.words("plan") != null)
            return !isExplicit && !isGate && !isForeign && isNamed
        }

    private fun plan(id: String) =
        Plan(
            id = id,
            chatId = chatId,
            agent = agent,
            executionId = executionId,
            text = input.text("plan").orEmpty(),
            source = Plan.Source.Live,
            canApprove = first(Approval.Kind.Once) != null,
            canReject = true,
        )

    private fun approval(id: String): Approval {
        val deny =
            choices.find { it.kind == ServerValue.Known(Approval.Kind.Deny) }
                ?: choices.find { it.kind == ServerValue.Known(Approval.Kind.DenyAlways) && !it.lasts }
                ?: Approval.Choice(null, null, ServerValue.Known(Approval.Kind.Deny), lasts = false)
        val more =
            choices.filter {
                val isAlways = it.kind == ServerValue.Known(Approval.Kind.Always)
                it != deny && (!isExplicit || it.isOnce || (isAlways && request.flag("offersAlways") == true))
            }
        val action = action()
        val said =
            when (action) {
                is Approval.Action.Tool -> extras.toSet()
                is Approval.Action.Network -> extras.filterTo(HashSet()) { it.startsWith(NETWORK) }
                is Approval.Action.OutsideWrite -> setOf("Write · ${input.words(OUTSIDE)}")
                else -> emptySet()
            }
        return Approval(
            id = id,
            chatId = chatId,
            agent = agent,
            executionId = executionId,
            title = request.words("title"),
            action = action,
            extras = extras - said,
            choices = more,
            deny = deny,
            isExplicit = isExplicit,
            chatCommand = chatCommand.takeIf { more.any { it.rememberedHere } },
        )
    }

    fun action(): Approval.Action = tool() ?: outside() ?: network() ?: command() ?: changes() ?: other()

    private fun choice(option: JsonObject): Approval.Choice? {
        val id = option.text("optionId") ?: return null
        val raw = option.text("kind").orEmpty()
        val kind = WireJson.decodeFromJsonElement(KIND, JsonPrimitive(raw))
        val needsLocalRule = agent == ServerValue.Known(AgentId.Claude) && request.child("mcpTool") == null
        val lasts =
            when ((kind as? ServerValue.Known)?.value) {
                Approval.Kind.Always -> !needsLocalRule || (chatCommand != null && id == "allow_always")

                Approval.Kind.Workspace -> true

                // Codex calls its plain way out the same.
                Approval.Kind.DenyAlways -> id != "cancel"

                Approval.Kind.Once, Approval.Kind.Deny, null -> false
            }
        val rememberedHere =
            chatCommand != null && lasts && id == "allow_always" &&
                kind == ServerValue.Known(Approval.Kind.Always)
        return Approval.Choice(id, option.words("name"), kind, lasts, rememberedHere)
    }

    private fun tool(): Approval.Action.Tool? {
        val tool = request.child("mcpTool")
        // Claude asks for one itself in Plan mode, and only its name says so.
        val parts = MCP_NAME.matchEntire(name.orEmpty())?.groupValues
        if (tool == null && parts == null) return null
        return Approval.Action.Tool(
            server = tool?.words("server") ?: parts?.get(1),
            name = tool?.words("tool") ?: parts?.get(2) ?: name,
            canMakeChanges = tool?.flag("readOnly")?.not(),
            account = tool?.words("account"),
            origin = tool?.words("origin"),
            values = values(),
            about = null,
        )
    }

    private fun outside(): Approval.Action.OutsideWrite? {
        val path = input.words(OUTSIDE) ?: return null
        return Approval.Action.OutsideWrite(resolved(path), command, reason, folder)
    }

    private fun network(): Approval.Action.Network? {
        val context = input.child("networkApprovalContext")
        val said = extras.find { it.startsWith(NETWORK) }?.removePrefix(NETWORK)
        val host = context?.words("host") ?: said?.substringAfter("://") ?: return null
        val protocol = context?.words("protocol") ?: said?.substringBefore("://", "")?.takeIf { it.isNotEmpty() }
        return Approval.Action.Network(host, protocol, command, reason, folder)
    }

    private fun command() = command?.let { Approval.Action.Command(it, reason, folder) }

    /** A list of words is quoted, because joined it would hide where one ends. */
    private val command: String?
        get() {
            val words = input.texts("argv").ifEmpty { input.texts("command") }
            return if (words.isEmpty()) input.words("command") else words.joinToString(" ", transform = ::quoted)
        }

    private fun quoted(word: String): String =
        if (PLAIN_WORD.matches(word)) word else "'" + word.replace("'", "'\\''") + "'"

    private fun changes(): Approval.Action.Changes? {
        val isEdit = call.text("kind") == "edit" || name in EDITS || CLAUDE_CHANGES.any { it in input }
        if (!isEdit) return null
        val earlier = toolCallId?.let(changesOf).orEmpty().ifEmpty { AskFrame.codexChanges(call) }
        val named = input.texts("filePaths").filter { it.isNotBlank() }
        val known = earlier.flatMapTo(HashSet()) { listOfNotNull(it.path, it.movedFrom) }
        val files =
            FileChange.ofClaude(input)?.let(::listOf)
                ?: (earlier + (named - known).distinct().map { FileChange(it, FileChange.Kind.Unknown, lines = null) })
        return Approval.Action.Changes(files, reason, input.words("grantRoot"))
    }

    private fun other(): Approval.Action.Other {
        val said = listOf("description", "reason").map { Approval.Value(it, reason.orEmpty()) }
        val values = values().filter { it !in said && it.name !in CODEX_FIELDS }
        return Approval.Action.Other(name, request.words("text"), reason, values)
    }

    private fun values(): List<Approval.Value> =
        input.map { (name, value) ->
            Approval.Value(name, if (value is JsonPrimitive) value.content else value.toString())
        }

    /** Codex names the folder from the workspace. */
    private fun resolved(path: String): String {
        if (path.startsWith("/") || folder?.startsWith("/") != true) return path
        val parts = mutableListOf<String>()
        for (part in "$folder/$path".split("/")) {
            when (part) {
                "", "." -> Unit
                ".." -> parts.removeLastOrNull()
                else -> parts += part
            }
        }
        return parts.joinToString("/", prefix = "/")
    }

    private companion object {
        const val NETWORK = "Network · "
        const val OUTSIDE = "codexWriteAccessPath"

        /** What Codex adds for its own use. */
        val CODEX_FIELDS = setOf("approvalKind", "approvalId", "availableDecisions", "cwd")
        val PLAN = Regex("exit.?plan.?mode", RegexOption.IGNORE_CASE)
        const val MODE = "switch_mode"
        const val MCP = "mcp__"
        val MCP_NAME = Regex("$MCP(.+?)__(.+)")
        val PLAIN_WORD = Regex("""[\p{L}\p{N}\-_./:=@%+,]+""")
        val EDITS = setOf("Edit", "Write", "MultiEdit", "NotebookEdit")
        val CLAUDE_CHANGES = setOf("old_string", "new_string", "edits", "new_source")
        val KIND = ServerValue.serializer(Approval.Kind.serializer())
    }
}
