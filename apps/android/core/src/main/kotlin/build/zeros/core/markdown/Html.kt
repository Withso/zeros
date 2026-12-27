package build.zeros.core.markdown

/** The ones that the Mac app knows, and some more that would only be noise. */
private val TAGS =
    (
        "p br hr h1 h2 h3 h4 h5 h6 blockquote ul ol li dl dt dd pre code a img table thead tbody tfoot tr th td " +
            "caption em strong b i s del sub sup kbd mark small abbr cite div span details summary input " +
            "u ins center font section script style iframe video picture svg"
    ).split(' ').toSet()

private val LINES = "p div li tr h1 h2 h3 h4 h5 h6 summary blockquote".split(' ').toSet()

private val UNSEEN =
    Regex(
        "<!--[\\s\\S]*?(?:-->|\\z)|<[!?][^>]*(?:>|\\z)|<(script|style)\\b[\\s\\S]*?(?:</\\1\\s*>|\\z)",
        RegexOption.IGNORE_CASE,
    )

private val TAG = Regex("<(/?)([a-zA-Z][a-zA-Z0-9-]*)(?:[\\s/][^>]*)?(?:>|\\z)")

private val ENTITIES =
    listOf("&nbsp;" to " ", "&lt;" to "<", "&gt;" to ">", "&quot;" to "\"", "&#39;" to "'", "&amp;" to "&")

/**
 * Nothing of HTML is followed but the end of a line. What only looks like a tag stays, for example the end of
 * `List<String>`, or `<your-name>`.
 */
internal fun withoutTags(html: String): String =
    html.replace(UNSEEN, "").replace(TAG) {
        val (end, tag) = it.destructured
        val name = tag.lowercase()
        when {
            name !in TAGS -> it.value
            name == "br" || (end.isNotEmpty() && name in LINES) -> "\n"
            end.isNotEmpty() && (name == "td" || name == "th") -> " "
            else -> ""
        }
    }

/** The words of a block of HTML, which the parser hands over as it was written. */
internal fun wordsInHtml(html: String): String {
    val words = ENTITIES.fold(withoutTags(html)) { text, (sign, meaning) -> text.replace(sign, meaning) }
    return words
        .lines()
        .map { it.trim() }
        .filter { it.isNotEmpty() }
        .joinToString("\n")
}
