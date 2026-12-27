import Foundation
import Testing
@testable import ZerosCore

/// Spoken words take the cursor's place in a message, with the spaces and the first letter that fit there.
struct ComposerSpeechTests {
    /// The message after dictating at "|", with the cursor marked the same way.
    private func dictated(_ words: String, into message: String) -> String {
        let cursor = message.firstIndex(of: "|").map { message[..<$0].utf16.count } ?? 0
        let text = ComposerText(message.replacingOccurrences(of: "|", with: ""))
        let edit = ComposerSpeech(words, in: text, at: NSRange(location: cursor, length: 0)).edit
        var units = Array(edit.text.string.utf16)
        units.insert(contentsOf: "|".utf16, at: edit.cursor)
        return String(decoding: units, as: UTF16.self)
    }

    @Test func anEmptyMessageTakesTheWordsAsTheyWereHeard() {
        #expect(dictated("Yes, switch them.", into: "|") == "Yes, switch them.|")
        #expect(dictated(" Yes ", into: "|") == "Yes|")
    }

    @Test func oneSpaceStandsBetweenWhatWasThereAndWhatYouSay() {
        #expect(dictated("and keep it", into: "match this layout,|") == "match this layout, and keep it|")
        #expect(dictated("and keep it", into: "match this layout, |") == "match this layout, and keep it|")
        #expect(dictated("dark", into: "use the |colours") == "use the dark |colours")
        #expect(dictated("dark", into: "use the| colours") == "use the dark| colours")
        #expect(dictated("the new one", into: "use it (|)") == "use it (the new one|)")
        #expect(dictated("please", into: "stop it|, now") == "stop it please|, now")
    }

    @Test func aSentenceUnderWayGoesOnWithASmallLetter() {
        #expect(dictated("And keep it.", into: "match this layout,|") == "match this layout, and keep it.|")
        #expect(dictated("Then stop.", into: "Match this layout.|") == "Match this layout. Then stop.|")
        #expect(dictated("Then stop.", into: "(See above.) |") == "(See above.) Then stop.|")
        #expect(dictated("Then stop.", into: "First\n|") == "First\nThen stop.|")
        // These keep their capital anywhere.
        #expect(dictated("I'm not sure", into: "but |") == "but I'm not sure|")
        #expect(dictated("PR first", into: "merge the |") == "merge the PR first|")
        #expect(dictated("GitHub", into: "look on |") == "look on GitHub|")
        #expect(dictated("A test", into: "write |") == "write a test|")
    }

    @Test func noFullStopInTheMiddleOfASentence() {
        #expect(dictated("Exactly.", into: "match | the layout") == "match exactly| the layout")
        #expect(dictated("The Mac.", into: "match |.") == "match the Mac|.")
        #expect(dictated("Match it.", into: "|\nThen stop") == "Match it.|\nThen stop")
        #expect(dictated("Match it.", into: "| Then stop") == "Match it.| Then stop")
    }

    @Test func pillsStayWhereTheyAre() {
        let file = ComposerPill(kind: .file, value: "src/a.ts"), request = ComposerPill(kind: .pullRequest, value: "16")
        let text = ComposerText([.words("change "), .pill(file), .words(" as in "), .pill(request)])
        let speech = ComposerSpeech("Carefully", in: text, at: NSRange(location: 8, length: 0))
        #expect(speech.before == ComposerText([.words("change "), .pill(file)]))
        #expect(speech.after == ComposerText([.words(" as in "), .pill(request)]))
        #expect(speech.edit.text.sent == "change `src/a.ts` carefully as in #16")
        // A place is counted as a text view counts it: an emoji is two.
        let smiling = ComposerText("🙂 yes")
        #expect(ComposerSpeech("Oh", in: smiling, at: NSRange(location: 2, length: 0)).edit.text.string == "🙂 oh yes")
    }

    @Test func whatIsSelectedGivesWayToTheFirstWord() {
        let text = ComposerText("use the old colours"), old = NSRange(location: 8, length: 3)
        #expect(ComposerSpeech("New", in: text, at: old).edit.text.string == "use the new colours")
        let silent = ComposerSpeech("", in: text, at: old)
        #expect(silent.edit.text == text)
        #expect(silent.before.string + silent.after.string == text.string)
    }

    /// The card shows the same words in three tones: what was there, what is settled, and the guess.
    @Test func theGuessIsKeptApart() {
        let text = ComposerText("match this layout,")
        let speech = ComposerSpeech("And keep our colours but", volatile: "make the", in: text,
                                    at: NSRange(location: 18, length: 0))
        #expect(speech.settled == " and keep our colours but")
        #expect(speech.volatile == " make the")
        #expect(speech.edit.text.string == "match this layout, and keep our colours but make the")
        let guess = ComposerSpeech("", volatile: "And keep", in: text, at: NSRange(location: 18, length: 0))
        #expect(guess.settled.isEmpty && guess.volatile == " and keep")
        #expect(ComposerSpeech("And", in: text, at: NSRange(location: 18, length: 0)).volatile.isEmpty)
    }
}
