import Foundation
import Testing
@testable import ZerosCore

struct AttachmentFilesTests {
    private let root = URL.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
    private var folder: URL { root.appending(path: "Composer", directoryHint: .isDirectory) }
    private var picked: URL { root.appending(path: "picked", directoryHint: .isDirectory) }

    init() throws { try FileManager.default.createDirectory(at: picked, withIntermediateDirectories: true) }

    private func files() -> AttachmentFiles { AttachmentFiles(directory: folder) }
    private func clean() { try? FileManager.default.removeItem(at: root) }

    private func chat(_ chat: String = "chat", workspace: String = "Workspace", organization: String = "Org",
                      account: String = "person") -> ChatCacheKey {
        ChatCacheKey(environment: "alpha", accountID: account, organizationID: organization, workspaceID: workspace,
                     chatID: chat)
    }

    private func pick(_ name: String, _ data: Data) throws -> URL {
        let url = picked.appending(path: name)
        try data.write(to: url)
        return url
    }

    private func item(_ id: String) -> ComposerItem {
        ComposerItem(id: id, kind: .file, name: "a.txt", detail: "", mimeType: "text/plain", size: 1, file: id)
    }

    @Test func retryKeepsThePickedFileEvenWhenItsTemporaryNameIsReused() async throws {
        defer { clean() }
        let files = files(), chat = chat(), original = Data("picked".utf8)
        let url = try pick("notes.txt", original)
        let source = try AttachmentFile(url)
        try FileManager.default.removeItem(at: url)
        _ = try pick("notes.txt", Data("something else".utf8))
        try await files.copy(source, as: "id-1", in: chat)
        let copy = try await files.open("id-1", in: chat)
        #expect(try copy.read(at: 0, count: copy.size) == original)
    }

    @Test func aCopyIsReadAPieceAtATimeAndOutlivesItsOriginal() async throws {
        defer { clean() }
        let files = files(), chat = chat()
        let data = Data((0..<3_000_000).map { UInt8(truncatingIfNeeded: $0 >> 5) })
        let original = try pick("Long video.mov", data)
        #expect(try await files.copy(original, as: "id-1", in: chat) == data.count)
        try FileManager.default.removeItem(at: original)
        let file = try await files.open("id-1", in: chat)
        #expect(file.size == data.count)
        #expect(try file.read(at: 0, count: 10) == data.prefix(10))
        #expect(try file.read(at: 2_000_000, count: 1_000_000) == data.suffix(1_000_000))
        #expect(try file.read(at: 2_999_999, count: 100) == data.suffix(1))
        #expect(try file.read(at: 3_000_000, count: 100).isEmpty)
        #expect(try file.read(at: 5, count: 0).isEmpty)
        // Only the finished copy lies there, under its id, and one that is open can still be read once it is deleted.
        #expect(try await files.names(in: chat) == ["id-1"])
        let lies = try #require(files.url("id-1", in: chat))
        #expect(try FileManager.default.contentsOfDirectory(atPath: lies.deletingLastPathComponent().path) == ["id-1"])
        try await files.delete("id-1", in: chat)
        try await files.delete("id-1", in: chat)
        #expect(try file.read(at: 0, count: 10) == data.prefix(10))
        await #expect(throws: AttachmentFilesError.notFound) { try await files.open("id-1", in: chat) }
    }

    @Test func onlyOneOrdinaryFileOfAnAllowedSizeIsTaken() async throws {
        defer { clean() }
        let files = files(), chat = chat()
        let ten = try pick("ten", Data(count: 10))
        #expect(try await files.copy(ten, as: "fits", in: chat, limit: 10) == 10)
        await #expect(throws: AttachmentFilesError.tooLarge) {
            try await files.copy(ten, as: "over", in: chat, limit: 9)
        }
        await #expect(throws: AttachmentFilesError.notFound) {
            try await files.copy(picked.appending(path: "nothing"), as: "gone", in: chat)
        }
        await #expect(throws: AttachmentFilesError.notAFile) { try await files.copy(picked, as: "folder", in: chat) }
        let link = picked.appending(path: "link")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: ten)
        await #expect(throws: AttachmentFilesError.notFound) { try await files.copy(link, as: "link", in: chat) }
        // A file with a hole for its content is as long as the largest video and takes no room.
        let huge = try pick("huge", Data())
        let handle = try FileHandle(forWritingTo: huge)
        try handle.truncate(atOffset: UInt64(AttachmentPolicy.maxBytes) + 1)
        try handle.close()
        await #expect(throws: AttachmentFilesError.tooLarge) { try await files.copy(huge, as: "huge", in: chat) }
        #expect(try await files.names(in: chat) == ["fits"])
    }

    @Test func aNameIsAnIDAndNeverAPath() async throws {
        defer { clean() }
        let files = files(), chat = chat("../../../elsewhere", workspace: "../w", organization: "/", account: "..")
        let source = try pick("a", Data("a".utf8))
        let bad = ["", ".", "..", "../a", "a/b", "/etc/hosts", "a.txt", "draft.json", "é", "a b",
                   String(repeating: "a", count: 129)]
        for name in bad {
            await #expect(throws: AttachmentFilesError.failed) { try await files.copy(source, as: name, in: chat) }
            await #expect(throws: AttachmentFilesError.failed) { try await files.write(Data(), as: name, in: chat) }
            await #expect(throws: AttachmentFilesError.notFound) { try await files.open(name, in: chat) }
            await #expect(throws: AttachmentFilesError.notFound) { try await files.delete(name, in: chat) }
            #expect(files.url(name, in: chat) == nil)
        }
        try await files.write(Data("b".utf8), as: "A_z-9", in: chat)
        let url = try #require(files.url("A_z-9", in: chat))
        #expect(url.standardizedFileURL.path.hasPrefix(folder.standardizedFileURL.path + "/"))
        #expect(try Data(contentsOf: url) == Data("b".utf8))
        // Whoever puts a link in its place gets nothing read through it.
        try FileManager.default.removeItem(at: url)
        try FileManager.default.createSymbolicLink(at: url, withDestinationURL: source)
        await #expect(throws: AttachmentFilesError.notFound) { try await files.open("A_z-9", in: chat) }
        #if canImport(Darwin)
        let accounts = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
        #expect(try accounts.first?.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true)
        #endif
    }

    @Test func accessThatEndedTakesItsFilesAndDraftsAndNothingComesBackLate() async throws {
        defer { clean() }
        let files = files(), now = Date(timeIntervalSince1970: 1_790_000_000)
        let mine = chat(), sibling = chat(workspace: "other"), elsewhere = chat(organization: "Org2")
        let someone = chat(account: "someone")
        for chat in [mine, sibling, elsewhere, someone] {
            try await files.write(Data("a".utf8), as: "a", in: chat)
            try await files.save(ComposerDraft(text: ComposerText("hello"), items: [item("a")], changedAt: now),
                                 for: chat)
        }
        // The account stream names a workspace in lowercase; reads keep the server's spelling.
        try await files.purge(chat(workspace: "workspace", organization: "org").workspace)
        await #expect(throws: ChatCacheError.workspacePurged) { try await files.write(Data(), as: "b", in: mine) }
        await #expect(throws: ChatCacheError.workspacePurged) { try await files.open("a", in: mine) }
        await #expect(throws: ChatCacheError.workspacePurged) {
            try await files.save(ComposerDraft(changedAt: now), for: mine)
        }
        await #expect(throws: ChatCacheError.workspacePurged) { try await files.draft(mine) }
        #expect(try await files.names(in: sibling) == ["a"])
        await files.activate(mine.workspace)
        #expect(try await files.draft(mine) == nil)
        #expect(try await files.names(in: mine).isEmpty)

        try await files.purgeOrganizations(of: mine.workspace.account, keeping: ["org"])
        await #expect(throws: ChatCacheError.workspacePurged) { try await files.draft(elsewhere) }
        #expect(try await files.names(in: sibling) == ["a"])
        try await files.purgeOrganizations(of: mine.workspace.account, keeping: ["ORG", "org2"])
        #expect(try await files.draft(elsewhere) == nil)

        try await files.purge(mine.workspace.account)
        await #expect(throws: ChatCacheError.accountPurged) { try await files.write(Data(), as: "b", in: sibling) }
        await #expect(throws: ChatCacheError.accountPurged) { try await files.drafts(of: sibling.workspace.account) }
        try await files.activate(mine.workspace.account)
        #expect(try await files.drafts(of: mine.workspace.account).isEmpty)
        #expect(try await files.names(in: someone) == ["a"])
        #expect(try await files.draft(someone)?.text.string == "hello")
    }

    @Test func aSweepTakesOnlyWhatNoDraftNames() async throws {
        defer { clean() }
        let files = files(), now = Date(timeIntervalSince1970: 1_790_000_000)
        let kept = chat("kept"), bare = chat("bare", workspace: "other"), later = chat("later")
        let someone = chat(account: "someone")
        for name in ["named", "leftover", "queued"] { try await files.write(Data("a".utf8), as: name, in: kept) }
        for chat in [bare, later, someone] { try await files.write(Data("a".utf8), as: "leftover", in: chat) }
        try await files.save(ComposerDraft(items: [item("named")], changedAt: now), for: kept)
        // A copy that was cut short, and a draft only a later version can read.
        let part = try #require(files.url("named", in: kept)).appendingPathExtension("part")
        try Data("a".utf8).write(to: part)
        let unread = files.folder(later).appending(path: "draft.json")
        try Data(#"{"chat":{},"draft":{"version":9}}"#.utf8).write(to: unread)

        // Put here since this launch began: its draft may not be saved yet.
        try await files.sweep(kept.workspace.account, keeping: ["queued"], before: .distantPast)
        #expect(try await files.names(in: kept) == ["named", "leftover", "queued"])
        try await files.sweep(kept.workspace.account, keeping: ["queued"], before: .distantFuture)
        #expect(try await files.names(in: kept) == ["named", "queued"])
        #expect(!FileManager.default.fileExists(atPath: part.path))
        #expect(try await files.names(in: bare).isEmpty)
        #expect(try await files.names(in: later) == ["leftover"])
        #expect(try await files.names(in: someone) == ["leftover"])
        #expect(try await files.draft(kept)?.items.map(\.id) == ["named"])
    }
}
