import Foundation
import Testing
import ZerosCore
@testable import Zeros

struct ComposerTileFaceTests {
    private static let there = ComposerItem.State.uploaded(path: "a", absolutePath: "/a")

    private func item(_ kind: ComposerItem.Kind, _ name: String, _ state: ComposerItem.State = Self.there,
                      detail: String = "2.1 MB", size: Int = 2_100_000, file: String? = "a") -> ComposerItem {
        ComposerItem(id: "a", kind: kind, name: name, detail: detail, mimeType: "", size: size, file: file,
                     state: state)
    }

    @Test func aPictureWithNothingToSayStandsAlone() {
        for state in [ComposerItem.State.preparing, .waiting, .uploading(sent: 1), Self.there] {
            #expect(ComposerTileFace(item(.photo, "Screenshot.png", state), hasPicture: true).isPicture)
            #expect(ComposerTileFace(item(.video, "Loader.mov", state), hasPicture: true).isPicture)
            #expect(!ComposerTileFace(item(.file, "Spec.pdf", state), hasPicture: true).isPicture)
        }
    }

    @Test func itGetsWideToSaySomething() {
        func words(_ state: ComposerItem.State, _ wait: AttachmentUpdate.Wait? = nil) -> String {
            let face = ComposerTileFace(item(.photo, "Screenshot.png", state), waitsFor: wait, hasPicture: true)
            #expect(!face.isPicture && face.lead == .picture)
            return face.words
        }
        #expect(words(.waiting, .connection) == "Waits for connection")
        #expect(words(.waiting, .workspace) == "Waits for the workspace")
        #expect(words(.failed) == "Couldn’t upload")
        #expect(words(.tooLarge) == "Too large")
        #expect(words(.notAllowed) == "Not allowed")
        #expect(words(.notFound) == "Not found")
    }

    @Test func aPictureThatCannotBeShownIsAFile() {
        let face = ComposerTileFace(item(.photo, "Icon.svg", detail: "2 KB"), hasPicture: false)
        #expect(!face.isPicture && face.lead == .kind(ComposerFileKind(name: "Icon.svg")) && face.words == "2 KB")
    }

    @Test func aFileCountsInPercentAndABigOneInMegabytes() {
        func sending(_ sent: Int, of size: Int) -> ComposerTileFace.Status {
            ComposerTileFace(item(.file, "Spec.pdf", .uploading(sent: sent), size: size), hasPicture: false).status
        }
        #expect(sending(882_000, of: 2_100_000) == .sending(words: "42%", share: 0.42))
        // Never 100% before it is there.
        #expect(sending(99_999_998, of: 99_999_999) == .sending(words: "99%", share: 99_999_998.0 / 99_999_999))
        #expect(sending(96_400_000, of: 312_000_000) == .sending(words: "96 of 312 MB", share: 96.4 / 312))
        #expect(sending(0, of: 0) == .sending(words: "100%", share: 1))
        // A big picture gets wide too, and small again once it is there.
        let big = item(.video, "Loader.mov", .uploading(sent: 1), size: 312_000_000)
        #expect(!ComposerTileFace(big, hasPicture: true).isPicture)
        #expect(ComposerTileFace(big, hasPicture: true).lead == .kind(ComposerFileKind(name: "Loader.mov")))
    }

    @Test func eachKindSaysWhatItIs() {
        func words(_ kind: ComposerItem.Kind, _ name: String, _ detail: String, seconds: Double? = nil) -> String {
            ComposerTileFace(item(kind, name, detail: detail), hasPicture: false, seconds: seconds).words
        }
        #expect(words(.file, "Spec.pdf", "2.1 MB") == "2.1 MB")
        #expect(words(.video, "Loader.mov", "18 MB", seconds: 13.8) == "0:14, 18 MB")
        #expect(words(.file, "Talk.m4a", "80 MB", seconds: 3_723) == "1:02:03, 80 MB")
        #expect(words(.chat, "Bottom bar", "Chat") == "Chat")
        let paste = ComposerTileFace(item(.pastedText, "Pasted text 14.31.22.txt", detail: "214 lines"),
                                     hasPicture: false)
        #expect(paste.name == "Pasted text" && paste.words == "214 lines" && paste.lead == .symbol("lucide-text-quote"))
    }

    @Test(arguments: [
        ("Spec.pdf", "PDF", "red-text"), ("Timings.XLSX", "X", "green-text"), ("a.csv", "CSV", "green-text"),
        ("Brief.docx", "W", "accent-text"), ("Pitch.key", "K", "accent-text"), ("a.pptx", "P", "orange-text"),
        ("Loader.mov", "MOV", "violet-text"), ("Rows.fig", "F", "violet-text"), ("rows.json", "{}", "yellow-text"),
        ("spacing.md", "MD", "fg2"), ("build.log", "LOG", "fg2"), ("Glyph.swift", "S", "orange-text"),
        ("run-stream.tsx", "TS", "accent-text"), ("Makefile", "·", "fg2"), ("a.numbers", "·", "fg2"),
    ])
    func aFileShowsItsKind(name: String, letters: String, color: String) {
        let kind = ComposerFileKind(name: name)
        #expect(kind.letters == letters && kind.color == color)
    }

    @Test func aRefusedOneIsGrey() {
        let face = ComposerTileFace(item(.file, "old-assets.zip", .notAllowed, file: nil), hasPicture: false)
        #expect(face.lead == .kind(ComposerFileKind(name: "old-assets.zip", isRefused: true)))
        #expect(ComposerFileKind(name: "old-assets.zip", isRefused: true).color == "fg3")
        #expect(face.explains && !face.canOpen)
    }

    @Test func onlyWhatLiesHereWholeOpens() {
        func opens(_ state: ComposerItem.State, file: String? = "a") -> Bool {
            ComposerTileFace(item(.photo, "a.png", state, file: file), hasPicture: true).canOpen
        }
        #expect(opens(.waiting) && opens(.uploading(sent: 1)) && opens(.failed) && opens(Self.there))
        #expect(!opens(.preparing) && !opens(.tooLarge) && !opens(.notAllowed) && !opens(.notFound))
        #expect(!opens(Self.there, file: nil))
    }

    @Test func voiceOverSaysWhatTheEyeSees() {
        func spoken(_ item: ComposerItem, picture: Bool = false, seconds: Double? = nil) -> [String] {
            let face = ComposerTileFace(item, hasPicture: picture, seconds: seconds)
            return [face.spokenName, face.spokenWords]
        }
        #expect(spoken(item(.file, "Motion spec.pdf", .uploading(sent: 882_000))) == ["Motion spec", "PDF, 42%"])
        #expect(spoken(item(.photo, "Screenshot.png", .waiting), picture: true) == ["Screenshot", "Waits for its turn"])
        #expect(spoken(item(.photo, "Screenshot.png"), picture: true) == ["Screenshot", ""])
        #expect(spoken(item(.video, "Loader.mov"), picture: true, seconds: 14) == ["Loader", "0:14"])
        #expect(spoken(item(.quote, "“I would. Them too”", detail: "Quote")) == ["“I would. Them too”", "Quote"])
    }

    @MainActor @Test func onlyTheCornerOfAPictureIsForItsCross() {
        let tile = CGRect(x: 0, y: 0, width: 64, height: 64)
        let picture = ComposerTileFace(item(.photo, "Screenshot.png"), hasPicture: true)
        let cross = ComposerTileView.buttons(picture, in: tile)
        #expect(cross.contains(CGRect(x: 37, y: 5, width: 22, height: 22)))
        #expect(!cross.contains(CGPoint(x: 32, y: 32)) && !cross.contains(CGPoint(x: 14, y: 51)))
        let wide = CGRect(x: 0, y: 0, width: 190, height: 64)
        let file = ComposerTileFace(item(.file, "Motion spec.pdf"), hasPicture: false)
        #expect(ComposerTileView.buttons(file, in: wide) == CGRect(x: 146, y: 10, width: 44, height: 44))
        let failed = ComposerTileFace(item(.file, "Motion spec.pdf", .failed), hasPicture: false)
        #expect(ComposerTileView.buttons(failed, in: wide) == CGRect(x: 102, y: 10, width: 88, height: 44))
    }

    @MainActor @Test func aTileHasItsPlaceBeforeItIsDrawn() {
        #expect(ComposerTileRow.left(of: 0, widths: [64], in: 370) == 12)
        #expect(ComposerTileRow.left(of: 2, widths: [64, 64, 190], in: 370) == 156)
        // More than fit: the last one stands at the end, and the first are out of sight.
        let six = [CGFloat](repeating: 64, count: 6)
        #expect(ComposerTileRow.left(of: 5, widths: six, in: 370) == 294)
        #expect(ComposerTileRow.left(of: 0, widths: six, in: 370) == nil)
        #expect(ComposerTileRow.left(of: 1, widths: six, in: 370) == 6)
    }

    @Test func aFileOfANewSessionLooksLikeOneInAChat() {
        let notes = PromptAttachment(id: "a", name: "notes.txt", content: .text("A short note"))
        func face(_ state: DraftAttachment.State, preview: Data? = nil) -> ComposerTileFace {
            ComposerTileFace(DraftAttachment(id: "a", name: "notes.txt", state: state, preview: preview))
        }
        let ready = face(.ready(notes))
        #expect(!ready.isPicture && ready.lead == .kind(ComposerFileKind(name: "notes.txt")) && ready.words == "12 bytes")
        #expect(face(.preparing).isPicture && face(.ready(notes), preview: Data([1])).isPicture)
        #expect(face(.tooLarge).status == .wrong("Too large") && face(.unsupported).status == .wrong("Not allowed"))
        #expect(face(.wontFit(notes)).status == .wrong("Won’t be sent") && face(.failed).status == .wrong("Won’t be sent"))
        // A page with a moving mark of its own gets no second one.
        let still = ComposerTileFace(DraftAttachment(id: "a", name: "a.jpg", state: .preparing), moves: false)
        #expect(still.status == .preparingStill && still.isPicture && still.spokenWords == face(.preparing).spokenWords)
    }

    @Test func aNewChatShowsTheOneItGoesOnFrom() {
        let whole = ComposerTileFace(chat: "Planning session", throughAnswer: false)
        #expect(whole.words == "Chat" && whole.lead == .symbol("lucide-message-square") && whole.canRemove)
        #expect(ComposerTileFace(chat: "Planning session", throughAnswer: true).words == "Up to this answer")
    }
}
