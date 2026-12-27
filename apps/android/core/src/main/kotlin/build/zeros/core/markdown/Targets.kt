package build.zeros.core.markdown

import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException

private const val LONGEST_ADDRESS = 16 * 1024
private const val LONGEST_PATH = 4096

/** What the link opens. Null for an address that the app doesn't open: its words then stand there without a link. */
internal fun targetOf(address: String): Target? = webTarget(address.trim()) ?: fileInLink(address.trim())

/** Where a picture is: on the web, in the address itself, or in a file of the workspace. */
internal fun pictureAddress(address: String): String? {
    if (address.startsWith("data:image/", ignoreCase = true)) return address
    return when (val target = targetOf(address)) {
        is Target.Web -> target.address.takeUnless { it.startsWith(MAIL, ignoreCase = true) }
        is Target.File -> target.path.takeIf(::isPicture)
        null -> null
    }
}

/** The name of a file says that it holds a picture. Android itself can't draw an SVG. */
public fun isPicture(path: String): Boolean = endingOf(path) in PICTURES

private const val MAIL = "mailto:"

private fun webTarget(address: String): Target.Web? {
    if (address.length > LONGEST_ADDRESS || address.any { it.isISOControl() }) return null
    val isWhole =
        if (address.startsWith(MAIL, ignoreCase = true)) {
            '@' in address
        } else {
            val isWeb = listOf("https://", "http://").any { address.startsWith(it, ignoreCase = true) }
            // A name before an "@" can make another host look like a known one.
            isWeb && address.substringAfter("://").takeWhile { it !in "/\\?#" }.let { it.isNotEmpty() && '@' !in it }
        }
    return if (isWhole) Target.Web(address.replace(" ", "%20")) else null
}

private val LINE = Regex(":(\\d{1,9})(?:[-:]\\d{1,9})?$")
private val LINE_IN_FRAGMENT = Regex("L(\\d{1,9})\\b.*")

/** `App/Row.swift`, `/work/App/Row.swift:12`, `file:///work/App/Row.swift#L12`. The file needs no ending. */
private fun fileInLink(address: String): Target.File? {
    if (address.length > LONGEST_PATH) return null
    val isFileAddress = address.startsWith("file:", ignoreCase = true)
    if (isFileAddress && !address.startsWith("file:///", ignoreCase = true)) return null
    val path = decoded((if (isFileAddress) address.substring("file://".length) else address).substringBefore('#'))
    val file =
        path?.let(::file)?.takeIf { it.path.any(Char::isLetterOrDigit) && it.path.all(::isInPath) } ?: return null
    val line =
        LINE_IN_FRAGMENT
            .matchEntire(address.substringAfter('#', ""))
            ?.groupValues
            ?.get(1)
            ?.toInt()
    return if (line == null || line == 0) file else file.copy(line = line)
}

private fun isInPath(sign: Char): Boolean = sign.isLetterOrDigit() || sign in "_ .()/@+%&,;=!-"

/**
 * Code between backticks that is the name of a file, with a known ending. A command such as `cat App/Row.swift` ends
 * with one too, so a name with a space counts only in a link.
 */
internal fun fileInCode(code: String): Target.File? {
    if (code.length > LONGEST_PATH) return null
    val file = file(code.trim()) ?: return null
    val names = file.path.removePrefix("/").split('/')
    val isNamed = names.all { name -> name.isNotEmpty() && name.all { it.isLetterOrDigit() || it in "_.()-" } }
    val ending = endingOf(file.path)
    return file.takeIf { isNamed && ending in ENDINGS && names.last().length > ending.length + 1 }
}

private fun file(address: String): Target.File? {
    if (address.startsWith("//")) return null
    val line = LINE.find(address)
    val path = address.substring(0, line?.range?.first ?: address.length).removePrefix("./")
    if (':' in path || path.split('/').any { it == ".." }) return null
    // "tel:123" and "localhost:3000" name no line of a file.
    if (line != null && path.all { it.isLowerCase() }) return null
    return Target.File(
        path,
        line
            ?.groupValues
            ?.get(1)
            ?.toInt()
            ?.takeIf { it > 0 },
    )
}

private fun endingOf(path: String): String = path.substringAfterLast('/').substringAfterLast('.', "").lowercase()

/** With the signs that `%20` and the like stand for. Null if they are no text. */
private fun decoded(address: String): String? {
    if ('%' !in address) return address
    val bytes = ByteArrayOutputStream()
    var at = 0
    while (at < address.length) {
        val end = address.indexOf('%', at).let { if (it < 0) address.length else it }
        bytes.write(address.substring(at, end).toByteArray())
        if (end == address.length) break
        val high = address.getOrNull(end + 1)?.digitToIntOrNull(radix = 16) ?: return null
        val low = address.getOrNull(end + 2)?.digitToIntOrNull(radix = 16) ?: return null
        bytes.write(high * 16 + low)
        at = end + 3
    }
    return try {
        Charsets.UTF_8
            .newDecoder()
            .decode(ByteBuffer.wrap(bytes.toByteArray()))
            .toString()
    } catch (_: CharacterCodingException) {
        null
    }
}

private val PICTURES = "png jpg jpeg gif webp bmp ico avif".split(' ').toSet()

/** The same as in the Mac app. */
private val ENDINGS =
    PICTURES +
        (
            "ts tsx js jsx mjs cjs json json5 jsonc md mdx markdown css scss sass less htm html xml vue svelte astro " +
                "py rb rs go java kt kts swift c cc cpp cxx h hh hpp m mm cs php sh bash zsh fish ps1 sql graphql " +
                "gql yml yaml toml ini cfg conf env lock txt log proto prisma tsv csv heic heif pdf zip mp3 mp4 wav " +
                "webm ogg svg"
        ).split(' ')
