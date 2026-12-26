import Foundation

/// How the code of a language is read.
nonisolated enum SessionCodeLanguage {
    case words(Words), shell, markup, styles, yaml, diff, markdown

    /// A language made of words, strings and comments.
    struct Words {
        var keywords: Set<String>
        /// Words that only mean something before another word: `type Row = …` but not `type: "row"`.
        var soft: Set<String> = []
        /// Keywords with a new type's name after them.
        var declares: Set<String> = []
        var comments = ["//"]
        var hasBlockComments = true
        var quotes = "\""
        /// Three quotes begin a string over several lines.
        var hasTripleQuotes = false
        /// `for:` is a label or a key, not a keyword.
        var hasLabels = false
        /// SQL's words are the same in capitals.
        var ignoresCase = false
        /// `.stream` alone names a case, and `#Preview` is a macro.
        var isSwift = false
        /// `'a` is a lifetime.
        var isRust = false
        /// Text before a colon is a key.
        var hasKeys = false
    }

    init?(named name: String?) {
        // A fence can say more than the language: "swift title=…", "ts{3}".
        let name = name?.lowercased().prefix { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "+" }
        switch name.map(String.init) {
        case "swift": self = .words(.swift)
        case "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts", "typescript", "javascript": self = .words(.script)
        case "json", "jsonc", "json5": self = .words(.json)
        case "py", "python", "python3": self = .words(.python)
        case "go", "golang": self = .words(.go)
        case "rs", "rust": self = .words(.rust)
        case "kt", "kts", "kotlin": self = .words(.kotlin)
        case "java": self = .words(.java)
        case "sql": self = .words(.sql)
        case "sh", "bash", "zsh", "shell", "fish", "console", "terminal": self = .shell
        case "html", "htm", "xml", "svg", "plist": self = .markup
        case "css", "scss", "less": self = .styles
        case "yml", "yaml": self = .yaml
        case "diff", "patch": self = .diff
        case "md", "markdown", "mdx": self = .markdown
        default: return nil
        }
    }
}

private nonisolated func words(_ text: String) -> Set<String> { Set(text.split(separator: " ").map(String.init)) }

nonisolated extension SessionCodeLanguage.Words {
    static let swift = Self(
        keywords: words("""
            actor any as associatedtype async await break case catch class continue default defer deinit do else enum \
            extension fallthrough false fileprivate final for func guard if import in indirect init inout internal is lazy let \
            mutating nil nonisolated open operator override package private protocol public repeat required rethrows return \
            self Self some static struct subscript super switch throw throws true try typealias unowned var weak where while
            """),
        declares: words("actor associatedtype class enum extension protocol struct typealias"),
        hasTripleQuotes: true, hasLabels: true, isSwift: true)

    static let script = Self(
        keywords: words("""
            await break case catch class const continue debugger default delete do else enum export extends false finally for \
            function if implements import in instanceof interface let new null private protected public return static super \
            switch this throw true try typeof undefined var void while with yield
            """),
        soft: words("abstract as async declare from get infer is keyof namespace of readonly satisfies set type"),
        declares: words("class enum interface namespace type"),
        quotes: "\"'`", hasLabels: true)

    static let json = Self(keywords: words("true false null"), hasKeys: true)

    static let python = Self(
        keywords: words("""
            and as assert async await break class continue def del elif else except False finally for from global if import in \
            is lambda None nonlocal not or pass raise return self True try while with yield
            """),
        soft: words("match case"),
        declares: words("class"), comments: ["#"], hasBlockComments: false, quotes: "\"'", hasTripleQuotes: true)

    static let go = Self(
        keywords: words("""
            break case chan const continue default defer else fallthrough false for func go goto if import interface map nil \
            package range return select struct switch true type var
            """),
        declares: words("type"), quotes: "\"'`")

    static let rust = Self(
        keywords: words("""
            as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut \
            pub ref return self Self static struct super trait true type unsafe use where while
            """),
        declares: words("enum impl struct trait type"), isRust: true)

    static let kotlin = Self(
        keywords: words("""
            abstract as break by class companion const continue data do else enum false final finally for fun if import in \
            inline interface internal is lateinit null object open operator override package private protected public return \
            sealed super suspend this throw true try typealias val var vararg when while
            """),
        declares: words("class interface object typealias"), quotes: "\"'", hasTripleQuotes: true)

    static let java = Self(
        keywords: words("""
            abstract boolean break byte case catch char class continue default do double else enum extends false final finally \
            float for if implements import instanceof int interface long native new null package private protected public \
            record return short static super switch synchronized this throw throws transient true try var void volatile while
            """),
        declares: words("class enum interface record"), quotes: "\"'", hasTripleQuotes: true)

    static let sql = Self(
        keywords: words("""
            add all alter and as asc begin between by cascade case check column commit constraint create cross default delete \
            desc distinct drop else end exists false foreign from full group having if in index inner insert into is join key \
            left like limit not null offset on or order outer primary references returning right rollback select set table \
            then true union unique update using values view when where with
            """),
        comments: ["--"], quotes: "'", ignoresCase: true)
}
