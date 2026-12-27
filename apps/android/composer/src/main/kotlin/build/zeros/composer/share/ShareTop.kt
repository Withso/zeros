package build.zeros.composer.share

import androidx.annotation.DrawableRes
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.composer.R
import build.zeros.composer.field.TileCard
import build.zeros.composer.field.TileShape
import build.zeros.composer.field.TileSign
import build.zeros.composer.field.words
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.WaitsFor
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType

/** What the person is about to add. */
@Composable
internal fun SharedTop(shared: SharedLook) {
    val files = shared.files
    val text = shared.text?.trim()?.take(MOST_LETTERS)
    Column(Modifier.fillMaxWidth().padding(top = 6.dp, bottom = 10.dp), Arrangement.spacedBy(10.dp)) {
        when {
            files.size > 1 -> SeveralFiles(files)
            files.size == 1 -> OneFile(files.single())
            text != null -> OnlyText(text)
        }
        if (files.isNotEmpty() && text != null) {
            Text(
                text,
                Modifier.padding(horizontal = 16.dp),
                ZerosColors.fg2,
                overflow = TextOverflow.Ellipsis,
                maxLines = 2,
                style = ZerosType.small,
            )
        }
    }
}

@Composable
private fun OneFile(file: SharedLook.File) {
    val content = file.tile.content as TileContent.File
    val words = LocalResources.current.words(file.tile, WaitsFor.Turn, explains = false)
    // The other app doesn't have to say how large it is.
    val size = words.detail.takeIf { words.isRed || content.size > 0 }
    val kind = content.kind.takeUnless { words.isRed }
    Lead({ FilePicture(file) }) {
        Text(
            if (content.kind == null) content.name else content.name.substringBeforeLast('.'),
            color = ZerosColors.fg1,
            overflow = TextOverflow.Ellipsis,
            maxLines = 2,
            style = NAME,
        )
        val detail =
            when {
                size == null -> kind
                kind == null -> size
                else -> stringResource(R.string.composer_share_file, size, kind)
            }
        detail?.let { Text(it, color = if (words.isRed) ZerosColors.redText else ZerosColors.fg3, style = DETAIL) }
    }
}

/** The end of its name, as people say it: "PNG". */
private val TileContent.File.kind: String?
    get() =
        ENDING
            .find(name)
            ?.groupValues
            ?.get(1)
            ?.uppercase()

@Composable
private fun SeveralFiles(files: List<SharedLook.File>) {
    LazyRow(
        contentPadding = PaddingValues(horizontal = 16.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        items(files, { it.tile.id }) { file ->
            if (file.picture == null && !file.isComing) {
                TileCard(file.tile, WaitsFor.Turn, explains = false)
            } else {
                val name = (file.tile.content as TileContent.File).name
                FilePicture(file, Modifier.semantics { contentDescription = name })
            }
        }
    }
}

@Composable
private fun OnlyText(text: String) {
    val isLink = LINK.matches(text)
    Lead({ Sign(if (isLink) R.drawable.ic_composer_globe else R.drawable.ic_composer_text) }) {
        Text(text, color = ZerosColors.fg1, overflow = TextOverflow.Ellipsis, maxLines = 3, style = ZerosType.text)
    }
}

/** A tile, and beside it what it is. */
@Composable
private fun Lead(
    tile: @Composable () -> Unit,
    words: @Composable () -> Unit,
) {
    Row(
        Modifier.padding(horizontal = 16.dp).semantics(mergeDescendants = true) {},
        Arrangement.spacedBy(14.dp),
        Alignment.CenterVertically,
    ) {
        tile()
        Column { words() }
    }
}

/** As in the field it goes to. */
@Composable
private fun FilePicture(
    file: SharedLook.File,
    modifier: Modifier = Modifier,
) {
    val picture = file.picture
    if (picture == null && !file.isComing) {
        PlainTile(modifier) { TileSign(file.tile.content) }
        return
    }
    Box(modifier.size(64.dp).clip(TileShape).background(ZerosColors.bg4)) {
        if (picture != null) Image(picture, null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
    }
}

@Composable
private fun Sign(
    @DrawableRes icon: Int,
) {
    PlainTile {
        Box(Modifier.size(32.dp).background(ZerosColors.border2, RoundedCornerShape(8.dp)), Alignment.Center) {
            Icon(painterResource(icon), null, Modifier.size(17.dp), ZerosColors.fg2)
        }
    }
}

@Composable
private fun PlainTile(
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    Box(
        modifier
            .size(64.dp)
            .background(ZerosColors.bg3, TileShape)
            .border(1.dp, ZerosColors.composerBorder, TileShape),
        Alignment.Center,
    ) { content() }
}

private val NAME = ZerosType.text.copy(lineHeight = 22.sp)
private val DETAIL = ZerosType.note.copy(fontSize = 13.5.sp)
private val LINK = Regex("https?://\\S+")
private val ENDING = Regex("""[^.]\.([A-Za-z0-9]{1,5})$""")

/** More than three lines have. Another app may share a whole book. */
private const val MOST_LETTERS = 400
