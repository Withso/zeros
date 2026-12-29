package build.zeros.android.session.chat

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import build.zeros.core.turns.Asked
import build.zeros.core.turns.Attachment
import build.zeros.core.turns.Said
import build.zeros.session.chat.AnswerActions
import build.zeros.session.chat.AnswerText
import build.zeros.session.chat.ChatActions
import build.zeros.session.chat.ChatContent
import build.zeros.session.chat.ChatContentState
import build.zeros.session.chat.ChatMenu
import build.zeros.session.chat.ChatMessages
import build.zeros.session.chat.ChatScreens
import build.zeros.session.chat.ChatSources
import build.zeros.session.chat.FileState
import build.zeros.session.chat.HeldMessage
import build.zeros.session.chat.Pictures
import build.zeros.session.chat.TaskOutput
import build.zeros.session.chat.rememberOpenedChat
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf

/** A chat that a test can change, and that remembers what the person wanted. */
internal class FakeChat : ChatActions {
    var state: ChatContentState by mutableStateOf(ChatContentState.Loading)
    var canBranch by mutableStateOf(false)
    var canChange by mutableStateOf(false)
    var time by mutableStateOf(ChatSamples.NOW)
    var helpersHeight by mutableStateOf(0.dp)
    val held = HeldMessage()

    /** What was asked for, in order. */
    val calls = mutableListOf<String>()

    private val pictures = Pictures { _, _ -> null }
    private val answers =
        AnswerActions(
            open = { calls += "follow $it" },
            openWide = { calls += "open wide $it" },
            openPicture = { calls += "open $it" },
            pictures = pictures,
        )

    @Composable
    fun Content(
        modifier: Modifier = Modifier,
        above: Dp = 0.dp,
    ) {
        ChatContent(
            state = state,
            actions = this,
            held = held,
            pictures = pictures,
            answer = { said, selection -> AnswerText(said.blocks, answers, selection = selection) },
            helpers = { Box(Modifier.fillMaxWidth().height(helpersHeight)) },
            modifier = modifier,
            above = above,
            clock = { time },
        )
    }

    @Composable
    fun Menu() = ChatMenu(held, this, canBranch, canChange)

    /** The messages with everything that can be opened from them, as in the app. */
    @Composable
    fun Screens(sources: ChatSources = EmptyWorkspace) {
        val opened = rememberOpenedChat("chat", sources, requests = this, clock = { time })
        opened.state = state
        ChatScreens(opened, "A chat", asleep = {}) { ChatMessages(opened, PaddingValues(0.dp)) }
    }

    override fun openGroup(id: String) {
        calls += "open $id"
    }

    override fun open(
        asked: Asked,
        attachment: Attachment,
    ) {
        calls += "open ${attachment.name} of ${asked.id}"
    }

    override fun copy(text: String) {
        calls += "copy $text"
    }

    override fun share(text: String) {
        calls += "share $text"
    }

    override fun loadOlder() {
        calls += OLDER
    }

    override fun change(asked: Asked) {
        calls += "change ${asked.id}"
    }

    override fun quote(
        messageId: String,
        words: String,
    ) {
        calls += "quote $messageId $words"
    }

    override fun branch(said: Said) {
        calls += "branch ${said.id}"
    }

    override fun openPlan(id: String) {
        calls += "plan $id"
    }

    override fun showDetails(turn: String) {
        calls += "details of $turn"
    }

    override fun updateApp() {
        calls += "update"
    }

    override fun tryAgain() {
        calls += "try again"
    }

    override fun goHome() {
        calls += "home"
    }

    companion object {
        const val OLDER = "older"
    }
}

internal object EmptyWorkspace : ChatSources {
    override suspend fun loadOlder() = true

    override suspend fun refresh() = Unit

    override suspend fun bytes(address: String): ByteArray? = null

    override fun file(path: String): Flow<FileState> = flowOf(FileState.Unreadable)

    override fun output(task: String): Flow<TaskOutput> = flowOf(TaskOutput.Gone)

    override suspend fun stop(task: String) = Unit
}
