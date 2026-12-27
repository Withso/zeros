package build.zeros.session.chat

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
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
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import build.zeros.core.markdown.Block
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R

/** A picture in an answer. As on the Mac, one with 200 pixels is never wider than 200 dp. */
@Composable
internal fun PictureBox(
    picture: Block.Picture,
    pictures: Pictures,
    onOpen: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val side = with(LocalDensity.current) { HIGHEST.roundToPx() }
    var tries by remember(picture.address) { mutableIntStateOf(0) }
    val drawn by rememberDrawn(picture.address, side, pictures, tries)
    // Known from the last time, so nothing moves when the person comes back to this place of the chat.
    var width by rememberSaveable(picture.address) { mutableIntStateOf(0) }
    var height by rememberSaveable(picture.address) { mutableIntStateOf(0) }
    val image = (drawn as? Drawn.Ready)?.image
    if (image != null && (width != image.width || height != image.height)) {
        width = image.width
        height = image.height
    }
    if (drawn == Drawn.Missing) {
        MissingPicture(picture, modifier) { tries++ }
        return
    }
    val name = picture.name()
    val place =
        if (width > 0 && height > 0) {
            Modifier.sizeIn(maxWidth = width.dp, maxHeight = HIGHEST).aspectRatio(width.toFloat() / height)
        } else {
            Modifier.fillMaxWidth().aspectRatio(UNKNOWN)
        }
    Box(
        modifier
            .then(place)
            .clip(BoxShape)
            .background(ZerosColors.bg3)
            .border(1.dp, ZerosColors.border2, BoxShape)
            .clickable(
                enabled = image != null,
                onClickLabel = stringResource(R.string.chat_text_open_picture),
                role = Role.Image,
                onClick = onOpen,
            ).semantics { contentDescription = name },
    ) {
        if (image != null) Image(image, null, Modifier.fillMaxSize(), contentScale = ContentScale.Fit)
    }
}

/** The place where a picture can't be shown says what it would have been. A tap looks for it once more. */
@Composable
private fun MissingPicture(
    picture: Block.Picture,
    modifier: Modifier,
    onTry: () -> Unit,
) {
    val missing = stringResource(R.string.chat_text_no_picture)
    Row(
        modifier
            .clip(BoxShape)
            .background(ZerosColors.bg3)
            .border(1.dp, ZerosColors.border2, BoxShape)
            .clickable(role = Role.Button, onClick = onTry)
            .semantics { if (picture.description.isNotBlank()) stateDescription = missing }
            .padding(horizontal = 12.dp, vertical = 10.dp),
        Arrangement.spacedBy(8.dp),
        Alignment.CenterVertically,
    ) {
        Icon(painterResource(R.drawable.ic_chat_picture), null, Modifier.size(16.dp), ZerosColors.fg3)
        Text(
            picture.description.ifBlank { missing }.withShortWords(),
            color = ZerosColors.fg3,
            style = ZerosType.small,
        )
    }
}

@Composable
internal fun Block.Picture.name(): String = description.ifBlank { stringResource(R.string.chat_picture) }

/** A picture that is higher than this would push the words around it off the screen. */
private val HIGHEST = 480.dp

/** The shape of the place while nothing is known of the picture. */
private const val UNKNOWN = 1.9f
