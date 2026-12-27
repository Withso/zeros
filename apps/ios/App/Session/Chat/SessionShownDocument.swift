import Foundation
import ZerosCore

/// What an agent shows with the tool for charts, in the blocks an answer has. A part that is broken or unknown is left out.
nonisolated struct SessionShownDocument {
    typealias Fields = [String: CloudJSONValue]

    private let document: Fields
    private let data: SessionShownData
    private let parts: [Fields]

    init(_ document: Fields) {
        self.document = document
        data = SessionShownData(document)
        parts = (document["blocks"]?.arrayValue ?? []).prefix(20).compactMap(\.objectValue)
    }

    /// The levels of a document's own title and of its parts'.
    private static let title = 3, part = 4

    /// Empty if there is nothing in it to show.
    var blocks: [SessionBlock] {
        let title = document["title"]?.shownLabel, subtitle = document["subtitle"]?.shownLabel
        // A chart alone has the document's title in its card, where the tool only wrote the names of its columns.
        let alone = parts.count == 1 && subtitle == nil && isNamedByTool(parts[0], title)
        let shown = alone ? chart(parts[0], title, level: Self.title) : all
        guard !shown.isEmpty else { return [] }
        var blocks: [SessionBlock] = []
        if let title, !alone { blocks.append(Self.heading(Self.title, title)) }
        if let subtitle { blocks.append(.text(AttributedString(subtitle))) }
        if let insight = document["insight"]?.shownLabel { blocks += SessionBlock.parse(insight) }
        // What the numbers were worked out with.
        blocks += Self.list(data.sliders.map { Self.item($0.name, SessionNumber.words($0.value)) })
        blocks += shown
        if let source = document["source"]?.shownLabel { blocks.append(.text(Self.words(source, .emphasized))) }
        return blocks
    }

    /// Tabs stand below each other, each under its name.
    private var all: [SessionBlock] {
        var tab: String?, all: [SessionBlock] = []
        for part in parts {
            let blocks = blocks(of: part), own = part["tab"]?.shownLabel
            if let own, own != tab, !blocks.isEmpty { all.append(Self.heading(Self.title, own)) }
            if own == nil || !blocks.isEmpty { tab = own }
            all += blocks
        }
        return all
    }

    private func blocks(of part: Fields) -> [SessionBlock] {
        let title = part["title"]?.shownLabel, items = part["items"]?.arrayValue ?? [], entries = items.compactMap(\.objectValue)
        var blocks: [SessionBlock] = []
        switch part["kind"]?.text {
        case "chart": return chart(part, title, level: Self.part)
        case "callout":
            guard let text = part.words("text") else { return [] }
            let name = title.map { [SessionBlock.text(Self.words($0, .stronglyEmphasized))] } ?? []
            return [.quote(name + SessionBlock.parse(text))]
        case "text": blocks = part.words("text").map(SessionBlock.parse) ?? []
        case "metrics": blocks = Self.list(entries.compactMap(metric))
        case "table":
            let columns = part["columns"]?.arrayValue?.map(\.text)
            blocks = data.table(columns).map { [.table($0)] } ?? []
        case "mermaid": blocks = part.words("source").map { [.code($0, language: "mermaid")] } ?? []
        // As it is written: its first line can stand to the right.
        case "code": blocks = part.words("text") == nil ? [] : [.code(part["text"]?.text ?? "", language: nil)]
        case "timeline", "list": blocks = Self.list(entries.compactMap(Self.entry))
        case "progress": blocks = Self.list(entries.compactMap(Self.progress))
        case "properties": blocks = Self.list(items.compactMap { Self.property($0.arrayValue ?? []) })
        case "canvas": blocks = Self.canvas(part)
        default: return []
        }
        guard let title, !blocks.isEmpty else { return blocks }
        return [Self.heading(Self.part, title)] + blocks
    }

    // MARK: Charts and numbers

    /// A chart that can't be drawn here is a table of its columns, with the unit behind its title.
    private func chart(_ part: Fields, _ title: String?, level: Int) -> [SessionBlock] {
        if let chart = data.chart(part, title: title ?? "") { return [.chart(chart)] }
        let names = [part["x"]?.text, part["group"]?.text] + (part["y"]?.arrayValue ?? []).map(\.text)
        guard let table = data.table(names) else { return [] }
        let name = [title, part["unit"]?.shownLabel.map { "(\($0))" }].compactMap { $0 }.joined(separator: " ")
        return (name.isEmpty ? [] : [Self.heading(level, name)]) + [.table(table)]
    }

    /// Its title says no more than the document's, or the names of its columns.
    private func isNamedByTool(_ part: Fields, _ title: String?) -> Bool {
        guard let title, part["kind"]?.text == "chart", part["tab"]?.shownLabel == nil else { return false }
        let x = part["x"]?.text ?? "", y = part["y"]?.arrayValue?.first?.text ?? ""
        return [title, "By \(x)", "\(y) by \(x)"].contains { String($0.prefix(100)).trimmingCharacters(in: .whitespaces) == part["title"]?.shownLabel }
    }

    /// What the rows are ordered by: the "latest" is the last one of these.
    private var period: String? {
        parts.first { $0["kind"]?.text == "chart" && $0["chart"]?.text != "scatter" }?["x"]?.text
    }

    private func metric(_ item: Fields) -> SessionBlock.Item? {
        let unit = item["unit"]?.shownLabel, detail = item["detail"]?.shownLabel, label = item["label"]?.shownLabel
        guard let column = item["column"]?.text else {
            guard let label, let value = Self.value(item["value"]) else { return nil }
            return Self.item(label, SessionNumber.words(value, unit: unit), below: detail)
        }
        guard let measure = data.measure(column, item["aggregate"]?.text ?? "", period: period) else { return nil }
        return Self.item(label ?? column, measure.takesUnit ? SessionNumber.words(measure.words, unit: unit) : measure.words,
                         below: detail ?? measure.detail)
    }

    // MARK: Lists

    private static func entry(_ item: Fields) -> SessionBlock.Item? {
        guard let label = item["label"]?.shownLabel else { return nil }
        return self.item(label, item["value"]?.shownLabel, beside: [item["badge"]?.shownLabel, item["time"]?.shownLabel],
                         below: item["detail"]?.shownLabel)
    }

    private static func progress(_ item: Fields) -> SessionBlock.Item? {
        guard let label = item["label"]?.shownLabel, let value = item["value"]?.shownNumber else { return nil }
        return self.item(label, "\(SessionNumber.words(value)) / \(SessionNumber.words(item["max"]?.shownNumber ?? 100))")
    }

    private static func property(_ pair: [CloudJSONValue]) -> SessionBlock.Item? {
        guard pair.count > 1, let name = pair[0].shownLabel, let value = value(pair[1]) else { return nil }
        return item(name, value)
    }

    /// The boxes of a drawing, and which one leads to which.
    private static func canvas(_ part: Fields) -> [SessionBlock] {
        let nodes = (part["nodes"]?.arrayValue ?? []).compactMap(\.objectValue).filter { $0["id"]?.shownLabel != nil }
        var names: [String: String] = [:]
        for node in nodes { if let id = node["id"]?.shownLabel { names[id] = node["label"]?.shownLabel ?? id } }
        let boxes = nodes.map { node in
            item(names[node["id"]?.shownLabel ?? ""] ?? "", nil, beside: [node["badge"]?.shownLabel, node["group"]?.shownLabel],
                 below: node["detail"]?.shownLabel)
        }
        let lines = (part["edges"]?.arrayValue ?? []).compactMap(\.arrayValue).compactMap { edge -> SessionBlock.Item? in
            guard edge.count > 1, let from = edge[0].shownLabel, let to = edge[1].shownLabel else { return nil }
            let words = "\(names[from] ?? from) → \(names[to] ?? to)" + behind(edge.count > 2 ? edge[2].shownLabel : nil)
            return .init(marker: "•", checked: nil, depth: 0, blocks: [.text(AttributedString(words))])
        }
        return list(boxes) + list(lines)
    }

    private static func value(_ value: CloudJSONValue?) -> String? { value?.shownLabel ?? value?.shownNumber.map(SessionNumber.words) }

    private static func list(_ items: [SessionBlock.Item]) -> [SessionBlock] { items.isEmpty ? [] : [.list(items)] }

    /// "**Start time** 0.8 s", what else is known behind it, and the small print below.
    private static func item(_ name: String, _ value: String?, beside: [String?] = [], below: String? = nil) -> SessionBlock.Item {
        let more = (value.map { " " + $0 } ?? "") + beside.map(behind).joined() + (below.map { "\n" + $0 } ?? "")
        return .init(marker: "•", checked: nil, depth: 0, blocks: [.text(words(name, .stronglyEmphasized) + AttributedString(more))])
    }

    private static func behind(_ words: String?) -> String { words.map { " · " + $0 } ?? "" }

    private static func heading(_ level: Int, _ words: String) -> SessionBlock { .heading(level, AttributedString(words)) }

    private static func words(_ words: String, _ intent: InlinePresentationIntent) -> AttributedString {
        var words = AttributedString(words)
        words.inlinePresentationIntent = intent
        return words
    }
}
