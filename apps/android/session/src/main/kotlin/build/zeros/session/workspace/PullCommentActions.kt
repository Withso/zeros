package build.zeros.session.workspace

import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.mapSaver
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import build.zeros.composer.share.ShareChats
import build.zeros.composer.share.ShareScreen
import build.zeros.composer.share.SharedLook
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.ChatPicker
import build.zeros.core.composer.WritableChats
import build.zeros.core.pulls.PullComment
import build.zeros.core.pulls.PullRequestFailure
import build.zeros.core.pulls.PullRequestPageState
import build.zeros.core.rooms.SessionNotice
import build.zeros.core.rooms.SessionRights
import build.zeros.design.ZerosBack
import build.zeros.design.ZerosPill
import build.zeros.design.withShortWords
import build.zeros.session.R
import kotlinx.coroutines.delay
import build.zeros.composer.R as ComposerR

// Save a version in the visit without putting the whole attached thread into Android saved state.
internal fun String.commentVersion(): String =
    java.util.Base64.getEncoder().encodeToString(
        java.security.MessageDigest
            .getInstance("SHA-256")
            .digest(encodeToByteArray()),
    )

internal class CommentLink(
    val repository: String,
    val number: Int,
    val id: String,
    val url: String?,
    val attached: String? = null,
)

/** The destination belongs to the visit, even if the chat behind it changes. */
internal class PullVisit {
    class Notice(
        /** Null for the field's own plural about what didn't fit. */
        @StringRes val label: Int?,
    )

    val reading = CommentReading()
    var notice by mutableStateOf<Notice?>(null)
    var target by mutableStateOf<CommentLink?>(null)
    var repository: String? by mutableStateOf(null)
    var chatId: String? = null
    var chosenWorkspace: String? = null

    fun begin(chat: String?) {
        clear()
        chatId = chat
    }

    fun clear() {
        reading.close()
        notice = null
        target = null
        chatId = null
        chosenWorkspace = null
    }

    companion object {
        val Saver =
            mapSaver(
                save = { visit: PullVisit ->
                    val link = visit.target ?: visit.reading.link
                    mapOf(
                        "page" to visit.repository,
                        "attached" to link?.attached,
                        "chat" to visit.chatId,
                        "workspace" to visit.chosenWorkspace,
                        "repository" to link?.repository,
                        "number" to link?.number,
                        "id" to link?.id,
                        "url" to link?.url,
                    )
                },
                restore = { saved ->
                    PullVisit().apply {
                        repository = saved["page"] as String?
                        chatId = saved["chat"] as String?
                        chosenWorkspace = saved["workspace"] as String?
                        target =
                            (saved["repository"] as String?)?.let {
                                CommentLink(
                                    it,
                                    saved["number"] as Int,
                                    saved["id"] as String,
                                    saved["url"] as String?,
                                    saved["attached"] as String?,
                                )
                            }
                    }
                },
            )
    }
}

/** The page stays in front of the field even when the chat behind it changes. */
public class PullCommentActions internal constructor(
    private val desk: WorkspaceDesk,
) {
    private var choosing by mutableStateOf<PullComment?>(null)

    internal val reading get() = desk.visit.reading
    internal val canAdd: Boolean get() = desk.rights?.mayWrite == true && desk.requests.attach != null

    // A tile must wait for this visit's read before using a cached thread that may be gone.
    internal var hasRead by mutableStateOf(false)
    private val target: CommentLink? get() = desk.visit.target.takeIf { hasRead }

    internal fun startReading() {
        desk.visit.target = null
        desk.visit.notice = null
    }

    internal fun copied(result: SessionNotice.Passing) {
        val label = if (result == SessionNotice.Copied) R.string.chat_copied else R.string.workspace_notice_too_long
        desk.visit.notice = PullVisit.Notice(label)
    }

    internal fun add(
        comment: PullComment,
        picked: ChatAddress? = null,
    ) {
        if (!canAdd) return
        val visit = desk.visit
        val workspace = desk.workspace?.address ?: return
        val chat =
            picked ?: visit.chatId?.let {
                ChatAddress(workspace.copy(workspaceId = visit.chosenWorkspace ?: workspace.workspaceId), it)
            }
        val rooms = chat?.let { desk.home.rooms.open(it.workspace.workspaceId) }
        val writable =
            chat?.workspace == workspace ||
                desk.home.state.value.rows.any {
                    it.workspace.address == chat?.workspace &&
                        SessionRights.of(it.workspace, desk.home.viewerId).mayWrite
                }
        val sessions = rooms?.state?.value
        if (!writable || chat == null || rooms == null || sessions?.room(chat.chatId)?.isClosed != false) {
            choosing = comment
            return
        }
        val added = desk.requests.attach?.invoke(chat, comment.tile()) ?: return
        visit.chatId = chat.chatId
        visit.chosenWorkspace = chat.workspace.workspaceId
        if (sessions.current?.id != chat.chatId) rooms.show(chat.chatId)
        choosing = null
        visit.notice = PullVisit.Notice(R.string.workspace_pull_added.takeIf { added })
    }

    private fun reopen(
        link: CommentLink,
        state: PullRequestPageState,
    ) {
        val pull = state.pull
        val same = pull?.number == link.number && pull.repository.equals(link.repository, ignoreCase = true)
        val row = pull?.comments?.items?.find { same && it.id == link.id }
        if (row != null) {
            desk.visit.target = null
            reading.show(state, row, attached = link.attached)
            return
        }
        // A missing endpoint or a failed read says nothing about whether the comment still exists.
        if (state.failure != PullRequestFailure.NotFound) {
            if (state.failure != null || state.isMissed) return
            if (same && link.id.startsWith("github:") && pull.comments?.inlineKnown != true) return
            if (same && !link.id.startsWith("github:") && pull.reviews == null) return
        }
        if (same && link.id.startsWith("github:") && pull.comments?.threadsTruncated == true) return
        desk.visit.target = null
        link.url?.takeIf { it.startsWith("https://") }?.let {
            desk.closePage()
            desk.browse(it)
        }
    }

    @Composable
    internal fun Over(state: PullRequestPageState) {
        val link = target
        LaunchedEffect(link, state) {
            if (state.isViewOnly) {
                desk.visit.clear()
            } else if (link != null && !state.isLoading && target === link) {
                reopen(link, state)
            }
        }
        val shown = desk.visit.notice
        if (shown != null) {
            val context = LocalContext.current
            LaunchedEffect(shown) {
                delay(noticeTime(context, SessionNotice.Copied))
                desk.visit.notice = null
            }
            Box(Modifier.fillMaxWidth().statusBarsPadding().padding(top = 56.dp), Alignment.TopCenter) {
                ZerosPill(
                    if (shown.label != null) {
                        stringResource(shown.label)
                    } else {
                        pluralStringResource(ComposerR.plurals.composer_left_out, 1, 1)
                    },
                )
            }
        }
        val comment = choosing?.takeIf { canAdd && !state.isViewOnly } ?: return
        val close = { choosing = null }
        // As for sharing from another app, only the person can choose a replacement for a closed chat.
        ZerosBack(current = true, behind = false, onBack = close) { isChoosing ->
            if (isChoosing) {
                val picker = remember(desk.home) { ChatPicker(desk.home) }
                val choices by picker.chats.collectAsState(WritableChats(isBusy = true))
                val groups =
                    choices.groups?.mapNotNull { (workspace, rooms) ->
                        val address = workspace.address ?: return@mapNotNull null
                        val chats = rooms.map { ShareChats.Chat(it.id, it.name(), it.line?.withShortWords()) }
                        ShareChats.Group(address, workspace.displayName.withShortWords(), chats)
                    }
                Box(Modifier.fillMaxSize().pointerInput(Unit) {}) {
                    ShareScreen(
                        shared = SharedLook(text = comment.preview.joinToString("") { it.text }.withShortWords()),
                        chats = ShareChats(groups, choices.hasFailed, choices.isBusy),
                        onClose = close,
                        onPick = { add(comment, it) },
                        onSearch = picker::search,
                        onTryAgain = picker::again,
                    )
                }
            }
        }
    }
}
