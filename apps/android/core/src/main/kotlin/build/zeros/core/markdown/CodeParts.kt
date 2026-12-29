package build.zeros.core.markdown

/** A piece of code in one color. */
public data class CodePart(
    val text: String,
    val kind: Kind,
) {
    public enum class Kind {
        Plain,

        /** `if`, `class`, and values with a name such as `true` and `nil`. */
        Word,

        /** What stands between quotes. */
        Text,
        Remark,

        /** The command at the start of a line in a shell. */
        Name,

        /** `&&`, `|` and the like in a shell. */
        Sign,

        /** `--sizes` in a shell. */
        Option,
    }
}

private const val LONGEST_CODE = 100_000

/** The [code] in its colors. Together the parts are exactly the code. An unknown [language] has only one color. */
public fun codeParts(
    code: String,
    language: String?,
): List<CodePart> {
    val known = language?.let { LANGUAGES[it.lowercase()] }?.takeIf { code.length <= LONGEST_CODE }
    val painter = CodePainter(code)
    known?.paint(painter)
    return painter.finish()
}

/** The language of a file by the ending of its name. Null if [codeParts] doesn't know it. */
public fun languageOf(path: String): String? {
    val ending = path.substringAfterLast('/').substringAfterLast('.', "").lowercase()
    return LANGUAGES[ending]?.name
}

private class Language(
    val name: String,
    /** What else people call it, and the endings of its files. */
    val otherNames: String,
    val paint: CodePainter.() -> Unit,
)

private val LANGUAGES: Map<String, Language> =
    listOf(
        Language("swift", "") { paintCode(SWIFT) },
        Language("kotlin", "kt kts") { paintCode(KOTLIN) },
        Language("java", "") { paintCode(JAVA) },
        Language("javascript", "js jsx mjs cjs") { paintCode(SCRIPT) },
        Language("typescript", "ts mts cts") { paintCode(SCRIPT) },
        Language("tsx", "") { paintCode(SCRIPT) },
        Language("json", "json5 jsonc jsonl") { paintCode(JSON) },
        Language("python", "py pyi python3") { paintCode(PYTHON) },
        Language("go", "golang") { paintCode(GO) },
        Language("rust", "rs") { paintCode(RUST) },
        Language("css", "scss less") { paintCode(CSS) },
        Language("yaml", "yml") { paintCode(YAML) },
        Language("toml", "") { paintCode(YAML) },
        Language("sql", "postgresql postgres sqlite mysql") { paintCode(SQL) },
        Language("bash", "sh shell zsh console shellsession shell-session") { paintShell() },
        Language("html", "htm vue svelte") { paintTags() },
        Language("xml", "svg plist") { paintTags() },
        Language("diff", "patch") { paintChanges() },
    ).flatMap { language ->
        (language.otherNames.split(' ').filter { it.isNotEmpty() } + language.name).map { it to language }
    }.toMap()

private class Syntax(
    words: String,
    /** What a remark begins with that ends with its line. */
    val remark: String?,
    val hasLongRemarks: Boolean = false,
    val quotes: String = "\"'",
    /** Quotes that can hold several lines. */
    val longQuotes: List<String> = emptyList(),
    val hasCapitals: Boolean = true,
) {
    val words = words.split(' ').toSet()
}

private val SWIFT =
    Syntax(
        "actor any as associatedtype async await break case catch class continue default defer deinit do else enum " +
            "extension fallthrough false fileprivate final for func guard if import in indirect init inout internal " +
            "is isolated lazy let mutating nil nonisolated open operator override precedencegroup private protocol " +
            "public repeat required rethrows return self Self some static struct subscript super switch throw " +
            "throws true try typealias unowned var weak where while",
        remark = "//",
        hasLongRemarks = true,
        quotes = "\"",
        longQuotes = listOf("\"\"\""),
    )

private val KOTLIN =
    Syntax(
        "abstract annotation as break by catch class companion const constructor continue crossinline data do else " +
            "enum expect actual false final finally for fun if import in infix init inline inner interface internal " +
            "is lateinit null object open operator out override package private protected public reified return " +
            "sealed super suspend tailrec this throw true try typealias val var vararg when where while",
        remark = "//",
        hasLongRemarks = true,
        longQuotes = listOf("\"\"\""),
    )

private val JAVA =
    Syntax(
        "abstract assert boolean break byte case catch char class const continue default do double else enum extends " +
            "false final finally float for if implements import instanceof int interface long native new null " +
            "package permits private protected public record return sealed short static super switch synchronized " +
            "this throw throws transient true try var void volatile while yield",
        remark = "//",
        hasLongRemarks = true,
        longQuotes = listOf("\"\"\""),
    )

private val SCRIPT =
    Syntax(
        "abstract any as async await boolean break case catch class const continue debugger declare default delete " +
            "do else enum export extends false finally for from function if implements import in infer instanceof " +
            "interface is keyof let namespace never new null number of private protected public readonly return " +
            "satisfies static string super switch this throw true try type typeof undefined unknown var void " +
            "while with yield",
        remark = "//",
        hasLongRemarks = true,
        longQuotes = listOf("`"),
    )

private val JSON = Syntax("true false null", remark = "//", hasLongRemarks = true)

private val PYTHON =
    Syntax(
        "and as assert async await break case class continue def del elif else except False finally for from global " +
            "if import in is lambda match None nonlocal not or pass raise return self True try while with yield",
        remark = "#",
        longQuotes = listOf("\"\"\"", "'''"),
    )

private val GO =
    Syntax(
        "any bool break byte case chan const continue default defer else error fallthrough false float64 for func go " +
            "goto if import int int64 interface iota map nil package range return rune select string struct switch " +
            "true type var",
        remark = "//",
        hasLongRemarks = true,
        longQuotes = listOf("`"),
    )

/** A single quote is left out, because it also begins a lifetime. */
private val RUST =
    Syntax(
        "as async await bool break const continue crate dyn else enum extern f64 false fn for i32 i64 if impl in let " +
            "loop match mod move mut pub ref return self Self static str struct super trait true type u32 u64 u8 " +
            "unsafe use usize where while",
        remark = "//",
        hasLongRemarks = true,
        quotes = "",
        longQuotes = listOf("\""),
    )

private val CSS =
    Syntax(
        "@charset @container @font-face @import @include @keyframes @layer @media @mixin @supports @use important",
        remark = null,
        hasLongRemarks = true,
    )

private val YAML = Syntax("true false null", remark = "#", longQuotes = listOf("\"\"\"", "'''"))

private val SQL =
    Syntax(
        "add all alter and as asc begin between by case check commit constraint create cross database default delete " +
            "desc distinct drop else end exists explain false foreign from full group having if in index inner " +
            "insert into is join key left like limit not null offset on or order outer primary references returning " +
            "right rollback select set table then transaction true union unique update using values view when where " +
            "with",
        remark = "--",
        hasLongRemarks = true,
        quotes = "\"'`",
        hasCapitals = false,
    )

private fun CodePainter.paintCode(syntax: Syntax) {
    while (!isAtEnd) {
        val longQuote = syntax.longQuotes.firstOrNull { startsWith(it) }
        when {
            syntax.remark != null && startsWith(syntax.remark) && (syntax.remark != "#" || isAfterSpace) -> {
                paint(lineEnd(), CodePart.Kind.Remark)
            }

            syntax.hasLongRemarks && startsWith("/*") -> {
                paint(endAfter("*/", at + 2), CodePart.Kind.Remark)
            }

            longQuote != null -> {
                paint(endOfQuote(longQuote, canHoldLines = true), CodePart.Kind.Text)
            }

            now in syntax.quotes -> {
                paint(endOfQuote(now.toString(), canHoldLines = false), CodePart.Kind.Text)
            }

            now.isLetter() || now in "_$@" -> {
                paintWord(syntax)
            }

            now.isDigit() -> {
                paint(wordEnd(), CodePart.Kind.Plain)
            }

            else -> {
                paint(at + 1, CodePart.Kind.Plain)
            }
        }
    }
}

private val BEFORE_COLON = setOf("default", "else", "try", "finally")

private fun CodePainter.paintWord(syntax: Syntax) {
    val end = wordEnd(if (now == '@') "_$@-" else "_$")
    val word = code.substring(at, end)
    val next = code.getOrNull(end)
    val isKnown = (if (syntax.hasCapitals) word else word.lowercase()) in syntax.words
    // `a.default` and `type: "a"` only use such a word as a name.
    val isName = (before == '.' && code.getOrNull(at - 2) != '.') || (next == ':' && word !in BEFORE_COLON)
    paint(end, if (isKnown && !isName) CodePart.Kind.Word else CodePart.Kind.Plain)
    // "don't" begins no text, but in Python `f'a'` does.
    if (next == '\'' && word.any { it !in "bfruBFRU" }) paint(end + 1, CodePart.Kind.Plain)
}

private fun CodePainter.paintTags() {
    var isInTag = false
    while (!isAtEnd) {
        val next = code.getOrNull(at + 1)
        when {
            startsWith("<!--") -> {
                paint(endAfter("-->", at + 4), CodePart.Kind.Remark)
            }

            now == '<' && next != null && (next.isLetter() || next in "/!?") -> {
                isInTag = true
                paint(if (next.isLetter()) at + 1 else at + 2, CodePart.Kind.Plain)
                paint(wordEnd("-:_"), CodePart.Kind.Word)
            }

            now == '>' -> {
                isInTag = false
                paint(at + 1, CodePart.Kind.Plain)
            }

            isInTag && now in "\"'" -> {
                paint(endOfQuote(now.toString(), canHoldLines = true), CodePart.Kind.Text)
            }

            else -> {
                paint(at + 1, CodePart.Kind.Plain)
            }
        }
    }
}

/** What came is green, what went is grey. */
private fun CodePainter.paintChanges() {
    while (!isAtEnd) {
        val kind =
            when {
                startsWith("+++") || startsWith("---") -> CodePart.Kind.Plain
                now == '+' -> CodePart.Kind.Text
                now == '-' -> CodePart.Kind.Remark
                startsWith("@@") -> CodePart.Kind.Word
                else -> CodePart.Kind.Plain
            }
        paint(lineEnd() + 1, kind)
    }
}
