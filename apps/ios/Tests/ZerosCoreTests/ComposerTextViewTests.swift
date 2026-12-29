import Foundation
import Testing
import ZerosCore

struct ComposerTextViewTests {
    private let mark = "\u{FFFC}"
    private let file = ComposerPill(kind: .file, value: "src/a.ts")
    private let folder = ComposerPill(kind: .folder, value: "src/lib")
    private let review = ComposerPill(kind: .command, value: "review")

    /// The change as a text view would carry it out, and what comes of it.
    private func changed(_ old: ComposerText, to new: ComposerText) throws -> (range: NSRange, text: ComposerText) {
        let change = try #require(old.change(to: new))
        #expect(old.replacing(change.range, with: change.text).text == new)
        return change
    }

    @Test func aPillIsFoundAtItsPlaceInTheTextView() {
        // The emoji takes two units, so the pills stand at 3 and 5.
        let read = ComposerText("👋 \(mark) \(mark)") { [3: file, 5: folder][$0] }
        #expect(read == ComposerText("👋 \(mark) \(mark)", pills: [file, folder]))
        // An accent typed right behind a pill doesn't hide it.
        #expect(ComposerText("\(mark)\u{301}") { _ in file }.pills == [file])
    }

    @Test func aMarkOfTheSystemStandsForNothing() {
        #expect(ComposerText("a\(mark)b\(mark)") { $0 == 3 ? file : nil } == ComposerText("ab\(mark)", pills: [file]))
    }

    @Test func onlyWhatDiffersIsReplaced() throws {
        let typed = ComposerText("👋 \(mark) and @pu now", pills: [folder])
        #expect(typed.change(to: typed) == nil)

        let named = try changed(typed, to: ComposerText("👋 \(mark) and \(mark)  now", pills: [folder, file]))
        #expect(named.range == NSRange(location: 9, length: 3))
        #expect(named.text == ComposerText("\(mark) ", pills: [file]))

        let dictated = try changed(ComposerText("a b"), to: ComposerText("a new b"))
        #expect(dictated.range == NSRange(location: 2, length: 0))
        #expect(dictated.text == ComposerText("new "))

        let sent = try changed(typed, to: ComposerText())
        #expect(sent.range == NSRange(location: 0, length: typed.string.utf16.count))
        #expect(sent.text == ComposerText())
    }

    @Test func aPillBecomesAnotherOne() throws {
        let old = ComposerText("\(mark) \(mark) \(mark)", pills: [file, folder, review])
        let change = try changed(old, to: ComposerText("\(mark) \(mark) \(mark)", pills: [file, review, review]))
        #expect(change.range == NSRange(location: 2, length: 1))
        #expect(change.text == ComposerText(mark, pills: [review]))
    }

    @Test func aRepeatedPieceIsTakenOutOnce() throws {
        let twice = ComposerText("\(mark)\(mark)", pills: [file, file])
        #expect(try changed(twice, to: ComposerText(mark, pills: [file])).range.length == 1)
        #expect(try changed(ComposerText("aaa"), to: ComposerText("aa")).range.length == 1)
    }

    @Test func anEmojiIsReplacedWhole() throws {
        // Both begin with the same half in UTF-16.
        let change = try changed(ComposerText("a😀"), to: ComposerText("a😁"))
        #expect(change.range == NSRange(location: 1, length: 2))
    }

    @Test func aPillIsReadByItsName() {
        #expect(ComposerText("change \(mark) in \(mark)", pills: [file, folder]).spoken == "change a.ts in lib/")
    }
}
