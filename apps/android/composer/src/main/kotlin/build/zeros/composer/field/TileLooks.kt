package build.zeros.composer.field

import android.graphics.BitmapFactory
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.LocalViewConfiguration
import androidx.compose.ui.platform.ViewConfiguration
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.composer.R
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.core.composer.WaitsFor
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import build.zeros.design.R as DesignR

/** One thing a person brings. It says itself how far it is and what is wrong with it. */
@Composable
internal fun TileCard(
    tile: Tile,
    waitsFor: WaitsFor,
    explains: Boolean,
    modifier: Modifier = Modifier,
    local: Boolean = false,
    /** None once it is sent. */
    onRemove: (() -> Unit)? = null,
) {
    val resources = LocalResources.current
    val words = remember(tile, waitsFor, explains, resources) { resources.words(tile, waitsFor, explains) }
    val picture = tile.picture
    val isWaiting = !local && tile.state == TileState.Waiting && tile.content.isFile
    val label =
        when {
            words.isRed || tile.percent != null || !isWaiting -> "${words.title}, ${words.detail}"
            explains && waitsFor != WaitsFor.Turn -> "${words.title}, ${words.detail}"
            else -> stringResource(R.string.composer_tile_waits, words.title)
        }
    val isPicture = picture != null && !(isWaiting && explains && waitsFor != WaitsFor.Turn)
    Box(modifier.semantics(mergeDescendants = true) { contentDescription = label }) {
        if (isPicture) {
            PictureTile(tile, picture, isWaiting)
        } else {
            WordsTile(tile, words, picture)
        }
        if (onRemove != null) RemoveButton(words.title, onRemove, isOnPicture = isPicture)
    }
}

internal val TileContent.isFile: Boolean
    get() = this is TileContent.File || this is TileContent.PastedText

@Composable
private fun PictureTile(
    tile: Tile,
    picture: String,
    isWaiting: Boolean,
) {
    val file = tile.content as TileContent.File
    val hasFailed = tile.state == TileState.Failed
    Box(
        Modifier
            .size(if (file.isFilm) 96.dp else 64.dp, 64.dp)
            .clip(TileShape)
            .background(ZerosColors.bg4)
            .then(if (hasFailed) Modifier.border(1.dp, ZerosColors.redText, TileShape) else Modifier),
    ) {
        SavedPicture(picture, Modifier.fillMaxSize())
        file.seconds?.let { FilmLength(it, Modifier.align(Alignment.BottomStart).padding(5.dp)) }
        val percent = tile.percent
        when {
            percent != null -> {
                Veil {
                    Text(
                        stringResource(R.string.composer_tile_percent, percent),
                        color = ZerosColors.fg1,
                        style =
                            ZerosType.text.copy(
                                fontWeight = ZerosType.label.fontWeight,
                                fontFeatureSettings = "tnum",
                            ),
                    )
                }
            }

            isWaiting -> {
                Veil {
                    Icon(
                        painterResource(R.drawable.ic_composer_waits),
                        null,
                        Modifier.size(17.dp),
                        ZerosColors.fg1,
                    )
                }
            }

            hasFailed -> {
                Veil {
                    Icon(painterResource(R.drawable.ic_composer_again), null, Modifier.size(18.dp), ZerosColors.redText)
                }
            }
        }
    }
}

@Composable
private fun BoxScope.Veil(content: @Composable () -> Unit) {
    Box(Modifier.matchParentSize().background(ZerosColors.primaryButtonFg.copy(alpha = .62f)), Alignment.Center) {
        content()
    }
}

/** The small picture that was made when the tile was. It is a file of this app, so it is read here. */
@Composable
internal fun SavedPicture(
    place: String,
    modifier: Modifier = Modifier,
    scale: ContentScale = ContentScale.Crop,
) {
    val picture by produceState<ImageBitmap?>(null, place) {
        value = withContext(Dispatchers.IO) { BitmapFactory.decodeFile(place)?.asImageBitmap() }
    }
    picture?.let { Image(it, null, modifier, contentScale = scale) }
}

@Composable
internal fun FilmLength(
    seconds: Int,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier
            .height(16.dp)
            .background(ZerosColors.primaryButtonFg.copy(alpha = .78f), RoundedCornerShape(5.dp))
            .padding(horizontal = 5.dp),
        Arrangement.spacedBy(3.dp),
        Alignment.CenterVertically,
    ) {
        Icon(painterResource(R.drawable.ic_composer_play), null, Modifier.size(8.dp), ZerosColors.fg1)
        Text(
            "%d:%02d".format(seconds / 60, seconds % 60),
            color = ZerosColors.fg1,
            style = ZerosType.note.copy(fontSize = 12.sp, lineHeight = 16.sp, fontFeatureSettings = "tnum"),
        )
    }
}

@Composable
private fun WordsTile(
    tile: Tile,
    words: TileWords,
    picture: String?,
) {
    val percent = tile.percent
    val edge = if (words.isRed) ZerosColors.redText else ZerosColors.composerBorder
    val isSaid = tile.content is TileContent.Quote || tile.content is TileContent.Comment
    val mostWidth =
        when {
            isSaid && LocalDensity.current.fontScale > 1f -> 360.dp
            isSaid -> 250.dp
            else -> 200.dp
        }
    Row(
        Modifier
            .heightIn(min = 64.dp)
            .widthIn(max = if (picture != null) 240.dp else mostWidth)
            .clip(TileShape)
            .background(ZerosColors.bg3)
            .drawBehind {
                if (percent != null) {
                    val height = 3.dp.toPx()
                    drawRect(
                        ZerosColors.fg1,
                        Offset(0f, size.height - height - 1.dp.toPx()),
                        Size(size.width * percent / 100, height),
                    )
                }
            }.border(1.dp, edge, TileShape)
            .padding(start = 10.dp, end = if (picture != null) 44.dp else 33.dp, top = 6.dp, bottom = 6.dp),
        Arrangement.spacedBy(10.dp),
        Alignment.CenterVertically,
    ) {
        if (picture != null) {
            SavedPicture(picture, Modifier.size(40.dp, 44.dp).clip(RoundedCornerShape(8.dp)))
        } else {
            TileSign(tile.content, hasFailed = tile.state == TileState.Failed)
        }
        Column(Modifier.weight(1f, fill = false)) {
            TileLine(words.title, ZerosColors.fg1, NAME)
            TileLine(words.detail, if (words.isRed) ZerosColors.redText else ZerosColors.fg3, DETAIL)
        }
    }
}

@Composable
private fun TileLine(
    text: String,
    color: Color,
    style: TextStyle,
) {
    Text(text, color = color, overflow = TextOverflow.Ellipsis, maxLines = 1, style = style)
}

/** The letters of its kind, or an icon. */
@Composable
public fun TileSign(
    content: TileContent,
    modifier: Modifier = Modifier,
    hasFailed: Boolean = false,
    size: Dp = 32.dp,
) {
    val kind = (content as? TileContent.File)?.let { FileKind.of(it.name) }
    if (kind != null && !hasFailed) {
        FileSign(kind, size, modifier)
        return
    }
    Box(modifier.size(size).background(ZerosColors.border2, RoundedCornerShape(8.dp)), Alignment.Center) {
        Icon(
            painterResource(if (hasFailed) R.drawable.ic_composer_again else content.icon()),
            null,
            Modifier.size(17.dp),
            if (hasFailed) ZerosColors.redText else ZerosColors.fg2,
        )
    }
}

/**
 * The × is small, and the corner around it takes the tap, too. Compose would make that corner even wider, up to the
 * middle of the picture, and a person who opens it would take it away.
 */
@Composable
private fun BoxScope.RemoveButton(
    name: String,
    onRemove: () -> Unit,
    isOnPicture: Boolean,
) {
    val label = stringResource(R.string.composer_tile_remove, name)
    val touches = LocalViewConfiguration.current
    val asDrawn = remember(touches) { AsDrawn(touches) }
    // Inside the edge that other tiles have.
    Box(Modifier.matchParentSize().padding(if (isOnPicture) 0.dp else 1.dp), Alignment.TopEnd) {
        CompositionLocalProvider(LocalViewConfiguration provides asDrawn) {
            Box(
                Modifier
                    .size(32.dp)
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        role = Role.Button,
                        onClick = onRemove,
                    ).semantics { contentDescription = label }
                    .padding(4.dp),
                Alignment.TopEnd,
            ) {
                Box(
                    Modifier
                        .size(20.dp)
                        .background(
                            if (isOnPicture) ZerosColors.primaryButtonFg.copy(alpha = .78f) else ZerosColors.bg4,
                            CircleShape,
                        ),
                    Alignment.Center,
                ) { Icon(painterResource(DesignR.drawable.ic_clear), null, Modifier.size(12.dp), ZerosColors.fg1) }
            }
        }
    }
}

private class AsDrawn(
    touches: ViewConfiguration,
) : ViewConfiguration by touches {
    override val minimumTouchTargetSize: DpSize = DpSize.Zero
}

internal val TileShape = RoundedCornerShape(12.dp)
private val NAME = ZerosType.text.copy(fontSize = 14.5.sp)
private val DETAIL = ZerosType.note.copy(fontFeatureSettings = "tnum")
