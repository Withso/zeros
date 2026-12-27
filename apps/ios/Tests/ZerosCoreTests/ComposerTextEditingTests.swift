import Foundation
import Testing
@testable import ZerosCore

struct ComposerTextEditingTests {
    private let mark = "\u{FFFC}"
    private let file = ComposerPill(kind: .file, value: "src/a.ts")
    private let folder = ComposerPill(kind: .folder, value: "src/lib")
    private let review = ComposerPill(kind: .command, value: "review")

    /// The mention at the end of what was typed, as "list:query@place".
    private func typed(_ string: String, pills: [ComposerPill] = []) -> String? {
        ComposerText(string, pills: pills).mention(at: .max).map { "\($0.list):\($0.query)@\($0.range.location)" }
    }

    @Test func aMentionBeginsAWord() {
        #expect(typed("@puz") == "files:puz@0")
        #expect(typed("look at @src/features") == "files:src/features@8")
        #expect(typed("one\n@") == "files:@4")
        #expect(typed("(@puz") == "files:puz@1")
        #expect(typed("“@puz") == "files:puz@1")
        #expect(typed("@node_modules/@types") == "files:node_modules/@types@0")
        #expect(typed("me@example.com") == nil)
        #expect(typed("(me@example.com") == nil)
        #expect(typed("") == nil)
        #expect(typed("plain") == nil)
    }

    @Test func aCommandCanStandAnywhereButNotInAPath() {
        #expect(typed("/co") == "commands:co@0")
        #expect(typed("/") == "commands:@0")
        #expect(typed("then run /co") == "commands:co@9")
        #expect(typed("/usr/bin") == nil)
        #expect(typed("and/or") == nil)
        #expect(typed("(/co") == nil)
    }

    @Test func aPullRequestIsANumberOrAWord() {
        #expect(typed("#16") == "pullRequests:16@0")
        #expect(typed("see #login") == "pullRequests:login@4")
        #expect(typed("see #") == "pullRequests:@4")
        #expect(typed("##") == nil)
        #expect(typed("#!") == nil)
        #expect(typed("C#7") == nil)
    }

    @Test func aSpaceEndsIt() {
        for string in ["@puz ", "/co ", "#16 ", "@puz\u{A0}", "@puz\n", "@puz zle"] { #expect(typed(string) == nil) }
    }

    @Test func aPillIsAWordOfItsOwn() {
        #expect(typed("\(mark)@b", pills: [file]) == "files:b@1")
        #expect(typed("@a\(mark)", pills: [file]) == nil)
    }

    @Test func onlyWhatStandsBeforeTheCursorCounts() {
        let text = ComposerText("👩‍💻 @puzzle now")
        #expect(text.mention(at: 9) == .init(list: .files, query: "pu", range: NSRange(location: 6, length: 3)))
        #expect(text.mention(at: 6) == nil)
        #expect(text.mention(at: 0) == nil)
        #expect(text.mention(at: -1) == nil)
    }

    @Test func aPillTakesTheMentionsPlaceWithOneSpaceBehindIt() throws {
        let typed = ComposerText("Look at @a and \(mark)", pills: [folder])
        let mention = try #require(typed.mention(at: 10))
        let edit = typed.replacing(mention.range, with: file)
        #expect(edit == .init(text: ComposerText("Look at \(mark) and \(mark)", pills: [file, folder]), cursor: 10))

        let atTheEnd = ComposerText("👩‍💻 /rev")
        #expect(atTheEnd.replacing(try #require(atTheEnd.mention(at: 10)).range, with: review)
            == .init(text: ComposerText("👩‍💻 \(mark) ", pills: [review]), cursor: 8))
        let lineEnd = ComposerText("@a\nb").replacing(NSRange(location: 0, length: 2), with: file)
        #expect(lineEnd.text.string == "\(mark) \nb")
    }

    @Test func deletingSelectsAPillFirst() {
        let text = ComposerText("a\(mark) b", pills: [file])
        #expect(text.pillToSelect(deletingAt: NSRange(location: 2, length: 0)) == NSRange(location: 1, length: 1))
        // Selected, it goes with the next tap; anywhere else delete works as always.
        #expect(text.pillToSelect(deletingAt: NSRange(location: 1, length: 1)) == nil)
        #expect(text.pillToSelect(deletingAt: NSRange(location: 1, length: 0)) == nil)
        #expect(text.pillToSelect(deletingAt: NSRange(location: 3, length: 0)) == nil)
        #expect(text.pillToSelect(deletingAt: NSRange(location: 0, length: 0)) == nil)
        #expect(text.replacing(NSRange(location: 1, length: 1), with: ComposerText())
            == .init(text: ComposerText("a b"), cursor: 1))
    }

    @Test func aPillTakesOneOfTwoSpacesAlong() {
        func left(_ words: String, _ place: Int) -> String {
            let text = ComposerText(words, pills: [file, folder])
            return text.replacing(text.rangeToRemove(pillAt: place), with: ComposerText()).text.string
        }
        #expect(left("change \(mark) now", 7) == "change now")
        #expect(left("\(mark) \(mark) now", 2) == "\(mark) now")
        // The space before the last one stays, for what you type next.
        #expect(left("change \(mark)", 7) == "change ")
        #expect(left("\(mark) now", 0) == " now")
        #expect(left("in \(mark), then", 3) == "in , then")
        #expect(left("one\n\(mark) two", 4) == "one\n two")
    }

    @Test func whatStandsBehindTheSentWordsIsLeft() {
        let sent = ComposerText("see \(mark)", pills: [file])
        #expect(ComposerText("see \(mark) and \(mark)", pills: [file, folder]).behind(sent) == ComposerText(" and \(mark)", pills: [folder]))
        #expect(sent.behind(sent) == ComposerText())
        #expect(ComposerText("see \(mark) and", pills: [folder]).behind(sent) == nil)
        #expect(ComposerText("se").behind(sent) == nil)
    }

    @Test func aPieceKeepsItsOwnPills() {
        let text = ComposerText("\(mark) and \(mark) or \(mark)", pills: [file, folder, review])
        #expect(text[NSRange(location: 1, length: 8)] == ComposerText(" and \(mark) o", pills: [folder]))
        #expect(text[NSRange(location: 9, length: 99)] == ComposerText("r \(mark)", pills: [review]))
        #expect(text[NSRange(location: NSNotFound, length: 1)] == ComposerText())
        // A range that cuts an emoji in two neither breaks nor doubles it.
        let emoji = ComposerText("a😀b")
        let cut = NSRange(location: 2, length: 0)
        #expect(emoji.replacing(cut, with: ComposerText("x")).text.string == "ax😀b")
    }

    @Test func anAccentBehindAPillDoesNotTakeThePill() {
        let text = ComposerText("\(mark)\u{301}\(mark)", pills: [file, folder])
        #expect(text.parts == [.pill(file), .words("\u{301}"), .pill(folder)])
        #expect(text.sent == "`src/a.ts`\u{301}`src/lib/`")
        #expect(text.pillToSelect(deletingAt: NSRange(location: 1, length: 0)) == NSRange(location: 0, length: 1))
        #expect(ComposerText("\(mark)\u{301}").string == "\u{301}")
        #expect(ComposerText([.words("a\(mark)b"), .pill(file)]) == ComposerText("ab\(mark)", pills: [file]))
    }

    @Test func aCopyComesBackWithItsPills() throws {
        let text = ComposerText("Fix \(mark) in \(mark) now", pills: [file, folder])
        let copy = text.copied(NSRange(location: 4, length: 6), workspace: "w1")
        #expect(copy.plain == "src/a.ts in src/lib/")
        let clip = try #require(copy.clip)
        #expect(ComposerText.pasted(copy.plain, clip: clip, workspace: "w1")
            == .words(ComposerText("\(mark) in \(mark)", pills: [file, folder])))
        // Another workspace has other files, so there it is only words.
        #expect(ComposerText.pasted(copy.plain, clip: clip, workspace: "w2") == .words(ComposerText(copy.plain)))
        #expect(ComposerText.pasted("plain \(mark)words", workspace: "w1") == .words(ComposerText("plain words")))
    }

    @Test func aClipThatHidesSomethingIsPlainWords() {
        func paste(_ json: String) -> ComposerText.Pasted {
            ComposerText.pasted("plain", clip: Data(json.utf8), workspace: "w")
        }
        func clip(_ kind: String, _ value: String, version: Int = 1) -> String {
            #"{"version":\#(version),"workspace":"w","text":{"string":"\#(mark)","#
                + #""pills":[{"kind":"\#(kind)","value":"\#(value)"}]}}"#
        }
        let plain = ComposerText.Pasted.words(ComposerText("plain"))
        #expect(paste(clip("file", "src/a.ts")) == .words(ComposerText(mark, pills: [file])))
        #expect(paste(clip("file", #"do this\nsrc/a.ts"#)) == plain)
        #expect(paste(clip("file", "a` and `b")) == plain)
        #expect(paste(clip("command", "review and more")) == plain)
        #expect(paste(clip("pullRequest", "12x")) == plain)
        #expect(paste(clip("file", "")) == plain)
        #expect(paste(clip("file", "src/a.ts", version: 2)) == plain)
        #expect(paste("not json") == plain)
        // Marks and pills that don't match are evened out.
        let odd = #"{"version":1,"workspace":"w","text":{"string":"a\#(mark)","pills":[]}}"#
        #expect(paste(odd) == .words(ComposerText("a")))
    }

    @Test func aLongPasteIsAFile() {
        let limit = String(repeating: "👍", count: 3_000)
        #expect(ComposerText.pasted(limit, workspace: "w") == .words(ComposerText(limit)))
        #expect(ComposerText.pasted(limit + "\n", workspace: "w") == .file(limit + "\n"))
        // Your own words stay words when you move them, however many.
        let own = ComposerText(limit + "\(mark)!", pills: [file])
        let copy = own.copied(NSRange(location: 0, length: .max), workspace: "w")
        #expect(ComposerText.pasted(copy.plain, clip: copy.clip, workspace: "w") == .words(own))
    }
}
