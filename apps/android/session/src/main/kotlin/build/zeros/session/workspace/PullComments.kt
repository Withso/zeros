package build.zeros.session.workspace

import android.content.res.Resources
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.core.markdown.Block
import build.zeros.core.markdown.Target
import build.zeros.core.pulls.CommentMessage
import build.zeros.core.pulls.PullComment
import build.zeros.core.pulls.PullComments
import build.zeros.core.pulls.PullRequestPageState
import build.zeros.design.ZerosBack
import build.zeros.design.ZerosButton
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosMenuItem
import build.zeros.design.ZerosMenuLine
import build.zeros.design.ZerosSheet
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R
import build.zeros.session.chat.AnswerActions
import build.zeros.session.chat.AnswerText
import build.zeros.session.chat.AnswerWords
import build.zeros.session.chat.FingerMenu
import build.zeros.session.chat.Pictures
import build.zeros.session.chat.WideChart
import build.zeros.session.chat.WideCode
import build.zeros.session.chat.WideTable
import build.zeros.session.chat.asWritten
import build.zeros.session.chat.opensMenu
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import build.zeros.composer.R as ComposerR

private val PullComment.key get() = "$repository#$number:$id"

internal class OpenComment(
    val page: PullRequestPageState,
    val comment: PullComment,
    val finger: Offset?,
    val attached: String?,
) {
    val changed =
        attached?.let {
            it !=
                comment
                    .tile()
                    .source
                    ?.document
                    ?.commentVersion()
        } == true
}

internal class CommentReading {
    var active: OpenComment? by mutableStateOf(null)
        private set

    /** The text can be larger than Android's saved state. A menu at a finger doesn't survive a turn. */
    val link: CommentLink?
        get() =
            active?.takeIf { it.finger == null }?.comment?.let {
                CommentLink(
                    it.repository,
                    it.number,
                    it.id,
                    it.url,
                    active?.attached,
                )
            }

    fun show(
        page: PullRequestPageState,
        comment: PullComment,
        finger: Offset? = null,
        attached: String? = null,
    ) {
        active = OpenComment(page, comment, finger, attached)
    }

    fun close() {
        active = null
    }
}

internal class CommentRows(
    val held: PullComment?,
    val show: (PullComment, Offset?) -> Unit,
    val add: ((PullComment) -> Unit)?,
    val copy: (PullComment) -> Unit,
    val open: (PullComment) -> Unit,
)

@Composable
internal fun commentRows(
    state: PullRequestPageState,
    reading: CommentReading,
    actions: PullCommentActions?,
    page: PullRequestActions,
): CommentRows {
    val context = LocalContext.current
    val pull = reading.active?.page?.pull ?: state.pull
    val held = reading.active?.takeIf { it.finger != null }?.comment
    return CommentRows(
        held = held,
        show = { item, finger ->
            actions?.startReading()
            reading.show(state, item, finger)
        },
        add =
            if (actions?.canAdd == true && !state.isViewOnly) {
                { item ->
                    reading.close()
                    actions.add(item)
                }
            } else {
                null
            },
        copy = {
            reading.close()
            copyText(context, it.first.body.asWritten())?.let { result -> actions?.copied(result) }
        },
        open = {
            reading.close()
            (it.url ?: pull?.url)?.let(page::open)
        },
    )
}

internal fun LazyListScope.comments(
    comments: PullComments,
    rows: CommentRows,
) {
    if (comments.items.isEmpty()) return
    item {
        val count = comments.items.size.toString() + if (comments.threadsTruncated) "+" else ""
        WorkspaceHeading(stringResource(R.string.workspace_pull_comments), note = count)
    }
    items(comments.items, key = { it.key }) { CommentRow(it, rows) }
}

@Composable
private fun CommentRow(
    comment: PullComment,
    rows: CommentRows,
) {
    val add = stringResource(R.string.workspace_pull_add)
    val copy = stringResource(R.string.chat_copy)
    val open = stringResource(R.string.workspace_open_on_github)
    val held = comment === rows.held
    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 8.dp)
            .clip(RoundedCornerShape(16.dp))
            .then(if (held) Modifier.background(ZerosColors.bg2) else Modifier)
            .opensMenu { finger, _ -> rows.show(comment, finger) }
            .clickable(role = Role.Button) { rows.show(comment, null) }
            .semantics(mergeDescendants = true) {
                customActions =
                    listOfNotNull(
                        rows.add?.let {
                            CustomAccessibilityAction(add) {
                                it(comment)
                                true
                            }
                        },
                        CustomAccessibilityAction(copy) {
                            rows.copy(comment)
                            true
                        },
                        CustomAccessibilityAction(open) {
                            rows.open(comment)
                            true
                        },
                    )
            }.heightIn(min = 48.dp)
            .padding(8.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        FirstLetter(comment.first.author)
        Column(Modifier.weight(1f), Arrangement.spacedBy(2.dp)) {
            val location = LocalResources.current.location(comment)
            Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(comment.first.author.withShortWords(), Modifier.weight(1f), ZerosColors.fg1, style = Name)
                if (location != null) {
                    Text(
                        location,
                        Modifier.weight(2f),
                        ZerosColors.fg3,
                        textAlign = TextAlign.End,
                        style = ZerosType.note,
                    )
                }
            }
            AnswerWords(comment.preview, Preview, ZerosColors.fg2, onOpen = {}, maxLines = 4)
            val count = comment.replies.size
            if (count > 0 || comment.commentsTruncated) {
                val amount = if (comment.commentsTruncated) "$count+" else "$count"
                Text(
                    pluralStringResource(R.plurals.workspace_pull_replies, count, amount),
                    color = ZerosColors.fg3,
                    style = ZerosType.note,
                )
            }
        }
    }
}

private fun Resources.location(comment: PullComment): String? {
    val file = comment.path?.substringAfterLast('/') ?: return null
    return getString(ComposerR.string.composer_tile_line, file, comment.line).withShortWords()
}

@Composable
internal fun CommentOver(
    active: OpenComment?,
    reading: CommentReading,
    rows: CommentRows,
    onOpen: (String) -> Unit,
) {
    FingerMenu(
        menu = active?.takeIf { it.finger != null },
        name = { stringResource(ComposerR.string.composer_tile_comment) },
        position = { checkNotNull(it.finger) },
        atStart = { true },
        onClose = reading::close,
    ) { menu ->
        val item = menu.comment
        rows.add?.let {
            ZerosMenuItem(stringResource(R.string.workspace_pull_add), { it(item) }, icon = R.drawable.ic_chat_said)
        }
        ZerosMenuItem(stringResource(R.string.chat_copy), { rows.copy(item) }, icon = R.drawable.ic_chat_copy)
        ZerosMenuLine()
        ZerosMenuItem(stringResource(R.string.workspace_open_on_github), {
            rows.open(item)
        }, icon = R.drawable.ic_workspace_browser)
    }
    val changed = active?.changed == true
    val showing = active?.takeIf { it.finger == null }?.comment
    var wide by remember(showing) { mutableStateOf<Block?>(null) }
    val actions =
        remember(onOpen, showing) {
            AnswerActions(
                open = { if (it is Target.Web) onOpen(it.address) },
                openWide = { wide = it },
                openPicture = {},
                pictures = Pictures { _, _ -> null },
            )
        }
    val list = rememberLazyListState()
    LaunchedEffect(showing) { if (showing != null) list.scrollToItem(0) }
    ZerosSheet(
        shown = showing,
        title = { location(it) ?: getString(ComposerR.string.composer_tile_comment) },
        onClose = reading::close,
        list = list,
        opensAt = COMMENT_HEIGHT,
        titleOverflow = TextOverflow.MiddleEllipsis,
        foot =
            rows.add?.let { add ->
                { comment ->
                    ZerosButton(
                        stringResource(if (changed) R.string.workspace_pull_update else R.string.workspace_pull_add),
                        { add(comment) },
                        Modifier.padding(start = 12.dp, end = 12.dp, top = 6.dp, bottom = 2.dp),
                        height = 40.dp,
                    )
                }
            },
    ) { comment ->
        if (changed) {
            item {
                Text(
                    stringResource(R.string.workspace_pull_edited),
                    Modifier.padding(bottom = 12.dp),
                    color = ZerosColors.fg2,
                    style = ZerosType.note,
                )
            }
        }
        item { Message(comment.first, actions) }
        items(comment.replies) { Message(it, actions) }
    }
    val block = wide ?: return
    val close = { wide = null }
    ZerosBack(current = true, behind = false, onBack = close) { opened ->
        if (opened) {
            when (block) {
                is Block.Code -> WideCode(block, null, close)
                is Block.Table -> WideTable(block, null, actions.open, close)
                is Block.Chart -> WideChart(block, null, actions.open, close)
                else -> Unit
            }
        }
    }
}

@Composable
private fun Message(
    message: CommentMessage,
    actions: AnswerActions,
) {
    Row(Modifier.fillMaxWidth().padding(bottom = 14.dp), Arrangement.spacedBy(12.dp)) {
        FirstLetter(message.author)
        Column(Modifier.weight(1f), Arrangement.spacedBy(2.dp)) {
            Text(message.author.withShortWords(), color = ZerosColors.fg1, style = Name)
            val blocks by produceState<List<Block>>(emptyList(), message) {
                value = withContext(Dispatchers.Default) { message.blocks() }
            }
            AnswerText(blocks, actions)
        }
    }
}

private const val COMMENT_HEIGHT = 331f / 892
private val Name = ZerosType.text.copy(fontWeight = FontWeight.Medium)
private val Preview = ZerosType.text.copy(lineHeight = 24.sp)
