import Foundation

/// A plan as its card shows it: a title and the steps in short, out of the Markdown the agent wrote. Pure, and read line by
/// line instead of with Apple's parser, which keeps no list together once a step has its own details.
nonisolated struct SessionPlan: Equatable, Sendable {
    /// Steps on the card; the page has all of them.
    static let shown = 6
    /// A step's words on the card, about three lines.
    static let limit = 120

    let markdown: String
    let title: String
    /// Every step of the first list, in plain words.
    let steps: [String]

    init(markdown: String) {
        self.markdown = markdown
        var reader = Reader()
        for line in markdown.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline) { reader.read(line) }
        let name = Self.short(Self.plain(reader.heading ?? reader.first ?? ""))
        title = name.isEmpty ? String(localized: "Plan") : name
        steps = reader.steps.map { Self.short(Self.plain($0)) }.filter { !$0.isEmpty }
    }

    /// Goes through the lines once and keeps the first heading and the first list. What stands under a step, such as its
    /// own list or a block of code, is a detail for the page.
    private struct Reader {
        var heading: String?
        var first: String?
        var steps: [String] = []
        private var fenced = false
        private var ended = false
        /// The step's own words may go on in the next line.
        private var open = false
        private var list: (depth: Int, numbered: Bool)?

        mutating func read(_ line: Substring) {
            let text = line.trimmingCharacters(in: .whitespaces)
            if text.hasPrefix("```") || text.hasPrefix("~~~") {
                fenced.toggle()
                open = false
                return
            }
            if fenced { return }
            if let match = text.wholeMatch(of: #/#{1,6}\s+(.+?)(?:\s+#+)?/#) {
                heading = heading ?? String(match.1)
                ended = !steps.isEmpty
                return
            }
            if first == nil, !text.isEmpty { first = text.replacing(#/^(?:[-*+]|\d{1,9}[.)])\s+/#, with: "") }
            guard !ended else { return }
            let depth = line.prefix(while: \.isWhitespace).reduce(0) { $0 + ($1 == "\t" ? 4 : 1) }
            if let match = text.wholeMatch(of: #/([-*+]|\d{1,9}[.)])\s+(.+)/#) {
                let numbered = match.1.first?.isNumber == true
                let list = list ?? (depth, numbered)
                self.list = list
                // Points written at the margin under a numbered step belong to that step.
                open = depth <= list.depth + 1 && numbered == list.numbered
                if open { steps.append(String(match.2)) }
            } else if text.isEmpty {
                open = false
            } else if open {
                steps[steps.count - 1] += " " + text
            } else if !steps.isEmpty, depth == 0 {
                ended = true
            }
        }
    }

    /// The words without Markdown's marks. What stands in backticks is taken as it is: `snake_case` keeps its lines.
    static func plain(_ markdown: String) -> String {
        var codes: [String] = []
        var text = markdown.replacing(#/(`+)(.+?)\1/#) { match in
            codes.append(String(match.2).trimmingCharacters(in: .whitespaces))
            return "\u{E000}\(codes.count - 1)\u{E001}"
        }
        text = text.replacing(#/^\[[ xX]\]\s+/#, with: "")
            .replacing(#/!?\[([^\]]*)\]\([^)]*\)/#) { String($0.1) }
            .replacing(#/<(https?:[^>\s]+)>/#) { String($0.1) }
            .replacing(#/(\*\*|__)(\S|\S.*?\S)\1/#) { String($0.2) }
            .replacing(#/~~(.+?)~~/#) { String($0.1) }
            .replacing(#/\*(\S|\S.*?\S)\*/#) { String($0.1) }
            .replacing(#/(^|[\s(])_(\S|\S.*?\S)_(?=$|[\s.,:;!?)])/#) { "\($0.1)\($0.2)" }
            .replacing(#/\\([^\w\s])/#) { String($0.1) }
        return text.replacing(#/\x{E000}(\d+)\x{E001}/#) { match in
            Int(match.1).flatMap { codes.indices.contains($0) ? codes[$0] : nil } ?? ""
        }
        .trimmingCharacters(in: .whitespaces)
    }

    private static func short(_ text: String) -> String {
        guard text.count > limit else { return text }
        let cut = text.prefix(limit)
        let whole = cut.lastIndex(of: " ").map { cut[..<$0] } ?? cut
        return whole.trimmingCharacters(in: CharacterSet(charactersIn: " ,;:.")) + "…"
    }
}
