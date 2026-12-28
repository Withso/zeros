package build.zeros.composer.field

import android.content.res.Resources
import androidx.annotation.DrawableRes
import build.zeros.composer.R
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.core.composer.WaitsFor
import java.text.NumberFormat
import kotlin.math.roundToInt

/** What stands on a tile. */
internal class TileWords(
    val title: String,
    val detail: String,
    /** Something is wrong, or didn't work. */
    val isRed: Boolean = false,
)

/** A photo or a film shows itself. */
internal val Tile.picture: String?
    get() = (content as? TileContent.File)?.preview?.takeUnless { state.isFaulty }

internal val TileContent.isFilm: Boolean
    get() = this is TileContent.File && mimeType.startsWith("video/")

/** From 0 to 100 while it is on its way. */
internal val Tile.percent: Int?
    get() {
        val sent = (state as? TileState.Uploading)?.takeUnless { it.checking }?.sent ?: return null
        return if (size > 0) (sent * 100 / size).toInt().coerceIn(0, 100) else 0
    }

private val Tile.size: Long
    get() =
        when (val content = content) {
            is TileContent.File -> {
                content.size
            }

            is TileContent.PastedText -> {
                content.text
                    .toByteArray()
                    .size
                    .toLong()
            }

            else -> {
                0
            }
        }

/** [explains]: the first tile that waits for more than its turn says what it waits for. */
internal fun Resources.words(
    tile: Tile,
    waitsFor: WaitsFor,
    explains: Boolean,
): TileWords {
    val (title, detail) = words(tile.content)
    val fault =
        when (tile.state) {
            TileState.Failed -> {
                R.string.composer_tile_failed
            }

            TileState.TooLarge -> {
                R.string.composer_tile_too_large
            }

            TileState.NotAllowed -> {
                R.string.composer_tile_not_allowed
            }

            TileState.NotFound -> {
                if (tile.retryImport) R.string.composer_tile_failed else R.string.composer_tile_not_found
            }

            else -> {
                null
            }
        }
    val percent = tile.percent
    return when {
        fault != null -> {
            TileWords(title, getString(fault), isRed = true)
        }

        percent != null -> {
            TileWords(title, progress(tile, percent))
        }

        explains && waitsFor == WaitsFor.Connection -> {
            TileWords(title, getString(R.string.composer_tile_waits_connection))
        }

        explains && waitsFor == WaitsFor.Workspace -> {
            TileWords(title, getString(R.string.composer_tile_waits_workspace))
        }

        else -> {
            TileWords(title, detail)
        }
    }
}

/** Of a big file, one percent is too much to see it move. */
private fun Resources.progress(
    tile: Tile,
    percent: Int,
): String {
    val sent = (tile.state as TileState.Uploading).sent
    if (tile.size < BIG) return getString(R.string.composer_tile_percent, percent)
    return getString(R.string.composer_tile_megabytes, sent / MEGABYTE, tile.size / MEGABYTE)
}

internal fun Resources.words(content: TileContent): Pair<String, String> =
    when (content) {
        is TileContent.File -> {
            content.name to size(content.size)
        }

        is TileContent.PastedText -> {
            val count = content.text.codePointCount(0, content.text.length)
            getString(R.string.composer_tile_pasted) to
                getQuantityString(R.plurals.composer_tile_characters, count, NumberFormat.getInstance().format(count))
        }

        is TileContent.Chat -> {
            content.title to getString(R.string.composer_tile_chat)
        }

        is TileContent.Quote -> {
            val label = if (content.chatId == null) R.string.composer_tile_quote else R.string.composer_tile_other_quote
            getString(R.string.composer_tile_quoted, content.text.oneLine) to getString(label)
        }

        is TileContent.Comment -> {
            val file = content.path?.substringAfterLast('/')
            val place =
                when {
                    file == null -> getString(R.string.composer_tile_comment)
                    content.line == null -> file
                    else -> getString(R.string.composer_tile_line, file, content.line)
                }
            getString(R.string.composer_tile_said, content.author, content.text.oneLine) to place
        }
    }

private val String.oneLine: String
    get() = trim().replace(spaces, " ").take(MOST_LETTERS)

/** As people count: a thousand bytes are one KB. */
internal fun Resources.size(bytes: Long): String {
    val tenths = (bytes / (MEGABYTE / 10.0)).roundToInt()
    return when {
        bytes < 1_000 -> {
            getString(R.string.composer_size_bytes, bytes)
        }

        bytes < MEGABYTE - KILOBYTE / 2 -> {
            getString(
                R.string.composer_size_kilobytes,
                (bytes + KILOBYTE / 2) / KILOBYTE,
            )
        }

        tenths < 100 && tenths % 10 != 0 -> {
            getString(R.string.composer_size_megabytes, number(tenths / 10.0))
        }

        else -> {
            getString(R.string.composer_size_megabytes, number(((bytes + MEGABYTE / 2) / MEGABYTE).toDouble()))
        }
    }
}

private fun number(value: Double) = NumberFormat.getInstance().apply { maximumFractionDigits = 1 }.format(value)

/** For a file without a picture and without a [FileKind]. */
@DrawableRes
internal fun TileContent.icon(): Int =
    when (this) {
        is TileContent.File -> {
            when (mimeType.substringBefore('/')) {
                "image" -> R.drawable.ic_composer_photos
                "video" -> R.drawable.ic_composer_film
                "audio" -> R.drawable.ic_composer_sound
                "text" -> R.drawable.ic_composer_text
                else -> R.drawable.ic_composer_file
            }
        }

        is TileContent.PastedText -> {
            R.drawable.ic_composer_pasted
        }

        is TileContent.Chat -> {
            R.drawable.ic_composer_chat
        }

        is TileContent.Quote -> {
            R.drawable.ic_composer_quote
        }

        is TileContent.Comment -> {
            R.drawable.ic_composer_comment
        }
    }

private val spaces = Regex("""\s+""")
private const val MOST_LETTERS = 120
private const val KILOBYTE = 1_000L
private const val MEGABYTE = 1_000_000L

/** From here on a tile counts in MB. */
private const val BIG = 100 * MEGABYTE
