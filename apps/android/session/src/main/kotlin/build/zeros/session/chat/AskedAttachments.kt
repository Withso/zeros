package build.zeros.session.chat

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.composer.field.TileSign
import build.zeros.core.composer.TileContent
import build.zeros.core.turns.Attachment
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R
import build.zeros.composer.R as ComposerR

/** What was sent with a message, above its words: pictures side by side, then files below each other. */
@Composable
internal fun AskedAttachments(
    attachments: List<Attachment>,
    pictures: Pictures,
    /** Without words below them, a single picture is the whole message and stands large. */
    hasWords: Boolean,
    onOpen: (Attachment) -> Unit,
    /** Null while they have none. */
    onMenu: OnMenu?,
    /** For each of them. */
    modifier: Modifier = Modifier,
) {
    val isAlone = !hasWords && attachments.size == 1
    val (sent, files) = attachments.take(MOST).partition { it.kind == Attachment.Kind.Image }
    Column(verticalArrangement = Arrangement.spacedBy(6.dp), horizontalAlignment = Alignment.End) {
        if (sent.isNotEmpty()) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.End),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                for (picture in sent) {
                    ChatAction {
                        SentPicture(picture, pictures, isAlone, modifier.opensMenu(onMenu)) { onOpen(picture) }
                    }
                }
            }
        }
        if (files.isNotEmpty()) {
            BoxWithConstraints {
                val gap = 6.dp
                val width =
                    if (files.size == 1) {
                        minOf(200.dp, maxWidth)
                    } else if (maxWidth < 320.dp ||
                        LocalDensity.current.fontScale > 1f
                    ) {
                        maxWidth
                    } else {
                        (maxWidth - gap) / 2
                    }
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(gap, Alignment.End),
                    verticalArrangement = Arrangement.spacedBy(gap),
                ) {
                    for (file in files) {
                        ChatAction { SentFile(file, modifier.width(width).opensMenu(onMenu)) { onOpen(file) } }
                    }
                }
            }
        }
    }
}

@Composable
private fun SentPicture(
    picture: Attachment,
    pictures: Pictures,
    isAlone: Boolean,
    modifier: Modifier,
    onOpen: () -> Unit,
) {
    val height = if (isAlone) 200.dp else 148.dp
    // The picture is cut to its place, so its shorter side has to fill it.
    val side = with(LocalDensity.current) { (height * 2).roundToPx() }
    val drawn by rememberDrawn(picture.asPicture().address, side, pictures)
    Box(
        modifier
            .size(if (isAlone) 150.dp else 118.dp, height)
            .clip(RoundedCornerShape(if (isAlone) 16.dp else 12.dp))
            .background(ZerosColors.bg2)
            .clickable(role = Role.Image, onClick = onOpen)
            .semantics { contentDescription = picture.name },
        contentAlignment = Alignment.Center,
    ) {
        val shown = (drawn as? Drawn.Ready)?.image
        if (shown == null) {
            Icon(painterResource(R.drawable.ic_chat_picture), null, Modifier.size(20.dp), ZerosColors.fg3)
        } else {
            Image(shown, null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
        }
    }
}

@Composable
private fun SentFile(
    file: Attachment,
    modifier: Modifier,
    onOpen: () -> Unit,
) {
    Row(
        modifier
            .semantics(mergeDescendants = true) {}
            .clip(RoundedCornerShape(14.dp))
            .background(ZerosColors.bg3)
            .border(1.dp, ZerosColors.composerBorder, RoundedCornerShape(14.dp))
            .then(
                if (file.path == null &&
                    file.chat == null
                ) {
                    Modifier
                } else {
                    Modifier.clickable(role = Role.Button, onClick = onOpen)
                },
            ).heightIn(min = 64.dp)
            .padding(horizontal = 10.dp, vertical = 6.dp),
        Arrangement.spacedBy(10.dp),
        Alignment.CenterVertically,
    ) {
        TileSign(file.chat ?: TileContent.File(file.name, file.mimeType, file.size ?: 0L, ""))
        Column(Modifier.weight(1f, fill = false)) {
            Text(
                (file.chat?.title ?: file.name).withShortWords(),
                color = ZerosColors.fg1,
                overflow = TextOverflow.MiddleEllipsis,
                maxLines = 1,
                style = ZerosType.text.copy(fontSize = 14.5.sp),
            )
            val detail =
                if (file.chat != null) {
                    stringResource(ComposerR.string.composer_tile_chat)
                } else {
                    file.size?.let { fileSize(it) }
                }
            if (detail != null) Text(detail, color = ZerosColors.fg3, style = SizeStyle)
        }
    }
}

private val SizeStyle = ZerosType.small.copy(fontSize = 13.sp, lineHeight = 17.sp)

private const val MOST = 50
