import SwiftUI
import ZerosCore

/// A question that is over, as the chat keeps it: what was asked, and what you said.
nonisolated struct SessionAnsweredQuestion: Equatable, Sendable {
    let prompt: String
    let answer: String

    /// Reads them from a history row, whose `rawOutput.zerosQuestion` says how the question ended. Empty while it waits.
    static func all(in fields: [String: CloudJSONValue]) -> [SessionAnsweredQuestion] {
        guard let end = fields["rawOutput"]?.objectValue?["zerosQuestion"]?.objectValue else { return [] }
        let asked = (fields["rawInput"]?.objectValue?["questions"]?.arrayValue ?? []).compactMap(\.objectValue)
        switch end["outcome"]?.text {
        case "answered": return (end["answers"]?.arrayValue ?? []).compactMap { answered($0, of: asked) }
        case "declined": return open(asked, String(localized: "Declined"))
        case "skipped": return open(asked, String(localized: "Skipped"))
        default: return []
        }
    }

    private static func answered(_ value: CloudJSONValue, of asked: [[String: CloudJSONValue]]) -> SessionAnsweredQuestion? {
        guard let fields = value.objectValue, let prompt = fields["prompt"]?.text, let answer = fields["value"]?.text
        else { return nil }
        // A form's field is asked with the tool's whole introduction before it; its name is enough here.
        let field = asked.first { $0["question"]?.text == prompt }.flatMap(name)
        return SessionAnsweredQuestion(prompt: field ?? words(prompt), answer: shown(answer))
    }

    /// Nobody answered: one line for each question, and one for a whole form, whose first field begins with who asked.
    private static func open(_ asked: [[String: CloudJSONValue]], _ end: String) -> [SessionAnsweredQuestion] {
        let prompts = asked.compactMap { $0["question"]?.text }.map(words)
        guard asked.contains(where: { name($0) != nil }), let first = prompts.first else {
            return prompts.map { SessionAnsweredQuestion(prompt: $0, answer: end) }
        }
        return [SessionAnsweredQuestion(prompt: first.components(separatedBy: "\n\n")[0], answer: end)]
    }

    private static func name(_ question: [String: CloudJSONValue]) -> String? {
        question["mcpField"]?.objectValue?["label"]?.text
    }

    private static func words(_ prompt: String) -> String {
        plainText(markdown: prompt).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// The workspace's own words in a secret's place.
    private static let secret = "(secret answer hidden)"

    /// The picked labels stand in one text, each with its "(Recommended)", which said something only before you chose.
    private static func shown(_ answer: String) -> String {
        if answer == secret { return String(localized: "Hidden") }
        return answer.components(separatedBy: ", ").map { SessionQuestionWords.label($0).words }.joined(separator: ", ")
    }
}

/// Answered questions in the chat, where the agent asked them, so that you can read later what you decided.
struct SessionAnsweredQuestions: View {
    let items: [SessionAnsweredQuestion]

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(items.enumerated()), id: \.offset) { index, item in
                if index > 0 { SessionHairline() }
                row(item)
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ZerosColor.surface, in: .rect(cornerRadius: 18))
        .overlay { RoundedRectangle(cornerRadius: 18).strokeBorder(ZerosColor.ink.opacity(0.08), lineWidth: 0.5) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("answered-questions")
    }

    private func row(_ item: SessionAnsweredQuestion) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: item.prompt).boardFont(15).foregroundStyle(ZerosColor.secondary)
            Text(verbatim: item.answer).font(.callout).foregroundStyle(ZerosColor.ink)
        }
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}
