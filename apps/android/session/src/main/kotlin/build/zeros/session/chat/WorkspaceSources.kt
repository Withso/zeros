package build.zeros.session.chat

import build.zeros.core.chat.Chat
import build.zeros.core.turns.FileAnswer
import build.zeros.core.turns.LiveAgent
import build.zeros.core.turns.WorkspaceFiles
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/**
 * Messages come from the server, files and tasks from the chat's workspace over its live connection, and pictures also
 * from the web.
 */
internal class WorkspaceSources(
    private val chat: Chat?,
    /** Null without an agent that this phone may ask. */
    private val agent: LiveAgent?,
    /** Null for a person who may only read the messages. */
    private val files: WorkspaceFiles?,
    private val web: WebPictures,
) : ChatSources {
    override suspend fun loadOlder(): Boolean {
        val chat = chat ?: return false
        val before = chat.state.value.transcript
        chat.loadOlder()
        val state = chat.state.value
        return state.failure == null || state.transcript !== before
    }

    override suspend fun refresh() {
        chat?.refresh()
    }

    override suspend fun bytes(address: String): ByteArray? {
        address.toHttpUrlOrNull()?.let { return web.load(it, followRedirects = true) }
        val answer = withContext(Dispatchers.Default) { files?.bytes(address) }
        return (answer as? FileAnswer.Bytes)?.bytes
    }

    override suspend fun portrait(address: String): ByteArray? = address.toHttpUrlOrNull()?.let { web.load(it) }

    override fun file(path: String): Flow<FileState> =
        files?.follow(path)?.map { it.state }?.flowOn(Dispatchers.Default) ?: flowOf(FileState.Unreadable)

    override fun output(task: String): Flow<TaskOutput> =
        agent
            ?.output(task)
            ?.map { if (it == null) TaskOutput.Gone else TaskOutput.Printed(it.text, it.isCut) }
            ?.flowOn(Dispatchers.Default) ?: flowOf(TaskOutput.Gone)

    override suspend fun stop(task: String) {
        agent?.stop(task)
    }
}

private val FileAnswer.state: FileState
    get() =
        when (this) {
            is FileAnswer.Words -> FileState.Words(text, size)
            FileAnswer.Foreign -> FileState.Foreign
            FileAnswer.TooLarge -> FileState.TooLarge
            FileAnswer.Asleep -> FileState.Asleep
            FileAnswer.Missing, FileAnswer.Failed, is FileAnswer.Bytes -> FileState.Unreadable
        }
