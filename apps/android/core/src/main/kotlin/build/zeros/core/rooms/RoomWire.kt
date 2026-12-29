package build.zeros.core.rooms

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceAddress
import build.zeros.core.chat.ChatAddress
import build.zeros.core.chat.HistoryReply
import kotlinx.serialization.Serializable

/** Only what is named here changes. */
@Serializable
internal class EditRequest(
    val title: String? = null,
    val archived: Boolean? = null,
    val onlyIfUntitled: Boolean? = null,
)

@Serializable
internal class EditReply(
    val chat: Edited,
    val applied: Boolean? = null,
) {
    @Serializable
    class Edited(
        val id: String,
        val title: String,
        val archived: Boolean,
        val closedAt: Long? = null,
    )
}

internal suspend fun CloudClient.edit(
    chat: ChatAddress,
    request: EditRequest,
): EditReply {
    val path = "chats/${encoded(chat.chatId)}/edit"
    val edited =
        post(
            chat.workspace,
            path,
            WireJson.encodeToString(request),
            EditReply.serializer(),
            feature = if (request.archived == true) "chat-closed-at-v1" else null,
        )
    if (edited.chat.id != chat.chatId) throw CloudFailure(CloudFailure.Reason.Unreadable)
    return edited
}

@Serializable
private class StopRequest(
    val chatId: String,
    val throughEpoch: String,
)

@Serializable
private class StopReply(
    val epoch: String,
)

/**
 * Ends the turn of a session and drops what waits behind it. The server wants to be told which turns are meant. One that
 * is behind changes nothing and brings the number to ask with, so the first request asks for it.
 */
internal suspend fun CloudClient.stop(chat: ChatAddress) {
    var epoch = "0"
    repeat(2) {
        val body = WireJson.encodeToString(StopRequest(chat.chatId, epoch))
        epoch = post(chat.workspace, "prompts/stop", body, StopReply.serializer()).epoch
    }
}

@Serializable
private class TitleRequest(
    val chatId: String,
    val messageId: String,
    val prompt: String,
)

@Serializable
private class TitleReply(
    val title: String?,
)

/** A name for the session, from what the person wrote first. Null when the server found none. */
internal suspend fun CloudClient.title(
    chatId: String,
    messageId: String,
    prompt: String,
): String? = chatTitle(WireJson.encodeToString(TitleRequest(chatId, messageId, prompt)), TitleReply.serializer()).title

@Serializable
private class SearchRequest(
    val op: String,
    val params: Params,
) {
    @Serializable
    class Params(
        val query: String,
        val limit: Int,
    )
}

@Serializable
internal class SearchReply(
    val hits: List<Hit>,
) {
    @Serializable
    class Hit(
        val chatId: String,
        val msgId: String,
        val payload: String,
        /** In milliseconds. */
        val createdAt: Long,
    )
}

/** The messages that have all words of [query] in them, whole and in any order. The best one comes first. */
internal suspend fun CloudClient.search(
    workspace: WorkspaceAddress,
    query: String,
    limit: Int,
): List<SearchReply.Hit> {
    val body = WireJson.encodeToString(SearchRequest("messages.search", SearchRequest.Params(query, limit)))
    val reply = post(workspace, "history", body, HistoryReply.serializer(SearchReply.serializer()))
    val owner = reply.workspace
    val isOther =
        owner != null &&
            (
                owner.organizationId != workspace.organizationId ||
                    !owner.id.equals(workspace.workspaceId, ignoreCase = true)
            )
    if (isOther) throw CloudFailure(CloudFailure.Reason.Unreadable)
    return reply.result.hits
}
