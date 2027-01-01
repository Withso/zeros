package build.zeros.core.asks

import build.zeros.core.CloudFailure
import build.zeros.core.CloudFailure.Reason
import build.zeros.core.link.LinkFrame
import build.zeros.core.link.LinkState
import build.zeros.core.link.WorkspaceLink
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlin.time.Duration

/** A link that stays open for one session, and the workspace behind it, which keeps what waits and what was answered. */
internal class FakeLink(
    private val scope: CoroutineScope,
) : WorkspaceLink {
    /** What goes wrong with the next answer. */
    enum class Fault {
        /** It never arrives. */
        Lost,

        /** It counts, but no word of that comes back. */
        Unconfirmed,

        /** As [Unconfirmed], and nobody hears that the ask is over either. */
        CutOff,
        Invalid,
    }

    override val state = MutableStateFlow(LinkState.Opening)
    override val frames = MutableSharedFlow<LinkFrame>()

    /** What waits, by `questionId` or `permissionId`. */
    private val waiting = LinkedHashMap<String, JsonObject>()

    /** The answer each one took, and the frame that said it was over. A restart forgets it. */
    private val answered = HashMap<String, Pair<String, JsonObject>>()

    /** Every answer that went out, whether it arrived or not. */
    val sent = mutableListOf<JsonObject>()

    /** The `response` of each answer that counted. */
    val taken = mutableListOf<String>()
    var fault: Fault? = null

    /** The turn is someone else's, so no answer from here counts. */
    var isForSomeoneElse = false

    /** Without it, the workspace has nothing to tell of the session. */
    var hasAgent = true

    /** How long a frame takes, in milliseconds. */
    var way = 50L

    private val JsonObject.ownId get() = words("questionId") ?: words("permissionId").orEmpty()

    /** Opens as the real one does: ready, then the session, then all that waits in it. */
    suspend fun opens() {
        frames.emit(LinkFrame("ENGINE_READY", json("""{"type":"ENGINE_READY","capabilities":["plan-review-v1"]}""")))
        state.value = LinkState.Open
        scope.launch {
            delay(2 * way)
            if (hasAgent) loads()
        }
    }

    suspend fun loads(chat: String = CHAT) {
        tell(json("""{"type":"AGENT_SESSION_LOADED","chatId":"$chat","executionId":"exec-1","promptActive":true}"""))
        for (frame in waiting.values.toList()) {
            tell(frame)
            delay(way)
        }
    }

    fun breaks() {
        state.value = LinkState.Opening
    }

    /** [isHeard] is false while the phone is away. */
    suspend fun asks(
        frame: JsonObject,
        isHeard: Boolean = true,
    ) {
        waiting[frame.ownId] = frame
        if (isHeard) tell(frame)
    }

    /** Someone answered it on another device, or it is over. [row] is what its step says about that. */
    suspend fun ends(
        id: String,
        row: String? = null,
        outcome: String = "answered",
        isHeard: Boolean = true,
    ) {
        val frame = waiting.remove(id) ?: error("$id doesn't wait")
        if (!isHeard) return
        val request = frame.child("request") ?: NOTHING
        val step = request.words("toolCallId") ?: request.child("toolCall")?.words("toolCallId")
        if (row != null && step != null) tell(Frames.step(step, row))
        tell(settled(frame, outcome))
    }

    fun restarts() {
        waiting.clear()
        answered.clear()
    }

    private fun settled(
        frame: JsonObject,
        outcome: String,
    ): JsonObject {
        val id = frame.ownId
        return json(
            if ("questionId" in frame) {
                """{"type":"AGENT_QUESTION_SETTLED","agentId":"codex","chatId":"$CHAT","questionId":"$id",
                "outcome":{"outcome":"$outcome"}}"""
            } else {
                """{"type":"AGENT_PERMISSION_SETTLED","agentId":"codex","chatId":"$CHAT","permissionId":"$id"}"""
            },
        )
    }

    suspend fun tell(frame: JsonObject) {
        if (state.value == LinkState.Open) frames.emit(LinkFrame(frame.text("type").orEmpty(), frame))
    }

    override suspend fun ask(
        type: String,
        fields: JsonObject,
        timeout: Duration,
    ): JsonElement = error("an interaction is answered with reply")

    override suspend fun reply(
        type: String,
        fields: JsonObject,
        currentConnection: LinkFrame?,
        sent: (String) -> Unit,
    ): JsonElement {
        if (currentConnection != null && state.value != LinkState.Open) throw CloudFailure(Reason.Unreachable)
        withTimeoutOrNull(PATIENCE) {
            state.first {
                if (it == LinkState.Asleep) throw CloudFailure(Reason.Refused, code = "cloud_workspace_not_running")
                if (it == LinkState.Refused) throw CloudFailure(Reason.Refused, status = 404, code = "not_found")
                it == LinkState.Open
            }
        } ?: throw CloudFailure(Reason.Unreachable)
        val reply = CompletableDeferred<JsonElement>()
        this.sent += JsonObject(fields + json("""{"type":"$type"}"""))
        val replyId = "reply-${this.sent.size}"
        sent(replyId)
        val fault = fault
        this.fault = null
        if (fault != Fault.Lost) scope.launch { take(fields, fault, reply, replyId) }
        val broken =
            scope.launch {
                state.first { it != LinkState.Open }
                reply.completeExceptionally(CloudFailure(Reason.Unreachable))
            }
        try {
            return withTimeoutOrNull(PATIENCE) { reply.await() } ?: throw CloudFailure(Reason.Unreachable)
        } finally {
            broken.cancel()
        }
    }

    private suspend fun take(
        fields: JsonObject,
        fault: Fault?,
        reply: CompletableDeferred<JsonElement>,
        replyId: String,
    ) {
        delay(way)
        val id = fields.ownId
        val response = fields.child("response") ?: error("an answer without a response")
        val frame = waiting[id]
        val refusal =
            when {
                fault == Fault.Invalid -> "invalid-params"
                isForSomeoneElse || (frame == null && answered[id]?.first != response.toString()) -> "session-expired"
                else -> null
            }
        if (refusal != null) {
            delay(way)
            reply.completeExceptionally(CloudFailure(Reason.Refused, code = refusal))
            return
        }
        if (frame != null) {
            waiting.remove(id)
            taken += response.toString()
            val outcome = response.child("outcome")?.text("outcome").orEmpty()
            val result = json("""{"reason":"answered","replyId":"$replyId"}""")
            answered[id] = response.toString() to JsonObject(settled(frame, outcome) + ("result" to result))
        }
        // The same answer again is told again as well.
        if (fault != Fault.CutOff) answered[id]?.let { tell(it.second) }
        delay(way)
        if (fault == null) reply.complete(json("""{"accepted":true}"""))
    }

    override suspend fun send(
        type: String,
        fields: JsonObject,
    ): Unit = error("an answer always waits for its receipt")

    private companion object {
        /** How long the link waits to open, in milliseconds. */
        const val PATIENCE = 10_000L
    }
}
