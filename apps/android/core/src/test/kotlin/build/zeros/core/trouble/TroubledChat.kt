package build.zeros.core.trouble

import build.zeros.core.Fixtures
import build.zeros.core.ServerValue
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceListResponse
import build.zeros.core.WorkspaceState
import build.zeros.core.chat.Message
import build.zeros.core.chat.Transcript
import build.zeros.core.chat.TurnOpening
import java.time.Instant

/** A chat with rows as the worker writes them, each one a second after the one before. */
internal class TroubledChat {
    private val rows = mutableListOf<Message>()

    val transcript get() = Transcript(1, rows.size, rows.toList(), null, null)

    /** The same, but what began the turn is on an earlier page. */
    val withoutOpening: Transcript
        get() {
            val opening = rows.first().let { TurnOpening(it.id, it.kind, it.payload, it.createdAt) }
            return transcript.copy(messages = rows.drop(1), opening = opening)
        }

    /** Of the row that comes next. */
    val now: Long get() = START + rows.size * 1000L

    fun row(
        id: String,
        kind: String,
        payload: String,
    ) = apply { rows += Message(rows.size, id, kind, payload, now) }

    fun prompt(
        id: String,
        status: String? = "completed",
        stopReason: String? = "end_turn".takeIf { status == "completed" },
        agent: String = "claude",
        steers: String? = null,
        endedAt: Long? = (now + 60_000).takeIf { status != "running" },
        isFromOtherChat: Boolean = false,
    ): TroubledChat {
        val summary =
            ""","turnSummary":{"ord":7,"agentId":"$agent","summary":null,"startedAt":$now,"endedAt":$endedAt,""" +
                """"stopReason":${stopReason?.let { "\"$it\"" }},"status":"$status","files":[],"usage":null,""" +
                """"run":{"model":"claude-opus-5-6"}}"""
        val other = ""","localFrom":{"chatId":"other","title":"Other","link":"zeros://chat/other"}"""
        val steered =
            steers?.let { ""","steeredTurnId":"$it"""" }.orEmpty() + other.takeIf { isFromOtherChat }.orEmpty()
        val text = """{"id":"$id","kind":"text","role":"user","text":"Fix the tests","createdAt":$now"""
        return row(id, "text", text + steered + summary.takeIf { status != null }.orEmpty() + "}")
    }

    fun answer(
        text: String = "Done.",
        role: String = "agent",
        extra: String = "",
    ) = "text-${rows.size}".let {
        row(it, "text", """{"id":"$it","kind":"text","role":"$role","text":"$text","createdAt":$now$extra}""")
    }

    fun tool(
        kind: String = "execute",
        status: String = "completed",
        extra: String = ""","rawInput":{"command":"pnpm test"}""",
        at: Long = now,
    ) = "tool-${rows.size}".let {
        val payload =
            """{"id":"$it","kind":"tool","toolCallId":"$it","toolKind":"$kind","title":"A step","status":"$status",""" +
                """"createdAt":$at$extra}"""
        rows += Message(rows.size, it, "tool", payload, at)
        this
    }

    /** What ended [turn], as the worker or the agent itself writes it. */
    fun failure(
        turn: String = "u7",
        cloud: String? = null,
        message: String = "The agent could not complete this request.",
        code: String? = null,
        extra: String = "",
    ) = "notice-failure:$turn-${rows.size}".let {
        val payload =
            """{"id":"$it","kind":"error_notice","severity":"error","message":"$message","recoverable":false,""" +
                cloud?.let { value -> """"cloud":$value,""" }.orEmpty() +
                code?.let { value -> """"code":"$value",""" }.orEmpty() +
                """"turnFailure":{"turnId":"$turn","kind":"protocol-error"},"createdAt":$now$extra}"""
        row(it, "error_notice", payload)
    }

    fun warning(
        code: String,
        message: String,
        cloud: String? = null,
        extra: String = "",
    ) = "notice-${rows.size}".let {
        val payload =
            """{"id":"$it","kind":"error_notice","severity":"warning","recoverable":true,"code":"$code",""" +
                """"message":"$message",${cloud?.let { value -> """"cloud":$value,""" }.orEmpty()}""" +
                """"createdAt":$now$extra}"""
        row(it, "error_notice", payload)
    }

    fun signIn(
        code: String,
        server: String = LINEAR,
        name: String = "Linear",
        reason: String = "sign-in-required",
    ) = warning(
        code,
        "$name needs sign-in. Connect the server to continue.",
        """{"source":"mcp","serverId":"$server","reason":"$reason"}""",
    )

    fun retry() = warning("api_retry", "Temporary connection problem (HTTP 529) — retrying automatically…")

    companion object {
        const val START = 1_798_293_731_000
        const val ME = "me"
        const val LINEAR = "33333333-3333-4333-8333-333333333333"
        const val SENTRY = "44444444-4444-4444-8444-444444444444"

        fun chat(build: TroubledChat.() -> Unit = {}) = TroubledChat().apply(build)

        fun provider(
            reason: String,
            extra: String = "",
        ) = """{"source":"provider","provider":"claude","reason":"$reason"$extra}"""

        fun end(
            id: String,
            state: TurnEnd.State,
        ) = TurnEnd(id, ServerValue.Known(state))

        /** Of this account alone, and at work. */
        fun workspace(
            state: WorkspaceState = WorkspaceState.Running,
            change: Workspace.() -> Workspace = { this },
        ) = Fixtures
            .read<WorkspaceListResponse>("workspaces-list-shared-page")
            .workspaces
            .first()
            .copy(
                state = ServerValue.Known(state),
                creatorUserId = ME,
                readOnly = null,
                following = null,
                canExecute = null,
                canManage = null,
                errorCode = null,
                archivedAt = null,
                setup = null,
                updatedAt = "2026-12-26T14:00:00.000Z",
            ).change()

        fun at(milliseconds: Long): Instant = Instant.ofEpochMilli(milliseconds)
    }
}
