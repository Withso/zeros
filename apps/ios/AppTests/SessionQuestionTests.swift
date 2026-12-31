import Foundation
import SwiftUI
import Testing
import ZerosCore
@testable import Zeros

/// What the question cards of the Session screen say and allow, without a screen.
@MainActor
struct SessionQuestionTests {
    private static let loader = LiveQuestion.Item(id: "q0", prompt: "Which loader?", allowOther: true, options: [
        .init(id: "o0", label: "Run stream (Recommended)", description: "The same as on the Mac"),
        .init(id: "o1", label: "Agent mark"),
    ])
    private static let places = LiveQuestion.Item(id: "q1", prompt: "Where?", multiSelect: true, allowOther: true, options: [
        .init(id: "o0", label: "Home"), .init(id: "o1", label: "Search"), .init(id: "o2", label: "Chat title"),
    ])
    private static let words = LiveQuestion.Item(id: "q2", prompt: "What should it say?", allowOther: true)
    private static let key = LiveQuestion.Item(id: "q3", prompt: "Enter the key", allowOther: true, secret: true)

    private static func question(_ items: LiveQuestion.Item..., declines: Bool = false,
                                 form: LiveQuestion.Form? = nil) -> LiveQuestion {
        LiveQuestion(id: "question", chatId: "chat", executionId: "run", nativeRequestId: "native", blocking: true, items: items,
                     allowsDecline: declines, form: form)
    }

    @Test func theRecommendedMarkLeavesTheLabelButNotTheAnswer() throws {
        #expect(SessionQuestionWords.label("Run stream (Recommended)") == ("Run stream", true))
        #expect(SessionQuestionWords.label("Run stream (recommended) ") == ("Run stream", true))
        #expect(SessionQuestionWords.label("(Recommended)") == ("(Recommended)", false))
        #expect(SessionQuestionWords.label("Recommended by the Mac") == ("Recommended by the Mac", false))
        // Codex names an option by its label, so the answer must keep it as it came.
        let item = LiveQuestion.Item(id: "q", prompt: "?", options: [.init(id: "Yes (Recommended)", label: "Yes (Recommended)")])
        let question = Self.question(item)
        var draft = LiveAskDraft(question)
        draft.toggle("Yes (Recommended)", of: item)
        #expect(try #require(draft.answers(to: question)).first?.selectedOptionIds == ["Yes (Recommended)"])
    }

    @Test func theToolFormSendsTheOptionIDAndOmitsTheEmptyNote() throws {
        let data = try JSONSerialization.data(withJSONObject: FixtureBridge.form)
        guard case .ask(.question(let question)) = try BridgeServerFrame.parse(data) else {
            Issue.record("Expected a form")
            return
        }
        try #require(question.isForm && question.items.count == 3)
        let team = question.items[1]
        var draft = LiveAskDraft(question)
        #expect(team.options.map(\.id) == ["value:0", "value:1"])
        #expect(draft.isPicked("value:0", of: team))
        draft.write("Improve search", for: question.items[0])
        let mobile = try #require(team.options.first { $0.label == "Mobile" })
        draft.toggle(mobile.id, of: team)
        let answers = try #require(draft.answers(to: question))
        let text = BridgeClientFrame.answer(question, answers).encoded(id: "reply", at: .now)
        let frame = try #require(JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
        #expect(frame["type"] as? String == "AGENT_QUESTION_RESPONSE")
        #expect(frame["chatId"] as? String == "chat-7")
        #expect(frame["questionId"] as? String == "runner-question")
        #expect(FixtureBridge.expectedAnswer(frame))
        let response = try #require(frame["response"] as? [String: Any])
        let outcome = try #require(response["outcome"] as? [String: Any])
        let sent = try #require(outcome["answers"] as? [[String: Any]])
        try #require(sent.count == 3)
        #expect(sent[1]["selectedOptionIds"] as? [String] == ["value:1"])
        #expect(sent[2]["selectedOptionIds"] as? [String] == ["__zeros_omit__"])
    }

    @Test func oneQuestionSendsItsAnswer() {
        let question = Self.question(Self.loader)
        var draft = LiveAskDraft(question)
        let open = SessionQuestionButtons(question, draft: draft)
        #expect(open.side == nil && open.main == .send && open.title == "Send answer" && !open.ready)
        draft.toggle("o1", of: Self.loader)
        #expect(SessionQuestionButtons(question, draft: draft).ready)
    }

    @Test func severalPicksAreCounted() {
        let question = Self.question(Self.places)
        var draft = LiveAskDraft(question)
        #expect(SessionQuestionButtons(question, draft: draft).title == "Send answer")
        #expect(!SessionQuestionButtons(question, draft: draft).ready)
        draft.toggle("o0", of: Self.places)
        draft.toggle("o2", of: Self.places)
        #expect(SessionQuestionButtons(question, draft: draft).title == "Send 2 answers")
        // Your own words go along with the picks.
        draft.write("The sheet too", for: Self.places)
        #expect(SessionQuestionButtons(question, draft: draft).title == "Send 3 answers")
    }

    @Test func severalQuestionsGoOneByOne() {
        let question = Self.question(Self.loader, Self.places)
        var draft = LiveAskDraft(question)
        let first = SessionQuestionButtons(question, draft: draft)
        #expect(first.side == nil && first.main == .next && first.title == "Next" && !first.ready)
        // No question can be passed over before it has an answer.
        #expect(SessionQuestionWords.reachable(draft, of: question) == 1)
        draft.toggle("o0", of: Self.loader)
        #expect(SessionQuestionWords.reachable(draft, of: question) == 2)
        #expect(SessionQuestionButtons(question, draft: draft).ready)
        draft.page = 1
        let last = SessionQuestionButtons(question, draft: draft)
        #expect(last.side == .back && last.narrow && last.main == .send && last.title == "Send" && !last.ready)
        draft.toggle("o1", of: Self.places)
        #expect(SessionQuestionButtons(question, draft: draft).ready)
        #expect(SessionQuestionWords.counter(1, of: 3) == "2 of 3")
    }

    @Test func aPageThatIsGoneShowsTheLastOne() {
        let question = Self.question(Self.loader, Self.places)
        var draft = LiveAskDraft(question)
        draft.page = 7
        #expect(SessionQuestionWords.page(draft, of: question) == 1)
        #expect(SessionQuestionWords.reachable(draft, of: question) == 2)
    }

    @Test func aQuestionWithoutReadyAnswersIsAnsweredInTheField() {
        let question = Self.question(Self.words)
        var draft = LiveAskDraft(question)
        let open = SessionQuestionButtons(question, draft: draft)
        #expect(open.main == nil && open.side == nil)
        // Near its end it can still be left.
        #expect(SessionQuestionButtons(question, draft: draft, ending: true).side == .skip)
        draft.write("Working", for: Self.words)
        #expect(SessionQuestionButtons(question, draft: draft).main == .send)
    }

    @Test func theTimeAndASecretBringSkip() {
        let timed = Self.question(Self.loader)
        let ending = SessionQuestionButtons(timed, draft: LiveAskDraft(timed), ending: true)
        #expect(ending.side == .skip && ending.narrow && ending.title == "Send" && !ending.ready)
        let secret = Self.question(Self.key)
        let buttons = SessionQuestionButtons(secret, draft: LiveAskDraft(secret))
        #expect(buttons.side == .skip && !buttons.narrow && buttons.main == .send && buttons.title == "Send" && !buttons.ready)
    }

    @Test func aQuestionThatCanBeDeclinedSaysSo() {
        let question = Self.question(Self.loader, declines: true)
        #expect(SessionQuestionButtons(question, draft: LiveAskDraft(question), ending: true).side == .decline)
    }

    @Test func aSecretIsInTheAnswerAndNotInTheDraft() throws {
        let question = Self.question(Self.key)
        let draft = LiveAskDraft(question)
        let filled = SessionQuestionWords.filled(draft, with: ["q3": "abc 123"], for: question)
        #expect(try #require(filled.answers(to: question)).first?.freeText == "abc 123")
        #expect(draft.words.isEmpty)
        #expect(SessionQuestionWords.filled(draft, with: ["q3": ""], for: question) == draft)
        // Only a secret's own field fills in: words for another question stay where they are.
        let other = Self.question(Self.words)
        #expect(SessionQuestionWords.filled(LiveAskDraft(other), with: ["q2": "x"], for: other).words.isEmpty)
    }

    @Test func anAnswerWithoutWordCanBeSentAgainUnlessItIsNoAnswerAnyMore() {
        let question = Self.question(Self.places)
        var draft = LiveAskDraft(question)
        // A skip that didn't arrive has no picks either.
        for changed in [nil, false] as [Bool?] {
            let again = SessionQuestionButtons(question, draft: draft, unconfirmed: true, changed: changed)
            #expect(again.main == .again && again.title == "Try again" && again.ready)
        }
        #expect(!SessionQuestionButtons(question, draft: draft, unconfirmed: true, changed: true).ready)
        draft.toggle("o0", of: Self.places)
        #expect(SessionQuestionButtons(question, draft: draft, unconfirmed: true, changed: true).ready)
    }

    @Test func emptyFieldsNameTheInputWithoutUsingAnAnswer() {
        let named = LiveQuestion.Item(id: "field", prompt: "Enter access details", allowOther: true, secret: true,
                                      field: .init(label: " Access code "))
        let title = LiveQuestion.Item(id: "title", prompt: "Enter a title", allowOther: true, field: .init(label: "Title"))
        let blank = LiveQuestion.Item(id: "blank", prompt: "Enter details", allowOther: true, field: .init(label: " "))
        let note = LiveQuestion.Item(id: "note", prompt: "Note", allowOther: true,
                                     options: [.init(id: "__zeros_omit__", label: "Skip")], field: .init(label: "Note"))
        #expect(SessionQuestionWords.placeholder(named) == "Access code")
        #expect(SessionQuestionWords.placeholder(Self.key) == "Key or password")
        #expect(SessionQuestionWords.placeholder(title) == "Required")
        #expect(SessionQuestionWords.placeholder(blank) == "Required")
        #expect(SessionQuestionWords.placeholder(note) == "Optional")
        #expect(named.promptColor == ZerosColor.quietInRows)
        #expect(title.promptColor == note.promptColor)
        #expect(note.promptColor == ZerosColor.secondary)
        #expect(note.promptColor != ZerosColor.formLabel)
    }

    @Test func aFormSaysWhoAsks() {
        let spaced = LiveQuestion.Form(server: "Linear", message: " Describe the issue ")
        #expect(SessionQuestionWords.title(spaced) == "Describe the issue")
        #expect(SessionQuestionWords.asker(LiveQuestion.Form(server: "Linear", message: "Describe the issue")) == "Linear")
        #expect(SessionQuestionWords.asker(LiveQuestion.Form(server: "linear", message: "Linear asks for the issue")) == nil)
        #expect(SessionQuestionWords.title(LiveQuestion.Form(server: "Linear")) == "Linear asks for some details")
        #expect(SessionQuestionWords.asker(LiveQuestion.Form(server: "Linear")) == nil)
        #expect(SessionQuestionWords.title(nil as LiveQuestion.Form?) == "A connected tool asks for some details")
    }

    @Test func aFormIsSentWhole() {
        let title = LiveQuestion.Item(id: "title", prompt: "Title", allowOther: true, field: .init(label: "Title"))
        let team = LiveQuestion.Item(id: "team", prompt: "Team", options: [.init(id: "ios", label: "iPhone")],
                                     field: .init(label: "Team"))
        let form = Self.question(title, team, declines: true, form: .init(server: "Linear"))
        var draft = LiveAskDraft(form)
        // The fields stand together, whatever page the draft names.
        draft.page = 1
        #expect(SessionQuestionWords.page(draft, of: form) == 0)
        let open = SessionQuestionButtons(form, draft: draft)
        #expect(open.side == .decline && !open.narrow && open.main == .send && open.title == "Send" && !open.ready)
        draft.write("Old loader in Search", for: title)
        #expect(!SessionQuestionButtons(form, draft: draft).ready)
        draft.toggle("ios", of: team)
        #expect(SessionQuestionButtons(form, draft: draft).ready)
        #expect(SessionQuestionWords.small(form, on: 0, written: "") == "Title, Team")
        #expect(SessionQuestionWords.title(of: form, on: 0) == "Linear asks for some details")
    }

    @Test func theFoldedCardNamesTheReadyAnswers() {
        let question = Self.question(Self.loader, Self.words, Self.key)
        #expect(SessionQuestionWords.small(question, on: 0, written: "Run") == "Run stream, Agent mark")
        #expect(SessionQuestionWords.small(question, on: 1, written: "") == "Write your answer below")
        #expect(SessionQuestionWords.small(question, on: 1, written: "Working") == nil)
        // A secret belongs in its own field, never in the message.
        #expect(SessionQuestionWords.small(question, on: 2, written: "") == nil)
    }

    @Test func theTimeShowsOnlyInTheLastFiveMinutes() {
        let end = Date(timeIntervalSinceReferenceDate: 800_000_000.25)
        func left(_ seconds: Double) -> String? { SessionQuestionTime.left(until: end, at: end.addingTimeInterval(-seconds)) }
        #expect(left(301) == nil)
        #expect(left(300) == "5:00")
        #expect(left(61) == "1:01")
        #expect(left(42) == "0:42")
        #expect(left(41.5) == "0:42")
        #expect(left(1) == "0:01")
        #expect(left(0) == nil)
        #expect(left(-5) == nil)
    }

    @Test func theCardWakesOnlyWhenTheTimeChanges() {
        let end = Date(timeIntervalSinceReferenceDate: 800_000_000.25)
        let early = SessionQuestionTime.ticks(from: end.addingTimeInterval(-900), until: end)
        #expect(early.count == 302)
        #expect(early.first == end.addingTimeInterval(-900) && early[1] == end.addingTimeInterval(-300) && early.last == end)
        // Each tick reads the next second: none twice and none left out.
        #expect(early.dropFirst().dropLast().compactMap { SessionQuestionTime.left(until: end, at: $0) }.count == 300)
        #expect(Set(early.compactMap { SessionQuestionTime.left(until: end, at: $0) }).count == 300)
        let late = SessionQuestionTime.ticks(from: end.addingTimeInterval(-2.5), until: end)
        #expect(late == [-2.5, -2, -1, 0].map { end.addingTimeInterval($0) })
        #expect(SessionQuestionTime.ticks(from: end.addingTimeInterval(5), until: end).count == 1)
    }

    // MARK: Answered questions in the chat

    private static func row(_ json: String) throws -> [String: CloudJSONValue] {
        try JSONDecoder().decode([String: CloudJSONValue].self, from: Data(json.utf8))
    }

    @Test func answersStayWithTheirQuestions() throws {
        let row = try Self.row(#"""
        {"rawInput":{"questions":[{"question":"Which loader?"},{"question":"Where?"}]},
         "rawOutput":{"zerosQuestion":{"outcome":"answered","summary":"Run stream (Recommended) · Home, Search",
          "answers":[{"prompt":"Which loader?","value":"Run stream (Recommended)"},{"prompt":"Where?","value":"Home, Search"}]}}}
        """#)
        #expect(SessionAnsweredQuestion.all(in: row) == [.init(prompt: "Which loader?", answer: "Run stream"),
                                                         .init(prompt: "Where?", answer: "Home, Search")])
    }

    @Test func aSecretAnswerIsNamedAndNotShown() throws {
        let row = try Self.row(#"""
        {"rawOutput":{"zerosQuestion":{"outcome":"answered","answers":[{"prompt":"Enter the key","value":"(secret answer hidden)"}]}}}
        """#)
        let redacted = try #require(SessionAnsweredQuestion.all(in: row).first)
        #expect(redacted.bubble == "Answered" && redacted.spoken == "Answered")
        #expect(redacted.answer == "Hidden")
        let marked = try Self.row(#"""
        {"rawInput":{"questions":[{"question":"Private input","secret":true}]},
         "rawOutput":{"zerosQuestion":{"outcome":"answered","answers":[{"prompt":"Private input","value":"example"}]}}}
        """#)
        let flagged = try #require(SessionAnsweredQuestion.all(in: marked).first)
        #expect(flagged.bubble == "Answered" && flagged.spoken == "Answered")
        #expect(flagged.answer == "Hidden")
    }

    @Test func identicalPromptsKeepTheirOwnAnswersInRequestOrder() throws {
        let plain: CloudJSONValue = ["prompt": "Choice", "id": "a", "mcpField": ["label": "Public choice"]]
        let hidden: CloudJSONValue = ["prompt": "Choice", "id": "b", "secret": true]
        let reply: CloudJSONValue = ["prompt": "Choice", "value": "Both"]
        let marker: CloudJSONValue = ["prompt": "Choice", "value": "(secret answer hidden)"]
        for index in 0...1 {
            let questions = index == 0 ? [plain, hidden] : [hidden, plain]
            let answers = index == 0 ? [reply, marker] : [marker, reply]
            let fields: [String: CloudJSONValue] = ["rawInput": ["questions": .array(questions)],
                "rawOutput": ["zerosQuestion": ["outcome": "answered", "answers": .array(answers)]]]
            let items = SessionAnsweredQuestion.all(in: fields)
            try #require(items.count == 2)
            #expect(items[index].bubble == "Both")
            #expect(items[index].spoken == "Public choice, Both")
            #expect(items[1 - index].spoken == "Answered")
            #expect(items[1 - index].bubble == "Answered")
            let page = SessionRowsScript.page([.you("Choose"), .init(kind: "question", fields: fields), .agent("Done", id: "end")])
            let side = try #require(SessionSideChat(page, title: "Options", from: "end"))
            #expect(side.transcript.contains("Public choice → Both"))
            #expect(!side.transcript.contains("(secret answer hidden)"))
        }
    }

    @Test func incompleteOrMismatchedRecordsCannotDisambiguatePrivateReplies() throws {
        let row = try Self.row(#"""
        {"questions":[{"prompt":"Choice"},{"prompt":"Choice","secret":true}],
         "rawOutput":{"zerosQuestion":{"outcome":"answered","answers":[{"prompt":"Choice","value":"Example"}]}}}
        """#)
        #expect(SessionAnsweredQuestion.all(in: row).map(\.spoken) == ["Answered"])
        let mismatch = try Self.row(#"""
        {"questions":[{"prompt":"Choice"},{"prompt":"Choice","secret":true}],
         "rawOutput":{"zerosQuestion":{"outcome":"answered","answers":[{"prompt":"Choice","value":"Example"},{"prompt":"Other","value":"Example"}]}}}
        """#)
        #expect(SessionAnsweredQuestion.all(in: mismatch).map(\.bubble) == ["Answered", "Answered"])
        let repeated = try Self.row(#"""
        {"questions":[{"prompt":"Choice"},{"prompt":"Other","secret":true}],
         "rawOutput":{"zerosQuestion":{"outcome":"answered","answers":[{"prompt":"Choice","value":"Example"},{"prompt":"Choice","value":"Example"}]}}}
        """#)
        #expect(SessionAnsweredQuestion.all(in: repeated).last?.spoken == "Answered")
    }

    @Test func aSkippedQuestionKeepsWhatWasAsked() throws {
        let row = try Self.row(#"""
        {"rawInput":{"questions":[{"question":"Which loader?","options":[{"label":"Run stream"}]},{"question":"Where?"}]},
         "rawOutput":{"zerosQuestion":{"outcome":"skipped","summary":"dismissed after 15 minutes without an answer"}}}
        """#)
        #expect(SessionAnsweredQuestion.all(in: row) == [.init(prompt: "Which loader?", answer: "Skipped"),
                                                         .init(prompt: "Where?", answer: "Skipped")])
    }

    @Test func aFormNamesItsFieldsAndADeclinedOneIsOneLine() throws {
        let asked = #"""
        "rawInput":{"questions":[
         {"question":"Linear is requesting information.\n\nDescribe the issue\n\nTitle","mcpField":{"label":"Title"}},
         {"question":"Linear is requesting information.\n\nTeam","mcpField":{"label":"Team"}}]}
        """#
        let answered = try Self.row("{" + asked + #"""
        ,"rawOutput":{"zerosQuestion":{"outcome":"answered","answers":[
         {"prompt":"Linear is requesting information.\n\nDescribe the issue\n\nTitle","value":"Old loader"},
         {"prompt":"Linear is requesting information.\n\nTeam","value":"iPhone"}]}}}
        """#)
        #expect(SessionAnsweredQuestion.all(in: answered) == [.init(prompt: "Title", answer: "Old loader"),
                                                              .init(prompt: "Team", answer: "iPhone")])
        let declined = try Self.row("{" + asked + #","rawOutput":{"zerosQuestion":{"outcome":"declined"}}}"#)
        #expect(SessionAnsweredQuestion.all(in: declined) == [.init(prompt: "Linear is requesting information.", answer: "Declined")])
    }

    @Test func aQuestionThatStillWaitsHasNothingToShow() throws {
        #expect(SessionAnsweredQuestion.all(in: try Self.row(#"{"rawInput":{"questions":[{"question":"Which loader?"}]}}"#)).isEmpty)
        #expect(SessionAnsweredQuestion.all(in: try Self.row(#"{"rawOutput":{"output":"ok"}}"#)).isEmpty)
        #expect(SessionAnsweredQuestion.all(in: try Self.row(#"{"rawOutput":{"zerosQuestion":{"outcome":"later"}}}"#)).isEmpty)
    }
}
