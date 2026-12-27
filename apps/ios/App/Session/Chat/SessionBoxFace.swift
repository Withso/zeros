import Foundation
import ZerosCore

/// A box of an opened step, ready to be drawn. Made away from the screen, since an output can be long and its colours
/// take time.
nonisolated struct SessionBoxFace: Identifiable, Equatable, Sendable {
    struct Line: Equatable, Sendable {
        let change: ToolDiff.Line.Change
        let number: Int?
        let text: AttributedString
    }

    enum Content: Equatable, Sendable {
        /// Mono text: a command, an output, an error or an input. `endsLast`: its end always shows, and lines may be
        /// missing at its start.
        case text(AttributedString, endsLast: Bool)
        case change([Line])
        case words([SessionBlock])
        case pictures([SessionPicture])
    }

    /// What a long box does with its other lines.
    enum Reach: Equatable, Sendable { case all, part, unfolded }

    let id: Int
    let title: String?
    let isError: Bool
    let content: Content
    let reach: Reach
    /// The lines that aren't there even when the box shows all it has: "120 earlier lines not shown".
    let missing: String?
    let copyText: String

    /// How long a box is before it offers to show all, in lines of an iPhone's width. Taller, it would push the next
    /// steps out of the sheet; and a box that scrolls by itself would catch the finger that wants to move the sheet.
    static let textLines = 16
    static let changeLines = 24
    /// A few more lines than that just show: hiding them would only cost a tap.
    static let spare = 4
    static let columns = 37

    /// `unfolded`: the boxes you asked to see whole, by their ids.
    @concurrent static func make(_ step: SessionStep, unfolded: Set<Int>) async -> [SessionBoxFace] {
        SessionStepBoxes.make(step).map { SessionBoxFace($0, of: step, unfolded: unfolded.contains($0.id)) }
    }

    init(_ box: SessionStepBox, of step: SessionStep, unfolded: Bool) {
        let language = box.title.flatMap(Self.language(file:)) ?? Self.language(of: step)
        // What a command printed last says how it went, and is the newest line while it runs.
        let endsLast = step.kind == .command
        var reach = Reach.all, missing: String?, isError = false
        func cut(_ text: String, atStart: Bool) -> String {
            guard let part = SessionBoxPart.of(text, lines: Self.textLines, spare: Self.spare, columns: Self.columns,
                                               atStart: atStart) else { return text }
            reach = unfolded ? .unfolded : .part
            return unfolded ? text : part
        }
        switch box.content {
        case .command(let text):
            content = .text(SessionCodeColors.color(cut(text, atStart: true), language: "bash"), endsLast: false)
        case .input(let text):
            content = .text(AttributedString(cut(text, atStart: true)), endsLast: false)
        case let .output(text, leftOut), let .error(text, leftOut):
            if case .error = box.content { isError = true }
            let end = text.lastIndex { !$0.isNewline }.map { text.index(after: $0) } ?? text.startIndex
            let shown = cut(String(text[..<end]), atStart: !endsLast)
            let isFile = step.kind == .read && !isError
            content = .text(isFile ? SessionCodeColors.color(shown, language: language) : SessionOutputColors.color(shown),
                            endsLast: endsLast)
            if leftOut > 0, reach != .part {
                missing = endsLast ? sessionCounted("^[\(leftOut) earlier line](inflect: true) not shown")
                    : sessionCounted("^[\(leftOut) more line](inflect: true) not shown")
            }
        case let .change(lines, more):
            let long = lines.count > Self.changeLines + Self.spare
            if long { reach = unfolded ? .unfolded : .part }
            content = .change((long && !unfolded ? Array(lines.prefix(Self.changeLines)) : lines).map { line in
                let coloured = line.change == .added || line.change == .removed
                return Line(change: line.change, number: line.number,
                            text: coloured ? SessionCodeColors.color(line.text, language: language) : AttributedString(line.text))
            })
            if more > 0, reach != .part { missing = sessionCounted("^[\(more) more line](inflect: true) not shown") }
        case .words(let blocks): content = .words(blocks)
        case .pictures(let pictures): content = .pictures(pictures)
        }
        id = box.id
        title = box.title
        self.isError = isError
        self.reach = reach
        self.missing = missing
        copyText = box.copyText
    }

    /// The kind of file a step is about, by the end of its name, for the colours of its code.
    static func language(of step: SessionStep) -> String? {
        let fields = step.row.fields, input = fields["rawInput"]?.objectValue ?? [:]
        let named = ["file_path", "path", "filePath", "target_file"].lazy.compactMap { input[$0]?.text }.first
        let path = named ?? (fields["content"]?.arrayValue ?? []).lazy.compactMap { $0.objectValue?["path"]?.text }.first
            ?? (input["changes"]?.arrayValue ?? []).lazy.compactMap { $0.objectValue?["path"]?.text }.first
        return path.flatMap(language(file:))
    }

    private static func language(file path: String) -> String? {
        guard let name = path.split(separator: "/").last, let dot = name.lastIndex(of: "."), dot != name.startIndex else { return nil }
        return name[dot...].dropFirst().lowercased()
    }
}

/// The part of a long text that a box shows at first.
nonisolated enum SessionBoxPart {
    /// Its first lines, or its last, counting a line that wraps as often as it does. Nil when the text isn't longer than
    /// `lines` and a few to `spare`.
    static func of(_ text: String, lines: Int, spare: Int, columns: Int, atStart: Bool) -> String? {
        let rows = text.split(separator: "\n", omittingEmptySubsequences: false)
        func height(_ row: Substring) -> Int { max(1, (row.count + columns - 1) / columns) }
        var whole = 0
        for row in rows {
            whole += height(row)
            if whole > lines + spare { break }
        }
        guard whole > lines + spare else { return nil }
        var left = lines, kept: [Substring] = []
        for row in atStart ? rows : rows.reversed() where left > 0 {
            let tall = height(row)
            // One endless line, such as a packed file: only as much of it as there is room for.
            kept.append(tall <= left ? row : atStart ? row.prefix(left * columns) : row.suffix(left * columns))
            left -= tall
        }
        return (atStart ? kept : kept.reversed()).joined(separator: "\n")
    }
}
