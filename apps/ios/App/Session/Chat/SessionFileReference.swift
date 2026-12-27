import Foundation

/// A file the agent names in its text, with the line if it says one. The rule is the Mac's (`markdown-file-path.ts`), so
/// that the same words are a file on both.
nonisolated struct SessionFileReference: Equatable, Sendable {
    let path: String
    let line: Int?

    /// `raw`: what stands in code marks, or where a link leads. A link says that it is a file, so it may name one without
    /// an ending; code must look like a file, or `ready` and `mcp_auth` would become one.
    init?(_ raw: String, isLink: Bool) {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text.utf16.count <= 4_096 else { return nil }
        if text.lowercased().hasPrefix("file:") {
            guard text.lowercased().hasPrefix("file:///") else { return nil }
            text = String(text.dropFirst(7))
        }
        guard let decoded = text.removingPercentEncoding else { return nil }
        text = decoded
        let unsafe: Set<Unicode.Scalar> = ["<", ">", "\"", "\\", "?", "#", "\u{7F}"]
        guard !text.hasPrefix("//"), !text.unicodeScalars.contains(where: { $0.value < 0x20 || unsafe.contains($0) }) else { return nil }
        // "Row.swift:58:3" is line 58, column 3.
        var numbers: [Int] = []
        while numbers.count < 2, let colon = text.lastIndex(of: ":"), let number = Self.number(text[text.index(after: colon)...]) {
            numbers.insert(number, at: 0)
            text = String(text[..<colon])
        }
        if text.hasPrefix("./") { text = String(text.dropFirst(2)) }
        guard !text.contains(":"), !text.split(separator: "/").contains("..") else { return nil }
        let inHome = text.hasPrefix("~/") ? String(text.dropFirst(2)) : text
        guard Self.looksLikeFile(inHome) || isLink && Self.canBeFile(inHome) else { return nil }
        path = text
        line = numbers.first.flatMap { $0 > 0 ? $0 : nil }
    }

    private static func number(_ text: Substring) -> Int? {
        guard !text.isEmpty, text.utf8.allSatisfy({ (0x30...0x39).contains($0) }) else { return nil }
        // A number too long to be a line still belongs to the suffix.
        return text.utf8.count > 9 ? 0 : Int(text)
    }

    private static func isLetterOrNumber(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.properties.generalCategory {
        case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter, .decimalNumber, .letterNumber,
             .otherNumber: true
        default: false
        }
    }

    private static func looksLikeFile(_ path: String) -> Bool {
        let allowed: Set<Unicode.Scalar> = ["_", ".", "(", ")", "-"]
        let path = path.hasPrefix("/") ? path.dropFirst() : path[...]
        let parts = path.split(omittingEmptySubsequences: false) { $0 == "/" || $0 == " " }
        guard let name = parts.last, let dot = name.lastIndex(of: "."), dot > name.startIndex,
              endings.contains(name[name.index(after: dot)...].lowercased()) else { return false }
        return parts.allSatisfy { part in
            !part.isEmpty && part.unicodeScalars.allSatisfy { isLetterOrNumber($0) || allowed.contains($0) }
        }
    }

    private static func canBeFile(_ path: String) -> Bool {
        let allowed: Set<Unicode.Scalar> = ["_", " ", ".", "(", ")", "/", "@", "+", "%", "&", ",", ";", "=", "!", "-"]
        return !path.isEmpty && path.unicodeScalars.allSatisfy { isLetterOrNumber($0) || allowed.contains($0) }
    }

    private static let endings: Set<String> = Set("""
        ts tsx js jsx mjs cjs json json5 jsonc md mdx markdown css sass scss less htm html xml svg vue svelte astro py rb rs go \
        java kt kts swift c cc cpp cxx h hh hpp m mm cs php sh bash zsh fish ps1 sql graphql gql yml yaml toml ini cfg conf env \
        lock txt log proto prisma tsv csv png jpg jpeg gif webp bmp ico avif heic heif pdf zip mp3 mp4 wav webm ogg
        """.split(separator: " ").map(String.init))

    // MARK: As a link inside a text

    private static let scheme = "zeros-file"

    /// A text can only hold addresses, so a file stands in it as one of the app's own.
    var url: URL? {
        var parts = URLComponents()
        parts.scheme = Self.scheme
        parts.path = "open"
        parts.queryItems = [URLQueryItem(name: "path", value: path)] + (line.map { [URLQueryItem(name: "line", value: String($0))] } ?? [])
        return parts.url
    }

    init?(url: URL) {
        guard url.scheme == Self.scheme, let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              let path = items.first(where: { $0.name == "path" })?.value else { return nil }
        self.path = path
        line = items.first { $0.name == "line" }?.value.flatMap(Int.init)
    }
}
