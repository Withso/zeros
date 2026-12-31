import SwiftUI
import ZerosCore

/// A question that is over, as the chat keeps it: what was asked, and what you said.
nonisolated struct SessionAnsweredQuestion: Equatable, Sendable {
    let prompt: String
    let answer: String
    var isSecret = false

    var bubble: String { isSecret ? String(localized: "Answered") : answer }
    var spoken: String { isSecret ? bubble : String(localized: "\(prompt), \(answer)") }

    /// Reads them from a history row, whose `rawOutput.zerosQuestion` says how the question ended. Empty while it waits.
    static func all(in fields: [String: CloudJSONValue]) -> [SessionAnsweredQuestion] {
        guard let end = fields["rawOutput"]?.objectValue?["zerosQuestion"]?.objectValue else { return [] }
        let requests = fields["rawInput"]?.objectValue?["questions"]?.arrayValue ?? fields["questions"]?.arrayValue ?? []
        let asked = requests.compactMap(\.objectValue)
        switch end["outcome"]?.text {
        case "answered":
            let answers = end["answers"]?.arrayValue ?? []
            // The workspace stamps one answer per request, in order. Never shift a missing or malformed entry.
            let ordered = requests.count == asked.count && asked.count == answers.count && zip(asked, answers).allSatisfy { question, result in
                guard let fields = result.objectValue, let prompt = fields["prompt"]?.text, fields["value"]?.text != nil else { return false }
                return (question["prompt"]?.text ?? question["question"]?.text) == prompt
            }
            return answers.enumerated().compactMap { index, answer in
                answered(answer, of: ordered ? [asked[index]] : asked)
            }
        case "declined": return open(asked, String(localized: "Declined"))
        case "skipped": return open(asked, String(localized: "Skipped"))
        default: return []
        }
    }

    private static func answered(_ value: CloudJSONValue, of asked: [[String: CloudJSONValue]]) -> SessionAnsweredQuestion? {
        guard let fields = value.objectValue, let prompt = fields["prompt"]?.text, let answer = fields["value"]?.text
        else { return nil }
        // A form's field is asked with the tool's whole introduction before it; its name is enough here.
        let field = asked.first { $0["question"]?.text == prompt || $0["prompt"]?.text == prompt }.flatMap(name)
        // When the stamp cannot be paired, any of the requests could own this value.
        let hidden = answer == secret || asked.contains { $0["secret"] == .bool(true) }
        return SessionAnsweredQuestion(prompt: field ?? words(prompt),
                                       answer: hidden ? String(localized: "Hidden") : shown(answer), isSecret: hidden)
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
        return answer.components(separatedBy: ", ").map { SessionQuestionWords.label($0).words }.joined(separator: ", ")
    }
}

/// Answered questions in the chat, where the agent asked them, so that you can read later what you decided.
struct SessionAnsweredQuestions: View {
    let items: [SessionAnsweredQuestion]

    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .trailing, spacing: SessionChatMetrics.gap) {
            ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                Text(verbatim: item.bubble)
                    .font(.body).lineSpacing(2.7).foregroundStyle(ZerosColor.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityLabel(Text(verbatim: item.spoken))
                    .accessibilityIdentifier("question-answer")
                    .modifier(SessionBubble(isLarge: typeSize.isAccessibilitySize))
                    .frame(maxWidth: typeSize.isAccessibilitySize ? .infinity : SessionChatMetrics.bubbleWidth, alignment: .trailing)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("answered-questions")
    }
}
