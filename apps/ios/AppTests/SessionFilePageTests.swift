import Foundation
import Testing
@testable import Zeros

/// The rows of a file's page, and the sizes of pictures.
nonisolated struct SessionFilePageTests {
    @Test func linesAreSplitAsEditorsDo() {
        #expect(SessionFileText("").rows == 0)
        #expect(SessionFileText("a").lines == 1)
        #expect(SessionFileText("a\n").lines == 1, "The last line end begins no new line")
        #expect(SessionFileText("a\n\n").lines == 2)
        #expect(SessionFileText("a\r\nb\r\n").pieces.map(\.code) == ["a\nb"])
        let text = SessionFileText("one\n\n\tthree é\n")
        #expect(text.pieces == [.init(firstRow: 0, rows: 3, code: "one\n\n\tthree é", numbers: "1\n2\n3")])
        // A tab is four letters wide, a sign of another script counts as two.
        #expect(text.columns == 12)
        #expect(SessionFileText("a\tb").columns == 5)
    }

    @Test func aLongLineGoesOnInTheNextRows() {
        let text = SessionFileText("x\n" + String(repeating: "y", count: SessionFileText.longest * 2 + 1) + "\nz")
        #expect(text.lines == 3)
        #expect(text.rows == 5)
        #expect(text.columns == SessionFileText.longest)
        #expect(text.pieces[0].numbers == "1\n2\n\n\n3")
        #expect(text.row(of: 2) == 1)
        #expect(text.height(of: 2) == 3)
        #expect(text.row(of: 3) == 4)
        #expect(text.height(of: 3) == 1)
        #expect(text.row(of: 4) == nil)
        #expect(text.row(of: 0) == nil)
    }

    @Test func onlyThePiecesInSightAreShown() {
        let text = SessionFileText(String(repeating: "line\n", count: 1_000))
        #expect(text.pieces.count == 5)
        #expect(text.pieces.map(\.firstRow) == [0, 200, 400, 600, 800])
        #expect(text.pieces[4].numbers.hasSuffix("1000"))
        #expect(text.pieces(in: 0..<40) == 0..<1)
        #expect(text.pieces(in: 190..<210) == 0..<2)
        #expect(text.pieces(in: 999..<1_200) == 4..<5)
        #expect(text.pieces(in: 5_000..<5_040).isEmpty)
    }

    @Test func twoMillionBytesAreSplitQuickly() {
        let line = "    let value = compute(\"é\", 12) // and some words after it, up to a hundred letters or so\n"
        let whole = String(repeating: line, count: 2_000_000 / line.utf8.count), start = ContinuousClock.now
        #expect(SessionFileText(whole).lines == 2_000_000 / line.utf8.count)
        #expect(ContinuousClock.now - start < .seconds(5))
    }

    @Test func rowsStandWhereTheFrameHasThem() {
        let sizes = SessionCodeMetrics(size: 13, letter: 7.8, lines: 28)
        #expect(sizes.row == 21)
        #expect(sizes.numbers == 34)
        #expect(sizes.code == 46)
        #expect(sizes.rows(from: 10, height: 210) == 0..<10)
        #expect(sizes.rows(from: 220, height: 21) == 10..<11)
        #expect(sizes.rows(from: -400, height: 100) == 0..<0)
        // Five digits need more room.
        #expect(SessionCodeMetrics(size: 13, letter: 7.8, lines: 12_000).numbers == 45)
    }

    @Test func aPictureKeepsItsProportions() {
        // The frame's picture: 350 to 330 in a text 350 wide.
        #expect(SessionPictureFit.size(of: CGSize(width: 1_050, height: 990), in: 350) == CGSize(width: 350, height: 330))
        // A screenshot of a phone is as tall as allowed, and narrower.
        #expect(SessionPictureFit.size(of: CGSize(width: 1_206, height: 2_622), in: 350) == CGSize(width: 202, height: 440))
        // A small icon isn't blown up.
        #expect(SessionPictureFit.size(of: CGSize(width: 48, height: 48), in: 350) == CGSize(width: 48, height: 48))
        #expect(SessionPictureFit.size(of: nil, in: 340) == CGSize(width: 340, height: 255))
        #expect(SessionPictureFit.size(of: .zero, in: 340) == CGSize(width: 340, height: 255))
    }

    @Test func aPictureFillsTheScreenAndCanComeCloser() {
        let screen = CGSize(width: 390, height: 844), photo = CGSize(width: 776, height: 940)
        let fitted = SessionZoomFit.size(of: photo, in: screen)
        #expect(fitted.width == 390 && (472...473).contains(fitted.height))
        #expect(SessionZoomFit.closest(photo, fitted: fitted) > 3.9)
        #expect(SessionZoomFit.closest(CGSize(width: 40, height: 40), fitted: CGSize(width: 390, height: 390)) == 3)
        #expect(SessionZoomFit.size(of: .zero, in: screen) == .zero)
    }

    @Test func moreThanThreePhotosStandInARowThatMovesAndFilesUnderThem() {
        func photo(_ id: String, path: String? = "a", thumbnail: String? = nil, type: String = "image/png") -> SessionAttachment {
            SessionAttachment(id: id, name: id, mimeType: type, isImage: true, bytes: nil, path: path, thumbnail: thumbnail)
        }
        let notes = SessionAttachment(id: "n", name: "n.md", mimeType: nil, isImage: false, bytes: 4_096, path: "n.md", thumbnail: nil)
        let photos = SessionPhotos([photo("1"), notes, photo("2"), photo("3", path: nil, thumbnail: "abc"), photo("4"),
                                    photo("5", path: nil), photo("6", type: "image/svg+xml")])
        #expect(photos.pictures.map(\.id) == ["1", "2", "3", "4"])
        #expect(photos.pictures[2].source == .data("abc"))
        #expect(photos.moves, "Four photos stand in a row that moves sideways")
        // Nothing to look at: they stand as files.
        #expect(photos.files.map(\.id) == ["n", "5", "6"])
    }

    @Test func aSharedFileStaysInItsFolder() async throws {
        #expect(SessionShareFiles.clean("home.png") == "home.png")
        #expect(SessionShareFiles.clean("../a/b.png") == "..-a-b.png")
        #expect(SessionShareFiles.clean("..") == "File")
        let file = try #require(await SessionShareFiles.write(Data("hi".utf8), named: "notes.md"))
        #expect(file.lastPathComponent == "notes.md")
        #expect(try Data(contentsOf: file) == Data("hi".utf8))
        SessionShareFiles.remove([file])
        #expect(!FileManager.default.fileExists(atPath: file.path))
    }

    @Test func theSamplesHoldWhatTheFramesShow() throws {
        for name in ["picture-18", "photos-20", "photo-21", "file-22", "file-asleep", "picture-asleep"] {
            #expect(SessionSample.media(name)?.messages.isEmpty == false, "\(name)")
        }
        #expect(SessionFileText(SessionSample.lead).lines == 28)
        // Every photo and file that was sent can be read.
        let sample = try #require(SessionSample.media("photos-20"))
        let row = SessionRow(id: "m", kind: "text", payload: sample.messages[0].payload, createdAt: nil)
        let sent = try #require(row.fields["attachments"]?.arrayValue)
        #expect(sent.count == 4)
        for attachment in sent {
            let path = try #require(attachment.objectValue?["diskPath"]?.text)
            #expect(sample.answers["file.read " + path] != nil, "\(path)")
        }
    }
}
