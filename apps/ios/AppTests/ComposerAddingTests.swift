import Foundation
import Testing
@testable import Zeros

/// What you can bring with a message: which chats the search finds, when the camera opens, and what stays out.
@MainActor struct ComposerAddingTests {
    private let chats = ["Bottom bar", "Release notes", "Parity executor"].map {
        ComposerChat(id: $0, title: $0, repository: "zeros", usedAt: .now)
    }

    @Test func aChatIsFoundByAPieceOfItsTitle() {
        #expect(ComposerChatsSheet.named("", in: chats) == chats)
        #expect(ComposerChatsSheet.named(" ", in: chats) == chats)
        #expect(ComposerChatsSheet.named("NOTE", in: chats).map(\.id) == ["Release notes"])
        #expect(ComposerChatsSheet.named(" bar ", in: chats).map(\.id) == ["Bottom bar"])
        #expect(ComposerChatsSheet.named("zeros", in: chats).isEmpty)
    }

    @Test func iOSIsAskedForTheCameraOnlyOnce() async {
        var asked = 0
        func ask(_ access: ComposerCameraAccess, answer: Bool) async -> Bool {
            await access.opens {
                asked += 1
                return answer
            }
        }
        #expect(await ask(.unasked, answer: true))
        #expect(await !ask(.unasked, answer: false))
        #expect(asked == 2)
        #expect(await ask(.granted, answer: false))
        #expect(await !ask(.refused, answer: true))
        #expect(asked == 2)
    }

    @Test func theLineSaysHowManyFilesWereLeftOut() {
        #expect(ComposerLine.leftOut(12) == "100 files fit in one message. 12 were left out.")
        #expect(ComposerLine.leftOut(1) == "100 files fit in one message. 1 was left out.")
    }
}
