package build.zeros.composer.intake

/** A name without anything that could lead to another folder or turn the letters around it. Empty if none is left. */
internal fun cleanName(name: String): String {
    val visible =
        name
            .substringAfterLast('/')
            .substringAfterLast('\\')
            .map { if (it.isWhitespace()) ' ' else it }
            .filterNot { it.isISOControl() || it.category == CharCategory.FORMAT }
            .joinToString("")
            .trim()
            .let { if (it.all('.'::equals)) "" else it }
    val ending =
        visible
            .substringAfterLast('.', "")
            .takeIf { it.length in 1..MAX_ENDING }
            ?.let { ".$it" }
            .orEmpty()
    return visible.removeSuffix(ending).cut(MAX_NAME - ending.length, MAX_BYTES - ending.bytes).trimEnd() + ending
}

/** Android's own photo window gives a number instead of the name, to keep the real one private. */
internal fun saysNothing(name: String): Boolean = name.substringBeforeLast('.').all { it.isDigit() }

/** Two characters that make one sign stay together. */
private fun String.cut(
    length: Int,
    bytes: Int,
): String {
    var start = take(length)
    while (start.bytes > bytes || start.lastOrNull()?.isHighSurrogate() == true) start = start.dropLast(1)
    return start
}

private val String.bytes: Int get() = encodeToByteArray().size

private const val MAX_NAME = 120

/** Android's files can have names of 255 bytes, and a letter of many languages takes three of them. */
private const val MAX_BYTES = 200
private const val MAX_ENDING = 12
private const val MAX_FILM_NAME = 60

/** The same names as on the Mac. */
internal fun pictureName(
    film: String,
    index: Int,
): String {
    val base = film.substringBeforeLast('.').replace(Regex("[^A-Za-z0-9_-]+"), "-").trim('-')
    return "${base.take(MAX_FILM_NAME).trimEnd('-').ifEmpty { "video" }}-frame-${index + 1}.jpg"
}
