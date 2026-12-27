package build.zeros.composer.share

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import build.zeros.composer.R
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.ZerosWorkingMark

@Composable
internal fun GroupHeading(name: String) {
    Text(
        name,
        Modifier
            .fillMaxWidth()
            .heightIn(min = 36.dp)
            .wrapContentHeight()
            .padding(horizontal = 16.dp)
            .semantics { heading() },
        ZerosColors.fg2,
        overflow = TextOverflow.Ellipsis,
        maxLines = lines(),
        style = ZerosType.smallLabel,
    )
}

/** A chat as in the list of its workspace: what its agent does, its name, and what was said last. */
@Composable
internal fun ChatRow(
    chat: ShareChats.Chat,
    onClick: () -> Unit,
) {
    val state =
        when (chat.sign) {
            ShareChats.Sign.Working -> stringResource(R.string.composer_share_working)
            ShareChats.Sign.NeedsYou -> stringResource(R.string.composer_share_needs_you)
            ShareChats.Sign.Quiet -> null
        }
    Row(
        Modifier
            .fillMaxWidth()
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { if (state != null) stateDescription = state }
            .heightIn(min = 56.dp)
            .padding(horizontal = 16.dp, vertical = 6.dp),
        Arrangement.spacedBy(12.dp),
        Alignment.CenterVertically,
    ) {
        Box(Modifier.width(20.dp), Alignment.Center) {
            when (chat.sign) {
                ShareChats.Sign.Working -> ZerosWorkingMark(chat.id)
                ShareChats.Sign.NeedsYou -> Dot(ZerosColors.orangeText, 8.dp)
                ShareChats.Sign.Quiet -> Dot(ZerosColors.bg5, 5.dp)
            }
        }
        Column(Modifier.weight(1f)) {
            Text(
                chat.title,
                color = ZerosColors.fg1,
                overflow = TextOverflow.Ellipsis,
                maxLines = lines(),
                style = ZerosType.body,
            )
            chat.line?.let {
                Text(
                    it,
                    color = ZerosColors.fg3,
                    overflow = TextOverflow.Ellipsis,
                    maxLines = lines(),
                    style = ZerosType.small,
                )
            }
        }
        chat.time?.let { time ->
            Text(
                time,
                Modifier.semantics { contentDescription = chat.spokenTime ?: time },
                ZerosColors.fg3,
                maxLines = 1,
                style = ZerosType.small.copy(fontFeatureSettings = "tnum"),
            )
        }
    }
}

@Composable
private fun Dot(
    color: Color,
    size: Dp,
) {
    Box(Modifier.size(size).background(color, CircleShape))
}

@Composable
internal fun NewWorkspaceRow(onClick: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .clickable(role = Role.Button, onClick = onClick)
            .heightIn(min = 48.dp)
            .padding(horizontal = 16.dp),
        Arrangement.spacedBy(12.dp),
        Alignment.CenterVertically,
    ) {
        Icon(painterResource(R.drawable.ic_composer_plus), null, Modifier.size(20.dp), ZerosColors.fg1)
        Text(stringResource(R.string.composer_share_new_workspace), color = ZerosColors.fg1, style = ZerosType.body)
    }
}

/** Quiet rows in the size of the real ones. */
@Composable
internal fun LoadingRows() {
    val label = stringResource(R.string.composer_share_loading)
    Column(Modifier.semantics { contentDescription = label }) {
        for ((heading, rows) in SHAPES) {
            Box(
                Modifier.heightIn(min = 36.dp).padding(horizontal = 16.dp),
                Alignment.CenterStart,
            ) { Shape(heading, 11.dp) }
            for ((title, line) in rows) {
                Row(
                    Modifier.heightIn(min = 56.dp).padding(horizontal = 16.dp),
                    Arrangement.spacedBy(12.dp),
                    Alignment.CenterVertically,
                ) {
                    Box(Modifier.width(20.dp), Alignment.Center) { Shape(8.dp, 8.dp) }
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Shape(title, 13.dp)
                        Shape(line, 10.dp)
                    }
                }
            }
        }
    }
}

@Composable
private fun Shape(
    width: Dp,
    height: Dp,
) {
    Spacer(Modifier.size(width, height).background(ZerosColors.border1, CircleShape))
}

/** The width of each heading, and of the two lines of its rows. */
private val SHAPES =
    listOf(
        128.dp to listOf(96.dp to 148.dp, 168.dp to 92.dp, 142.dp to 186.dp),
        164.dp to listOf(84.dp to 154.dp),
    )

/** With large letters one line has room for a word or two. */
@Composable
private fun lines(): Int = if (LocalDensity.current.fontScale >= 1.5f) 3 else 1
