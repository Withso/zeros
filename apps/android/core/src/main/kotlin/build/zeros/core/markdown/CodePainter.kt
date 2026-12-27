package build.zeros.core.markdown

/** Goes through [code] from its first letter to its last and gives each one its color. */
internal class CodePainter(
    val code: String,
) {
    /** All letters before this one have their color. */
    var at: Int = 0
        private set

    private val parts = mutableListOf<CodePart>()
    private var start = 0
    private var kind = CodePart.Kind.Plain

    val isAtEnd: Boolean get() = at >= code.length
    val now: Char get() = code[at]
    val before: Char? get() = code.getOrNull(at - 1)
    val isAfterSpace: Boolean get() = before?.isWhitespace() != false

    fun startsWith(sign: String): Boolean = code.startsWith(sign, at)

    fun paint(
        end: Int,
        kind: CodePart.Kind,
    ) {
        if (kind != this.kind) finishPart()
        this.kind = kind
        at = minOf(end, code.length)
    }

    fun finish(): List<CodePart> {
        if (!isAtEnd) paint(code.length, CodePart.Kind.Plain)
        finishPart()
        return parts
    }

    private fun finishPart() {
        if (at > start) parts += CodePart(code.substring(start, at), kind)
        start = at
    }

    fun lineEnd(): Int = code.indexOf('\n', at).let { if (it < 0) code.length else it }

    /** The end of letters, digits and [signs]. */
    fun wordEnd(signs: String = "_$"): Int {
        var end = at
        while (end < code.length && (code[end].isLetterOrDigit() || code[end] in signs)) end++
        return end
    }

    /** The end of the code if [sign] doesn't come any more. */
    fun endAfter(
        sign: String,
        from: Int,
    ): Int = code.indexOf(sign, from).let { if (it < 0) code.length else it + sign.length }

    fun endOfQuote(
        quote: String,
        canHoldLines: Boolean,
    ): Int {
        var end = at + quote.length
        while (end < code.length) {
            when {
                code[end] == '\\' -> end += 2
                code.startsWith(quote, end) -> return end + quote.length
                code[end] == '\n' && !canHoldLines -> return end
                else -> end++
            }
        }
        return code.length
    }
}
