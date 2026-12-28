import Foundation
import Testing
@testable import ZerosCore

struct ComposerDraftTests {
    private let now = Date(timeIntervalSince1970: 1_790_000_000)
    private let chat = ChatCacheKey(environment: "alpha", accountID: "person", organizationID: "org",
                                    workspaceID: "workspace", chatID: "chat")

    private func item(_ id: String, _ state: ComposerItem.State, file: String? = nil) -> ComposerItem {
        ComposerItem(id: id, kind: .photo, name: id + ".jpg", detail: "2.1 MB", mimeType: "image/jpeg", size: 12,
                     file: file ?? id, group: .init(id: "group-1", name: "clip frames"), state: state)
    }

    private func text() -> ComposerText {
        ComposerText("Look at \u{FFFC} and \u{FFFC}", pills: [ComposerPill(kind: .file, value: "src/a.ts"),
                                                             ComposerPill(kind: .command, value: "review")])
    }

    private func object(_ draft: ComposerDraft) throws -> [String: Any] {
        try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(draft)) as? [String: Any])
    }

    private func decode(_ object: [String: Any]) throws -> ComposerDraft {
        try JSONDecoder().decode(ComposerDraft.self, from: JSONSerialization.data(withJSONObject: object))
    }

    @Test func aFailedRenameKeepsTheWorkspaceCopyAndASuccessConsumesItOnce() async throws {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let files = AttachmentFiles(directory: root), opening = Data("Second".utf8)
        let merged = ComposerDraft(text: ComposerText("First\n\nSecond"), changedAt: now)
        try await files.saveOpening(opening, in: chat.workspace)
        let target = files.folder(chat).appending(path: AttachmentFiles.draftName)
        try FileManager.default.createDirectory(at: target, withIntermediateDirectories: true)
        await #expect(throws: AttachmentFilesError.failed) {
            try await files.moveOpening(opening, draft: merged, to: chat)
        }
        let reopened = AttachmentFiles(directory: root)
        #expect(try await reopened.opening(chat.workspace) == opening)
        try FileManager.default.removeItem(at: target)
        try await reopened.moveOpening(opening, draft: merged, to: chat)
        let next = AttachmentFiles(directory: root)
        #expect(try await next.opening(chat.workspace) == nil)
        #expect(try await next.draft(chat) == merged)
        await #expect(throws: AttachmentFilesError.failed) {
            try await next.moveOpening(opening, draft: merged, to: ChatCacheKey(workspace: chat.workspace, chatID: "other"))
        }
    }

    @Test func aDraftComesBackAsItWas() throws {
        let draft = ComposerDraft(text: text(), items: [
            item("a", .uploading(sent: 7)), item("c", .tooLarge),
            item("b", .uploaded(path: ".context/attachments/b/b.jpg", absolutePath: "/w/b.jpg")),
        ], changedAt: now)
        let saved = try object(draft)
        #expect(saved["version"] as? Int == 1)
        #expect(try decode(saved) == draft)
    }

    @Test func whatThisVersionDoesNotKnowIsLeftOutAndTheRestStays() throws {
        var saved = try object(ComposerDraft(text: text(), items: ["a", "b", "c"].map { item($0, .waiting) },
                                             changedAt: now))
        saved["version"] = 2
        saved["mood"] = "fine"
        var items = try #require(saved["items"] as? [[String: Any]])
        items[0]["kind"] = "hologram"
        items[1]["state"] = ["teleporting": [String: Any]()]
        saved["items"] = items
        var words = try #require(saved["text"] as? [String: Any])
        var pills = try #require(words["pills"] as? [[String: Any]])
        pills[0]["kind"] = "planet"
        words["pills"] = pills
        saved["text"] = words
        let draft = try decode(saved)
        #expect(draft.items.map(\.id) == ["c"])
        // The second pill keeps its own place.
        #expect(draft.text.string == "Look at  and \u{FFFC}")
        #expect(draft.text.pills == [ComposerPill(kind: .command, value: "review")])
        saved["items"] = nil
        #expect(try decode(saved).items.isEmpty)

        // An accent typed right behind the unknown pill makes one character with its mark.
        words["string"] = "\u{FFFC}\u{301} and \u{FFFC}"
        saved["text"] = words
        #expect(try decode(saved).text.pills == [ComposerPill(kind: .command, value: "review")])
    }

    @Test func afterARelaunchNothingIsOnItsWay() {
        let there = ComposerItem.State.uploaded(path: "p", absolutePath: "/p")
        var draft = ComposerDraft(items: [
            item("preparing", .preparing), item("uploading", .uploading(sent: 3)), item("waiting", .waiting),
            item("failed", .failed), item("there", there), item("large", .tooLarge),
            item("cut short", .preparing, file: "gone"), item("lost", .uploading(sent: 3), file: "gone"),
            item("there too", there, file: "gone"),
        ], changedAt: now)
        draft.restored(files: ["preparing", "uploading", "waiting", "failed", "there"])
        #expect(draft.items.map(\.state) == [.waiting, .waiting, .waiting, .failed, there, .tooLarge, .notFound,
                                             .notFound, there])
    }

    @Test func eachChatKeepsItsOwnUntilItIsEmpty() async throws {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: root) }
        let files = AttachmentFiles(directory: root)
        let other = ChatCacheKey(environment: "alpha", accountID: "person", organizationID: "org",
                                 workspaceID: "second", chatID: "chat")
        #expect(try await files.draft(chat) == nil)
        try await files.write(Data("a".utf8), as: "a", in: chat)
        try await files.save(ComposerDraft(text: ComposerText("first"), changedAt: now), for: chat)
        let items = ["a", "b"].map { item($0, .uploading(sent: 1)) }
        try await files.save(ComposerDraft(text: text(), items: items, changedAt: now), for: chat)
        try await files.save(ComposerDraft(text: ComposerText("elsewhere"), changedAt: now), for: other)

        // A later launch.
        let later = AttachmentFiles(directory: root)
        let draft = try #require(try await later.draft(chat))
        #expect(draft.text == text() && draft.changedAt == now)
        #expect(draft.items.map(\.state) == [.waiting, .notFound])
        #expect(try await later.drafts(of: chat.workspace.account) == [
            chat: draft, other: ComposerDraft(text: ComposerText("elsewhere"), changedAt: now),
        ])

        try await later.save(ComposerDraft(text: ComposerText(" \n"), changedAt: now), for: chat)
        try await later.save(ComposerDraft(changedAt: now), for: chat)
        #expect(try await later.draft(chat) == nil)
        #expect(try await later.drafts(of: chat.workspace.account).map(\.key) == [other])
        // Its files are the composer's to delete: it may still be sending them.
        #expect(try await later.names(in: chat) == ["a"])
    }

    @Test func aDraftThatCannotBeReadHidesNoOtherAndIsReplaced() async throws {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: root) }
        let files = AttachmentFiles(directory: root)
        let other = ChatCacheKey(workspace: chat.workspace, chatID: "other")
        for key in [chat, other] {
            try await files.save(ComposerDraft(text: ComposerText("hello"), changedAt: now), for: key)
        }
        try Data("{".utf8).write(to: files.folder(chat).appending(path: "draft.json"))
        await #expect(throws: DecodingError.self) { try await files.draft(chat) }
        #expect(try await files.drafts(of: chat.workspace.account).map(\.key) == [other])
        try await files.save(ComposerDraft(text: ComposerText("again"), changedAt: now), for: chat)
        #expect(try await files.draft(chat)?.text.string == "again")
    }
}
