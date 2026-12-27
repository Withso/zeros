package build.zeros.composer.field

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import build.zeros.design.ZerosColors

/** A kind of file with its own sign: a few letters in its color, as in the Mac's list of files. */
internal enum class FileKind(
    /** For a large sign and for a small one. */
    val long: String,
    val short: String,
    val color: Color,
    val ground: Color,
    private vararg val endings: String,
) {
    Pdf("PDF", "P", ZerosColors.redText, ZerosColors.redBg, "pdf"),
    Markdown("MD", "M", ZerosColors.fg2, ZerosColors.border2, "md", "mdx"),
    Table("CSV", "X", ZerosColors.greenText, ZerosColors.greenBg, "csv", "tsv"),
    Sheet("XLS", "X", ZerosColors.greenText, ZerosColors.greenBg, "xls", "xlsx", "ods"),
    Document("W", "W", ZerosColors.accentText, ZerosColors.accentBg, "doc", "docx", "odt"),
    Swift("S", "S", ZerosColors.orangeText, OrangeBg, "swift"),
    TypeScript("TS", "T", ZerosColors.accentText, ZerosColors.accentBg, "ts", "tsx"),
    JavaScript("JS", "J", ZerosColors.yellowText, ZerosColors.yellowBg, "js", "jsx", "mjs", "cjs"),
    Kotlin("KT", "K", ZerosColors.violetText, ZerosColors.violetBg, "kt", "kts"),
    Css("CSS", "C", ZerosColors.accentText, ZerosColors.accentBg, "css", "scss"),
    Mp4("MP4", "V", ZerosColors.violetText, ZerosColors.violetBg, "mp4", "webm", "mkv"),
    Mov("MOV", "V", ZerosColors.violetText, ZerosColors.violetBg, "mov"),
    M4a("M4A", "A", ZerosColors.yellowText, ZerosColors.yellowBg, "m4a", "aac"),
    Mp3("MP3", "A", ZerosColors.yellowText, ZerosColors.yellowBg, "mp3", "wav", "ogg"),
    Zip("ZIP", "Z", ZerosColors.fg2, ZerosColors.border2, "zip", "rar", "7z", "gz", "tar"),
    ;

    companion object {
        /** Null for a kind that has a plain icon instead. */
        fun of(name: String): FileKind? {
            val ending = name.substringAfterLast('.', "").lowercase()
            return entries.firstOrNull { ending in it.endings }
        }
    }
}

/** The design system has no name for it yet. */
private val OrangeBg = Color(0xFF38261A)

/** The sign beside a name. Its letters don't grow with the text of the phone, because the sign doesn't either. */
@Composable
internal fun FileSign(
    kind: FileKind,
    size: Dp,
    modifier: Modifier = Modifier,
) {
    val isLarge = size >= 28.dp
    val letters = if (isLarge) kind.long else kind.short
    val corner = if (isLarge) 8.dp else 5.dp
    Box(
        modifier.size(size).background(kind.ground, RoundedCornerShape(corner)).clearAndSetSemantics {},
        Alignment.Center,
    ) {
        val height =
            when {
                !isLarge -> 10.5.dp
                letters.length > 2 -> 9.5.dp
                letters.length > 1 -> 11.dp
                else -> 14.dp
            }
        Text(letters, color = kind.color, maxLines = 1, style = signStyle(height))
    }
}

@Composable
internal fun signStyle(height: Dp): TextStyle =
    with(LocalDensity.current) {
        TextStyle(fontSize = height.toSp(), lineHeight = height.toSp(), fontWeight = FontWeight.SemiBold)
    }
