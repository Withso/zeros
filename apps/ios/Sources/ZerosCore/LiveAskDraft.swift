import Foundation

/// What you picked and wrote on a question's card and haven't sent. Pure: the card draws it, and it alone says when an
/// answer is whole and how the workspace gets it.
public struct LiveAskDraft: Sendable, Equatable {
    /// Picked options by question, in the order the provider lists them.
    public private(set) var picked: [String: [String]] = [:]
    /// Words by question.
    public private(set) var words: [String: String] = [:]
    /// The question on screen, when there are several.
    public var page = 0

    /// Starts with the provider's own picks and words.
    public init(_ question: LiveQuestion) {
        for item in question.items {
            let offered = item.defaults.filter { id in item.options.contains { $0.id == id } && !(question.isForm && id == Self.omitted) }
            picked[item.id] = Array(offered.prefix(item.multiSelect ? offered.count : 1))
            if let text = item.defaultText { words[item.id] = text }
        }
    }

    public func isPicked(_ option: String, of item: LiveQuestion.Item) -> Bool { picked[item.id]?.contains(option) == true }

    /// One tap on an option: it takes the place of the others where only one can be chosen, or of all those it excludes.
    public mutating func toggle(_ option: String, of item: LiveQuestion.Item) {
        guard let tapped = item.options.first(where: { $0.id == option }) else { return }
        var now = picked[item.id] ?? []
        if now.contains(option) {
            // A single choice stays chosen, as in Apple's lists; an optional field's can be cleared by its own "Skip".
            if item.multiSelect { now.removeAll { $0 == option } }
        } else if item.multiSelect, !tapped.exclusive {
            now.append(option)
            now.removeAll { id in item.options.first { $0.id == id }?.exclusive == true }
        } else {
            now = [option]
        }
        picked[item.id] = item.options.map(\.id).filter(now.contains)
        // Words are another answer to a single choice.
        if !item.multiSelect { words[item.id] = nil }
    }

    public mutating func write(_ text: String, for item: LiveQuestion.Item) {
        words[item.id] = text.isEmpty && !item.allowsEmptyText ? nil : text
        if !item.multiSelect, !text.isEmpty { picked[item.id] = [] }
    }

    /// The field's own "leave it out" choice.
    static let omitted = "__zeros_omit__"

    /// A form's field that may stay empty.
    public static func isOptional(_ item: LiveQuestion.Item) -> Bool { item.options.contains { $0.id == omitted } }

    /// A form field's choices as the card offers them: "leave it out" stays only where a pick can't be cleared otherwise.
    public static func choices(_ item: LiveQuestion.Item) -> [LiveQuestion.Option] {
        item.multiSelect ? item.options.filter { $0.id != omitted } : item.options
    }

    /// The answer to one question; nil while it has none.
    public func answer(to item: LiveQuestion.Item, form: Bool = false) -> LiveAnswer? {
        let options = picked[item.id] ?? []
        var text = item.allowOther ? words[item.id] : nil
        if !item.keepsSpaces { text = text?.trimmingCharacters(in: .whitespacesAndNewlines) }
        if text?.isEmpty == true, !item.allowsEmptyText { text = nil }
        if form {
            if !options.isEmpty { return LiveAnswer(questionId: item.id, selectedOptionIds: options) }
            // An empty optional field is left out, even where empty words would be an answer.
            if let text, !(text.isEmpty && Self.isOptional(item)) {
                return LiveAnswer(questionId: item.id, selectedOptionIds: [], freeText: text)
            }
            return Self.isOptional(item) ? LiveAnswer(questionId: item.id, selectedOptionIds: [Self.omitted]) : nil
        }
        guard !options.isEmpty || text != nil else { return nil }
        return LiveAnswer(questionId: item.id, selectedOptionIds: options, freeText: text)
    }

    /// The whole answer, one part per question; nil while any is missing.
    public func answers(to question: LiveQuestion) -> [LiveAnswer]? {
        let parts = question.items.map { answer(to: $0, form: question.isForm) }
        let whole = parts.compactMap { $0 }
        return whole.count == parts.count ? whole : nil
    }
}
