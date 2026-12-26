package build.zeros.core.above

import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.WireJson
import build.zeros.core.auth.exception
import build.zeros.core.chat.HistoryReply
import build.zeros.core.chat.HistoryRequest
import build.zeros.core.chat.HistoryState
import build.zeros.core.chat.Message
import build.zeros.core.chat.MessageChanges
import build.zeros.core.chat.MessagePage
import build.zeros.core.send.FakePrompts
import build.zeros.core.trouble.TroubledChat
import kotlinx.coroutines.CompletableDeferred
import java.time.Instant

/** The server's side of one session: what stands in it, and what was sent. */
internal class FakeChat(
    val id: String,
) {
    val prompts = FakePrompts(id)
    private var messages = emptyList<Message>()
    var revision = 0L
        private set
    private var historyState: HistoryState? = null

    /** What the next reads answer instead. */
    val refusals = mutableListOf<Int>()

    /** The next reads wait for it. */
    var hold: CompletableDeferred<Unit>? = null
    var reads = 0
        private set

    /** The whole session from now on. */
    fun shows(
        beforeEpoch: Long? = null,
        build: TroubledChat.() -> Unit,
    ) {
        messages = TroubledChat.chat(build).transcript.messages
        revision++
        historyState = beforeEpoch?.let { HistoryState(revision, "$it") }
    }

    suspend fun send(
        request: HistoryRequest,
        owner: HistoryReply.Owner,
    ): HttpResponse {
        reads++
        hold?.await()
        refusals.removeFirstOrNull()?.let {
            throw HttpResponse(it, emptyMap(), "{}".encodeToByteArray()).exception(Instant.EPOCH)
        }
        val from = request.params.fromIndex
        val answer =
            if (from == null) {
                val isSame = request.params.revision == revision
                val rows = emptyList<Message>().takeIf { isSame }
                val since = revision.takeIf { isSame }
                val changes = MessageChanges(!isSame, revision, messages.size, since, rows, historyState)
                WireJson.encodeToString(HistoryReply(changes, owner))
            } else {
                val rows = messages.drop(from)
                val page = MessagePage(revision, messages.size, from, messages.size, rows, null, historyState)
                WireJson.encodeToString(HistoryReply(page, owner))
            }
        return HttpResponse(200, emptyMap(), answer.encodeToByteArray())
    }

    companion object {
        fun request(request: HttpRequest): HistoryRequest =
            WireJson.decodeFromString(checkNotNull(request.body).decodeToString())
    }
}
