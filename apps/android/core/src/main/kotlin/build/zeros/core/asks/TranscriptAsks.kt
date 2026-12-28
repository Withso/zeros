package build.zeros.core.asks

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.chat.Message
import build.zeros.core.chat.Transcript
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
                if (row.joins != null) {
                    if (turn == null) turn = row.joins
                    continue
                }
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
        val joins: String?
        val isFromPerson: Boolean
        val plan: Plan?
        val command: OnlyOnMac?
        val toolCallId: String
        val ending: Ending?
        val changes: List<FileChange>

        init {
            val payload = message.fields
            val isTool = message.kind == "tool"
            joins = payload.words("steeredTurnId")
            isFromPerson = message.kind == "text" && payload.isFromPerson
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

/** A history row has no route for sending an answer. */
public sealed interface ViewerAsk {
    public val id: String

    public data class Questions(
        override val id: String,
        val items: List<Question.Item>,
    ) : ViewerAsk

    public data class Permission(
        override val id: String,
        val action: Approval.Action,
    ) : ViewerAsk

    public data class Review(
        override val id: String,
        val text: String,
    ) : ViewerAsk
}

public fun Transcript.viewerAsk(hiddenPlans: Collection<String> = emptyList()): ViewerAsk? {
    var waiting: ViewerAsk? = null
    var needsRunningTurn = true
    for (message in messages.asReversed()) {
        if (message.kind != "text" && message.kind != "tool") continue
        val row = message.fields
        if (message.kind == "text" && row.isFromPerson && row.words("steeredTurnId") == null) {
            return waiting.takeIf { !needsRunningTurn || row.isRunning }
        }
        if (waiting != null || row.words("parentToolId") != null) continue
        val result = message.result?.text("reason")
        if (result != null && result != "parked") continue
        val permission = message.permission?.text("state")
        if (permission != null && permission != "waiting") continue
        if (message.kind == "text") {
            if (row.isCodexPlan) {
                if (Plan.MESSAGE + message.id in hiddenPlans) return null
                waiting = ViewerAsk.Review(message.id, row.text("text").orEmpty())
                needsRunningTurn = false
            }
            continue
        }
        if (Ending.of(row) != null) continue
        val status = row.text("status")
        val plan = row.planText
        if (status == "pending" && plan != null && row.text("toolKind") == "switch_mode") {
            val review = row.child("rawOutput")?.words(AskFrame.PLAN_REVIEW)
            if (review != null && AskFrame.PERMISSION + review in hiddenPlans) return null
            waiting = ViewerAsk.Review(message.id, plan)
            needsRunningTurn = review == null
        }
        // Tool progress alone cannot distinguish a permission from work in progress.
        if (waiting == null && permission == "waiting" && result == null) {
            val kind = row["toolKind"] ?: continue
            val call = JsonObject(row + ("kind" to kind))
            val reader = PermissionReader(NOTHING, "", { emptyList() }, call)
            waiting = ViewerAsk.Permission(message.id, reader.action())
            continue
        }
        if (status != "in_progress" || row.text("toolKind") != "question") continue
        val specs = row.child("rawInput")?.children("questions").orEmpty()
        if (specs.isEmpty() || specs.any { it.text("presentation") == "one_click_approval" }) continue
        val items = specs.map { questionItem(it) ?: return null }
        waiting = ViewerAsk.Questions(message.id, items)
    }
    val first = opening ?: return null
    return waiting.takeIf {
        !needsRunningTurn ||
            Message(0, first.id, first.kind, first.payload, first.createdAt).fields.isRunning
    }
}

private val JsonObject.isRunning: Boolean
    get() = child("turnSummary")?.let { it.text("status") == "running" && it.number("endedAt") == null } == true
