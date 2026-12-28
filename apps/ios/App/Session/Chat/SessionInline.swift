import Foundation

/// What stands inside a line of Markdown.
nonisolated enum SessionInline {
    enum Part: Equatable {
        case words(String)
        case picture(name: String, SessionPicture.Source)
    }

    /// Bold, italic, struck out, code and links by Apple's parser, then files and addresses by the chat's own rules.
    static func read(_ text: String) -> AttributedString {
        guard !text.isEmpty else { return AttributedString() }
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace,
                                                              failurePolicy: .returnPartiallyParsedIfPossible)
        guard let parsed = try? AttributedString(markdown: text, options: options), !parsed.characters.isEmpty else {
            return finished(AttributedString(text))
        }
        return finished(parsed)
    }

    /// Files become chips, web addresses links, and HTML goes.
    static func finished(_ parsed: AttributedString) -> AttributedString {
        var text = AttributedString()
        for run in parsed.runs {
            var part = AttributedString(parsed[run.range])
            part.presentationIntent = nil
            part.imageURL = nil
            let words = String(part.characters)
            let intent: InlinePresentationIntent = run.inlinePresentationIntent ?? []
            if intent.contains(.inlineHTML) {
                part = AttributedString(withoutTag(words))
            } else if let link = run.link {
                part.link = address(link)
            } else if intent.contains(.code) {
                part.link = SessionFileReference(words, isLink: false)?.url
            } else if words.contains("http") {
                link(&part, words)
            }
            text.append(part)
        }
        return text
    }

    /// Where a link may lead: to a file of the workspace or to the web. Anything else, such as `tel:` or an anchor on the
    /// same page, is only words.
    private static func address(_ url: URL) -> URL? {
        if let file = SessionFileReference(url.absoluteString, isLink: true) { return file.url }
        return ["http", "https"].contains(url.scheme?.lowercased() ?? "") && url.host() != nil ? url : nil
    }

    /// A tag's place in the text: a new line, nothing, or the tag itself where it is more likely code, such as `Array<Row>`.
    private static func withoutTag(_ tag: String) -> String {
        let name = tag.drop { "</".contains($0) }.prefix { $0.isLetter || $0.isNumber }.lowercased()
        if name == "br" { return "\n" }
        let known: Set<String> = ["a", "abbr", "b", "center", "cite", "code", "del", "details", "div", "em", "h1", "h2", "h3", "h4", "i",
                                  "kbd", "li", "mark", "ol", "p", "s", "small", "span", "strong", "sub", "summary", "sup", "u", "ul"]
        return known.contains(name) || tag.hasPrefix("<!--") ? "" : tag
    }

    /// Links the web addresses that stand in a text without any marks.
    private static func link(_ part: inout AttributedString, _ words: String) {
        var from = words.startIndex
        while let found = words.range(of: "https?://", options: .regularExpression, range: from..<words.endIndex) {
            var end = words[found.upperBound...].firstIndex { $0.isWhitespace || "<>\"`|”“".contains($0) } ?? words.endIndex
            // The sentence's own signs, and a bracket that was open before the address.
            while end > found.upperBound {
                let last = words.index(before: end)
                let opens = words[found.lowerBound..<end].contains("(")
                guard ".,:;!?'’*_".contains(words[last]) || words[last] == ")" && !opens else { break }
                end = last
            }
            if end > found.upperBound, let url = URL(string: String(words[found.lowerBound..<end])), url.host() != nil {
                let start = part.characters.index(part.startIndex, offsetBy: words.distance(from: words.startIndex, to: found.lowerBound))
                let stop = part.characters.index(start, offsetBy: words.distance(from: found.lowerBound, to: end))
                part[start..<stop].link = url
            }
            from = max(end, found.upperBound)
        }
    }

    // MARK: Pictures

    /// Takes the pictures out of a paragraph: each stands on its own between the words before and after it.
    static func pictures(in text: String) -> [Part] {
        guard text.contains("![") else { return [.words(text)] }
        var parts: [Part] = []
        var words = ""
        var rest = text[...]
        func flush() {
            let trimmed = words.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { parts.append(.words(trimmed)) }
            words = ""
        }
        while let next = rest.first {
            if next == "`" {
                // Code keeps its marks.
                let ticks = rest.prefix { $0 == "`" }
                let inside = rest.dropFirst(ticks.count)
                let end = inside.range(of: ticks)?.upperBound ?? inside.startIndex
                words += rest[..<end]
                rest = rest[end...]
            } else if next == "!" || next == "[", let picture = picture(rest) {
                if let source = source(picture.address) {
                    flush()
                    parts.append(.picture(name: picture.name, source))
                } else {
                    words += picture.name
                }
                rest = rest[picture.end...]
            } else {
                words.append(next)
                rest = rest.dropFirst()
            }
        }
        flush()
        return parts
    }

    /// `![name](address)` at the start of the text, or one that is itself a link.
    private static func picture(_ text: Substring) -> (name: String, address: String, end: String.Index)? {
        let isLink = text.hasPrefix("[![")
        let start = isLink ? text.dropFirst() : text
        guard start.hasPrefix("!["), let middle = start.range(of: "]("), let close = closing(start[middle.upperBound...]) else { return nil }
        let name = start[start.index(start.startIndex, offsetBy: 2)..<middle.lowerBound]
        guard !name.contains("\n") else { return nil }
        // A title may stand after the address: (path "title").
        var address = start[middle.upperBound..<close].trimmingCharacters(in: .whitespaces)
        if let title = address.range(of: " \"") { address = String(address[..<title.lowerBound]) }
        if address.hasPrefix("<"), address.hasSuffix(">") { address = String(address.dropFirst().dropLast()) }
        let end = start.index(after: close)
        guard isLink else { return (String(name), address, end) }
        guard start[end...].hasPrefix("]("), let outer = closing(start[end...].dropFirst(2)) else { return nil }
        return (String(name), address, start.index(after: outer))
    }

    /// The bracket that closes an address, which may have brackets of its own.
    private static func closing(_ text: Substring) -> String.Index? {
        var open = 0
        for index in text.indices {
            switch text[index] {
            case "\n": return nil
            case "(": open += 1
            case ")":
                if open == 0 { return index }
                open -= 1
            default: break
            }
        }
        return nil
    }

    private static func source(_ address: String) -> SessionPicture.Source? {
        if address.lowercased().hasPrefix("data:image/") { return .data(address) }
        if let url = URL(string: address), ["http", "https"].contains(url.scheme?.lowercased() ?? ""), url.host() != nil { return .web(url) }
        let endings = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "heic", "heif", "svg"]
        guard let file = SessionFileReference(address, isLink: true),
              let ending = file.path.split(separator: ".").last?.lowercased(), endings.contains(ending) else { return nil }
        return .path(file.path)
    }
}

/// Addresses that stand apart from the text, as in `[1]: https://…`, and the places that name them.
nonisolated struct SessionLinkNames {
    private var addresses: [String: String] = [:]

    /// Takes the lines with addresses out of the text.
    init(_ lines: inout [SessionMarkdownLine]) {
        guard lines.contains(where: { $0.text.first == "[" && $0.text.contains("]:") }) else { return }
        var fence: (mark: Character, count: Int)?
        lines = lines.filter { line in
            if let open = fence {
                if line.closes(open.mark, open.count) { fence = nil }
                return true
            }
            if let begin = line.fence { fence = (begin.mark, begin.count); return true }
            guard line.indent < 4, line.text.first == "[", !line.text.hasPrefix("[^"), let end = line.text.range(of: "]:") else { return true }
            let name = line.text[line.text.index(after: line.text.startIndex)..<end.lowerBound].lowercased()
            guard !name.isEmpty, let address = line.text[end.upperBound...].split(separator: " ").first else { return true }
            addresses[name] = addresses[name] ?? String(address)
            return false
        }
    }

    /// The text with `[words][name]` and `[name]` written out as links.
    func filled(_ text: String, remaining: inout Int) -> String {
        guard remaining >= 0 else { return text }
        guard !addresses.isEmpty, text.contains("[") else { return text }
        var filled = ""
        var rest = text[...]
        while let open = rest.firstIndex(of: "["), let close = rest[open...].firstIndex(of: "]") {
            let words = rest[rest.index(after: open)..<close]
            var after = rest[rest.index(after: close)...]
            var name = String(words)
            if after.first == "[", let end = after.firstIndex(of: "]") {
                let named = after[after.index(after: after.startIndex)..<end]
                if !named.isEmpty { name = String(named) }
                after = after[after.index(after: end)...]
            }
            filled += rest[..<open]
            if after.first != "(", let address = addresses[name.lowercased()] {
                remaining -= address.utf8.count + 2
                guard remaining >= 0 else { return text }
                filled += "[\(words)](\(address))"
            } else {
                filled += rest[open..<after.startIndex]
            }
            rest = after
        }
        return filled + rest
    }
}
