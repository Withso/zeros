package build.zeros.composer.intake

import java.io.File
import java.io.RandomAccessFile

/**
 * Takes out where a film was made. An MP4 or a film of an iPhone consists of boxes, each with its length and its kind.
 * What says the place is overwritten with nothing, so everything else stays where it is.
 */
internal fun removePlaceOfFilm(film: File): Unit =
    RandomAccessFile(film, "rw").use { file -> FilmBoxes(file).clean(Box("", 0, file.length(), depth = 0)) }

/** What is in it lies between [start] and [end]. */
private class Box(
    val kind: String,
    val start: Long,
    val end: Long,
    /** How many boxes it lies in. */
    val depth: Int,
)

private class FilmBoxes(
    private val file: RandomAccessFile,
) {
    /** For every place in the list "keys" whether its name says where the film was made. */
    private var placeKeys = emptyList<Boolean>()

    fun clean(box: Box) {
        // Somebody can build one with boxes in boxes without an end.
        if (box.depth > MOST_DEPTH) return
        var next = box.start
        while (next + SHORT_HEAD <= box.end) {
            file.seek(next)
            val short = file.readInt().toLong() and MOST_SHORT
            val kind = ByteArray(KIND).also(file::readFully)
            val start = if (short == 1L) next + LONG_HEAD else next + SHORT_HEAD
            val length =
                when (short) {
                    1L -> if (start <= box.end) file.readLong() else return

                    // Goes to the end of the file. Inside another box it only marks the end.
                    0L -> if (box.kind.isEmpty()) box.end - next else return

                    else -> short
                }
            if (length < start - next || length > box.end - next) return
            val inside = Box(kind.toString(Charsets.ISO_8859_1), start, next + length, box.depth + 1)
            if (box.kind == "ilst") cleanEntry(kind, inside) else clean(inside, next + Int.SIZE_BYTES)
            next += length
        }
    }

    private fun clean(
        box: Box,
        kindAt: Long,
    ) {
        when (box.kind) {
            "moov", "trak", "udta", "ilst" -> clean(box)
            "meta" -> clean(if (isShort(box)) box else Box(box.kind, box.start + VERSION, box.end, box.depth))
            "keys" -> placeKeys = names(box).map { "location" in it }
            PLACE, "loci" -> if (empty(box.start, box.end)) write(kindAt, "free".toByteArray())
        }
    }

    /** An entry is named by a sign of its own or by its number in the list "keys". */
    private fun cleanEntry(
        kind: ByteArray,
        entry: Box,
    ) {
        val isPlace = entry.kind == PLACE || placeKeys.getOrNull(number(kind) - 1) == true
        if (isPlace) empty(entry.start + VALUE_HEAD, entry.end)
    }

    /** An iPhone leaves out the version that everybody else writes first. */
    private fun isShort(box: Box): Boolean {
        if (box.start + SHORT_HEAD > box.end) return false
        file.seek(box.start + Int.SIZE_BYTES)
        return number(ByteArray(KIND).also(file::readFully)) == number("hdlr".toByteArray())
    }

    private fun names(box: Box): List<String> {
        if (box.start + SHORT_HEAD > box.end) return emptyList()
        file.seek(box.start + VERSION)
        val count = file.readInt()
        val names = mutableListOf<String>()
        while (names.size < count && file.filePointer + SHORT_HEAD <= box.end) {
            val length = file.readInt() - SHORT_HEAD
            file.skipBytes(KIND)
            if (length !in 0..minOf(MOST_NAME, box.end - file.filePointer)) break
            names += ByteArray(length.toInt()).also(file::readFully).decodeToString()
        }
        return names
    }

    private fun empty(
        from: Long,
        to: Long,
    ): Boolean {
        if (to - from !in 1..MOST_PLACE) return false
        write(from, ByteArray((to - from).toInt()))
        return true
    }

    private fun write(
        at: Long,
        bytes: ByteArray,
    ) {
        file.seek(at)
        file.write(bytes)
    }

    private fun number(kind: ByteArray): Int = kind.fold(0) { sum, byte -> (sum shl 8) or (byte.toInt() and 0xFF) }

    private companion object {
        const val PLACE = "\u00A9xyz"
        const val KIND = 4
        const val VERSION = 4
        const val SHORT_HEAD = 8L
        const val LONG_HEAD = 16L

        /** Of the box "data" in an entry, with the kind of the value and its country. */
        const val VALUE_HEAD = 16L
        const val MOST_SHORT = 0xFFFFFFFFL
        const val MOST_NAME = 1_000L
        const val MOST_PLACE = 100_000L

        /** No camera needs more than six. */
        const val MOST_DEPTH = 8
    }
}
