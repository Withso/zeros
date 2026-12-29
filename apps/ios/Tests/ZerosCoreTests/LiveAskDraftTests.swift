import Foundation
import Testing
@testable import ZerosCore

/// What you picked and wrote on a question's card, and when it is an answer the workspace takes.
struct LiveAskDraftTests {
    private typealias Item = LiveQuestion.Item

    private func options(_ ids: String..., exclusive: Set<String> = []) -> [LiveQuestion.Option] {
        ids.map { LiveQuestion.Option(id: $0, label: $0, exclusive: exclusive.contains($0)) }
    }

    private func question(_ items: Item..., form: Bool = false) -> LiveQuestion {
        LiveQuestion(id: "q", chatId: "chat", executionId: "exec", nativeRequestId: "native", blocking: true, items: items,
                     form: form ? LiveQuestion.Form(server: "Linear") : nil)
    }

    private func field(_ id: String, multiSelect: Bool = false, allowOther: Bool = false, options: [LiveQuestion.Option] = [],
                       defaults: [String] = [], allowsEmptyText: Bool = false) -> Item {
        Item(id: id, prompt: id, multiSelect: multiSelect, allowOther: allowOther, options: options, defaults: defaults,
             allowsEmptyText: allowsEmptyText, field: LiveQuestion.Field(label: id))
    }

    private let leaveOut = LiveAskDraft.omitted

    // MARK: How it starts

    @Test func itStartsWithWhatTheAgentPickedAndWrote() {
        let route = Item(id: "route", prompt: "", options: options("A", "B"), defaults: ["B", "A"])
        let days = Item(id: "days", prompt: "", multiSelect: true, options: options("Mon", "Tue", "Wed"), defaults: ["Tue", "gone", "Mon"])
        let name = Item(id: "name", prompt: "", allowOther: true, defaultText: "Project")
        let question = question(route, days, name)
        let draft = LiveAskDraft(question)
        // Only one where only one can be chosen, and none that isn't offered.
        #expect(draft.picked == ["route": ["B"], "days": ["Tue", "Mon"], "name": []])
        #expect(draft.words == ["name": "Project"] && draft.page == 0)
        #expect(draft.isPicked("B", of: route) && !draft.isPicked("A", of: route))
        #expect(draft.answers(to: question)?.map(\.freeText) == [nil, nil, "Project"])
        #expect(LiveAskDraft(self.question(Item(id: "route", prompt: "", options: options("A")))).answers(to: self.question(
            Item(id: "route", prompt: "", options: options("A")))) == nil)
    }

    // MARK: Picking

    @Test func whereOnlyOneCanBeChosenTheNextTapTakesItsPlace() {
        let item = Item(id: "route", prompt: "", allowOther: true, options: options("A", "B"))
        var draft = LiveAskDraft(question(item))
        draft.write("the coast", for: item)
        draft.toggle("A", of: item)
        #expect(draft.picked["route"] == ["A"] && draft.words["route"] == nil)
        draft.toggle("B", of: item)
        // A second tap doesn't take the choice away again.
        draft.toggle("B", of: item)
        #expect(draft.answer(to: item) == LiveAnswer(questionId: "route", selectedOptionIds: ["B"]))
        draft.toggle("nowhere", of: item)
        #expect(draft.picked["route"] == ["B"])
        // Your own words are another answer.
        draft.write("the coast", for: item)
        #expect(draft.answer(to: item) == LiveAnswer(questionId: "route", selectedOptionIds: [], freeText: "the coast"))
    }

    @Test func severalPicksStandInTheOrderOfTheCardBesideYourWords() {
        let item = Item(id: "days", prompt: "", multiSelect: true, allowOther: true, options: options("Mon", "Tue", "Wed"))
        var draft = LiveAskDraft(question(item))
        draft.write("and the weekend", for: item)
        for day in ["Wed", "Mon", "Tue", "Mon"] { draft.toggle(day, of: item) }
        #expect(draft.answer(to: item) == LiveAnswer(questionId: "days", selectedOptionIds: ["Tue", "Wed"], freeText: "and the weekend"))
        for day in ["Tue", "Wed"] { draft.toggle(day, of: item) }
        draft.write("", for: item)
        #expect(draft.answer(to: item) == nil)
    }

    @Test func aChoiceThatExcludesTheOthersStandsAlone() {
        let item = Item(id: "days", prompt: "", multiSelect: true, options: options("Mon", "Tue", "None", exclusive: ["None"]))
        var draft = LiveAskDraft(question(item))
        draft.toggle("Mon", of: item)
        draft.toggle("Tue", of: item)
        draft.toggle("None", of: item)
        #expect(draft.picked["days"] == ["None"])
        draft.toggle("Tue", of: item)
        #expect(draft.picked["days"] == ["Tue"])
        draft.toggle("None", of: item)
        draft.toggle("None", of: item)
        #expect(draft.picked["days"] == [])
    }

    // MARK: Writing

    @Test func spacesAroundTheWordsBelongToTheAnswerOnlyWhereTheAgentSaysSo() {
        let plain = Item(id: "name", prompt: "", allowOther: true)
        let exact = Item(id: "name", prompt: "", allowOther: true, keepsSpaces: true)
        var draft = LiveAskDraft(question(plain))
        draft.write(" Zeros \n", for: plain)
        #expect(draft.answer(to: plain)?.freeText == "Zeros" && draft.answer(to: exact)?.freeText == " Zeros \n")
        draft.write("  \n", for: plain)
        #expect(draft.answer(to: plain) == nil && draft.answer(to: exact)?.freeText == "  \n")
    }

    @Test func anEmptyAnswerIsOneOnlyWhereTheAgentTakesIt() {
        let item = Item(id: "name", prompt: "", allowOther: true, allowsEmptyText: true)
        var draft = LiveAskDraft(question(item))
        #expect(draft.answer(to: item) == nil)
        draft.write("", for: item)
        #expect(draft.answer(to: item) == LiveAnswer(questionId: "name", selectedOptionIds: [], freeText: ""))
        let other = Item(id: "name", prompt: "", allowOther: true)
        draft.write("", for: other)
        #expect(draft.words["name"] == nil && draft.answer(to: other) == nil)
    }

    /// The workspace refuses words for a question that has only its own choices.
    @Test func wordsAreLeftOutWhereNoneAreTaken() {
        let item = Item(id: "route", prompt: "", multiSelect: true, options: options("A"))
        var draft = LiveAskDraft(question(item))
        draft.write("the coast", for: item)
        #expect(draft.answer(to: item) == nil)
        draft.toggle("A", of: item)
        #expect(draft.answer(to: item) == LiveAnswer(questionId: "route", selectedOptionIds: ["A"]))
    }

    @Test func theAnswerIsWholeOnlyWithAPartForEveryQuestion() {
        let route = Item(id: "route", prompt: "", options: options("A")), day = Item(id: "day", prompt: "", allowOther: true)
        let question = question(route, day)
        var draft = LiveAskDraft(question)
        draft.write("Sunday", for: day)
        #expect(draft.answers(to: question) == nil)
        draft.toggle("A", of: route)
        #expect(draft.answers(to: question) == [LiveAnswer(questionId: "route", selectedOptionIds: ["A"]),
                                                LiveAnswer(questionId: "day", selectedOptionIds: [], freeText: "Sunday")])
    }

    // MARK: A tool's form

    @Test func aFieldThatMayStayEmptyIsLeftOutByItself() {
        let needed = field("name", allowOther: true), note = field("note", allowOther: true, options: options(leaveOut), defaults: [leaveOut])
        let form = question(needed, note, form: true)
        var draft = LiveAskDraft(form)
        // "Leave it out" is no choice of yours.
        #expect(form.isForm && draft.picked["note"] == [] && draft.answers(to: form) == nil)
        #expect(LiveAskDraft.isOptional(note) && !LiveAskDraft.isOptional(needed))
        draft.write("Zeros", for: needed)
        #expect(draft.answers(to: form) == [LiveAnswer(questionId: "name", selectedOptionIds: [], freeText: "Zeros"),
                                            LiveAnswer(questionId: "note", selectedOptionIds: [leaveOut])])
        draft.write("soon", for: note)
        #expect(draft.answers(to: form)?.last == LiveAnswer(questionId: "note", selectedOptionIds: [], freeText: "soon"))
    }

    @Test func anEmptyFieldIsLeftOutAlsoWhereEmptyWordsWouldBeAnAnswer() {
        let optional = field("note", allowOther: true, options: options(leaveOut), allowsEmptyText: true)
        let needed = field("note", allowOther: true, allowsEmptyText: true)
        var draft = LiveAskDraft(question(optional, form: true))
        draft.write("", for: optional)
        #expect(draft.answer(to: optional, form: true) == LiveAnswer(questionId: "note", selectedOptionIds: [leaveOut]))
        #expect(draft.answer(to: needed, form: true) == LiveAnswer(questionId: "note", selectedOptionIds: [], freeText: ""))
    }

    @Test func aFieldSendsItsChoiceOrItsWordsAndOffersToLeaveItOutOnlyWhereAPickStays() {
        let team = field("team", options: options("iOS", "Web", leaveOut)), labels = field("labels", multiSelect: true, options: options("bug", leaveOut))
        #expect(LiveAskDraft.choices(team).map(\.id) == ["iOS", "Web", leaveOut] && LiveAskDraft.choices(labels).map(\.id) == ["bug"])
        var draft = LiveAskDraft(question(team, labels, form: true))
        draft.toggle("iOS", of: team)
        #expect(draft.answer(to: team, form: true)?.selectedOptionIds == ["iOS"])
        draft.toggle(leaveOut, of: team)
        #expect(draft.answer(to: team, form: true)?.selectedOptionIds == [leaveOut])
        draft.toggle("bug", of: labels)
        draft.toggle("bug", of: labels)
        #expect(draft.answer(to: labels, form: true)?.selectedOptionIds == [leaveOut])
    }

    /// Outside a form the same choice is one like any other.
    @Test func onlyAFormKnowsTheChoiceToLeaveAFieldOut() {
        let item = Item(id: "note", prompt: "", options: options(leaveOut), defaults: [leaveOut])
        #expect(LiveAskDraft(question(item)).picked["note"] == [leaveOut])
    }
}
