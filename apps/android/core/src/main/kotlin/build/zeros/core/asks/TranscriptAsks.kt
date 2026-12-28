package build.zeros.core.asks

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.chat.Message
import kotlinx.serialization.json.JsonObject
import java.time.Instant

/** What the newest turn of a transcript says about asks. Each message is read once and again only when it changed. */
internal class TranscriptAsks(
    private val chatId: String,
) {
    private var rows = emptyMap<String, Row>()

    /** The message of the person that the newest turn began with. */
    var turn: String? = null
        private set

    /** The plan that still waits, if there is one, and then the commands for another computer. */
    var waiting: List<Ask> = emptyList()
        private set

    /** How the steps ended that were asks, by `toolCallId`. */
    var endings: Map<String, Ending> = emptyMap()
        private set
    var changes: Map<String, List<FileChange>> = emptyMap()
        private set

    fun read(
        messages: List<Message>,
        opening: String? = null,
    ) {
        val last = rows
        val newest = mutableListOf<Row>()
        turn = opening
        for (message in messages.asReversed()) {
            val row = last[message.id]?.takeIf { it.message == message } ?: Row(message)
            if (row.isFromPerson) {
                turn = message.id
                break
            }
            newest += row
        }
        rows = newest.associateBy { it.message.id }
        waiting = listOfNotNull(newest.firstNotNullOfOrNull { it.plan }) + newest.mapNotNull { it.command }.asReversed()
        endings = newest.mapNotNull { row -> row.ending?.let { row.toolCallId to it } }.toMap()
        changes = newest.filter { it.changes.isNotEmpty() }.associate { it.toolCallId to it.changes }
    }

    private inner class Row(
        val message: Message,
    ) {
        val isFromPerson: Boolean
        val plan: Plan?
        val command: OnlyOnMac?
        val toolCallId: String
        val ending: Ending?
        val changes: List<FileChange>

        init {
            val payload = message.fields
            val isTool = message.kind == "tool"
            isFromPerson = message.kind == "text" && payload.isFromPerson && payload.words("steeredTurnId") == null
            val reason = message.result?.text("reason")
            plan =
                when {
                    reason != null && reason != "parked" -> null
                    message.permission?.text("state") in setOf("allowed", "denied") -> null
                    isTool -> parked(payload)
                    else -> codexPlan(message, payload)
                }
            command = if (isTool) command(message, payload) else null
            toolCallId = payload.text("toolCallId").orEmpty()
            ending = Ending.fromResult(reason) ?: if (isTool) Ending.of(payload) else null
            changes = if (isTool) AskFrame.codexChanges(payload) else emptyList()
        }
    }

    private fun parked(tool: JsonObject): Plan? {
        val id = tool.child("rawOutput")?.words(AskFrame.PLAN_REVIEW)
        val text = tool.planText
        if (id == null || text == null || tool.text("status") != "pending") return null
        return Plan(
            // The one it had while Claude waited.
            id = AskFrame.PERMISSION + id,
            chatId = chatId,
            agent = ServerValue.Known(AgentId.Claude),
            executionId = null,
            text = text,
            source = Plan.Source.Parked,
            canApprove = true,
            canReject = true,
        )
    }

    private fun codexPlan(
        message: Message,
        row: JsonObject,
    ): Plan? {
        if (message.kind != "text" || !row.isCodexPlan) return null
        return Plan(
            id = Plan.MESSAGE + message.id,
            chatId = chatId,
            agent = ServerValue.Known(AgentId.Codex),
            executionId = null,
            text = row.text("text").orEmpty(),
            source = Plan.Source.Codex,
            canApprove = true,
            canReject = true,
        )
    }

    private fun command(
        message: Message,
        tool: JsonObject,
    ): OnlyOnMac? {
        if (tool.text("status") != "pending" && tool.text("status") != "in_progress") return null
        val input = tool.localCommand ?: return null
        return OnlyOnMac(
            id = "computer:${message.id}",
            chatId = chatId,
            agent = null,
            executionId = null,
            command = input.words("command"),
            reason = input.words("reason") ?: input.words("description"),
            computer = input.words("device") ?: input.words("mac"),
            workspace = input.words("workspace"),
            until = Instant.ofEpochMilli(message.createdAt).plusSeconds(APPROVAL_SECONDS),
        )
    }

    private companion object {
        /** How long the server lets the person's computer ask. */
        const val APPROVAL_SECONDS = 120L
    }
}

private const val WORKSPACE_TOOLS = "zeros_workspace"
private const val LOCAL_COMMAND = "RunLocalCommand"

/** What the command tool for the person's own computers is called with. Each agent writes such a call its own way. */
private val JsonObject.localCommand: JsonObject?
    get() {
        val input = child("rawInput") ?: NOTHING
        val name = "mcp__${WORKSPACE_TOOLS}__$LOCAL_COMMAND"
        val provider = input.text("providerIdentifier")
        return when {
            // Codex. Another server may have a tool of the same name.
            input.text("server") != null -> {
                input.child("arguments").takeIf {
                    input.text("server") == WORKSPACE_TOOLS && input.text("tool") == LOCAL_COMMAND
                }
            }

            // Cursor.
            provider != null && !provider.startsWith("mcp__") -> {
                input.child("args").takeIf { provider == WORKSPACE_TOOLS && input.text("toolName") == LOCAL_COMMAND }
            }

            // Claude.
            else -> {
                input.takeIf { text("title")?.removePrefix("MCP ") == name || input.text("toolName") == name }
            }
        }
    }

/** The payload of a message, without anything if it can't be read. */
internal val Message.fields: JsonObject
    get() =
        try {
            WireJson.parseToJsonElement(payload) as? JsonObject
        } catch (_: IllegalArgumentException) {
            null
        } ?: NOTHING

/** The plan in a call of Claude's `ExitPlanMode`. */
internal val JsonObject.planText: String?
    get() = child("rawInput")?.words("plan")?.takeIf { text("title").equals("ExitPlanMode", ignoreCase = true) }

/** Not what a helper agent was told. */
internal val JsonObject.isFromPerson: Boolean
    get() = text("role") == "user" && flag("queued") != true && text("parentToolId") == null

internal val JsonObject.isCodexPlan: Boolean
    get() =
        flag("codexPlanReady") == true &&
            flag("retracted") != true &&
            text("parentToolId") == null &&
            words("text") != null
