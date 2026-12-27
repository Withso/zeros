package build.zeros.composer.intake

import java.io.File

/**
 * What a photo or a film is by its first bytes, because other apps often name it wrong or not at all. Null for
 * everything else, and for one that [given] tells well enough already.
 */
internal fun pictureKind(
    file: File,
    given: String,
): String? {
    val head = ByteArray(HEAD)
    // One read of a file on the phone gives all that is there, up to the length of the head.
    val real = kind(head.copyOf(file.inputStream().use { it.read(head) }.coerceAtLeast(0)))
    return when {
        real == null || given.startsWith("audio/") -> null

        // It says what it is by itself, unless an agent can't open it.
        given.isPhoto && real.isPhoto && !isUnreadable(real) -> null

        given.isFilm && real.isFilm -> null

        else -> real
    }
}

private fun kind(head: ByteArray): String? {
    fun has(
        at: Int,
        word: String,
    ) = head.size >= at + word.length && word.indices.all { head[at + it] == word[it].code.toByte() }
    return when {
        has(0, "\u00FF\u00D8\u00FF") -> "image/jpeg"

        has(0, "\u0089PNG\r\n") -> "image/png"

        has(0, "GIF87a") || has(0, "GIF89a") -> "image/gif"

        has(0, "RIFF") && has(8, "WEBP") -> "image/webp"

        has(0, "II*\u0000") || has(0, "MM\u0000*") -> "image/tiff"

        // A box begins with its length, and none that fits is as long as four letters would say.
        head.isEmpty() || head[0] !in 0..<' '.code -> null

        has(4, "ftyp") && head.size >= BRANDS -> kind(brands(head))

        has(4, "moov") || has(4, "mdat") || has(4, "wide") -> QUICKTIME

        else -> null
    }
}

/** An MP4, a film of an iPhone and a photo of one begin with the same box, which lists whose rules they follow. */
private fun brands(head: ByteArray): List<String> {
    val end = head.take(Int.SIZE_BYTES).fold(0L) { sum, byte -> (sum shl Byte.SIZE_BITS) or (byte.toLong() and 0xFF) }
    val words = head.copyOfRange(BRAND, minOf(end, head.size.toLong()).toInt().coerceAtLeast(BRANDS))
    // The second one is a number.
    return words
        .toList()
        .chunked(Int.SIZE_BYTES) { String(it.toByteArray(), Charsets.ISO_8859_1) }
        .filterIndexed { index, _ -> index != 1 }
}

private fun kind(brands: List<String>): String? =
    when {
        brands.any { it == "avif" || it == "avis" } -> "image/avif"
        brands.first() in PHOTOS -> "image/heic"
        brands.first() == "qt  " -> QUICKTIME
        brands.first().startsWith("3g") -> "video/3gpp"
        brands.first() in FILMS || brands.first().startsWith("M4V") -> "video/mp4"
        else -> null
    }

private const val QUICKTIME = "video/quicktime"
private const val HEAD = 64
private const val BRAND = 8
private const val BRANDS = 12
private val PHOTOS = setOf("heic", "heix", "heim", "heis", "hevc", "hevx", "hevm", "hevs", "mif1", "msf1")
private val FILMS = setOf("isom", "iso2", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "dash", "MSNV")
