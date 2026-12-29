import Foundation
import Testing
import ZerosCore
@testable import Zeros

@MainActor struct AttachmentContinuationTests {
    @Test func thePhoneCanContinueAnUpload() throws {
        let bundle = Bundle.main
        let id = try #require(bundle.bundleIdentifier)
        let identifiers = bundle.object(forInfoDictionaryKey: "BGTaskSchedulerPermittedIdentifiers") as? [String]
        let modes = bundle.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String]
        #expect(identifiers?.contains(id + ".upload.*") == true)
        #expect(modes?.contains("processing") == true)
    }

    @Test func afterRelaunchOnlyTheVerifiedRemainderGoesUp() async throws {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let files = AttachmentFiles(directory: root)
        let chat = ChatCacheKey(environment: "alpha", accountID: "person", organizationID: "org",
                                workspaceID: "workspace", chatID: "chat")
        let size = AttachmentPolicy.pieceBytes + 3
        let item = ComposerItem(id: "one", kind: .file, name: "notes.txt", detail: "", mimeType: "text/plain",
                                size: size, file: "one", state: .waiting)
        try await files.write(Data(repeating: 42, count: size), as: "one", in: chat)
        let updates = AsyncStream<AttachmentUpdate>.makeStream()
        let uploads = AttachmentUploads(chat: chat, files: files, request: { op, params, _ in
            #expect(op == "attachment.write")
            #expect(params["base64"] == nil)
            #expect(params["uploadId"] == .string("one"))
            #expect(params["filename"] == .string("notes.txt"))
            #expect(params["totalBytes"] == .integer(Int64(size)))
            guard case .object(let resume) = params["resume"] else {
                Issue.record("A relaunch must probe before writing any bytes")
                throw AttachmentRequestError.offline
            }
            #expect(resume["sha256"] == .string("05786527e400ba6003e647b5098f2e7457bb3b5a18277ebb0508523fd338baaf"))
            if resume["probe"] == .bool(true) {
                return ["pending": true, "bytes": .integer(Int64(size - 3)), "mimeType": "text/plain",
                        "absolutePath": "", "relativePath": ""]
            }
            #expect(params["offset"] == .integer(Int64(size - 3)))
            #expect(resume["chunk"] == .string("Kioq"))
            return ["bytes": .integer(Int64(size)), "relativePath": "one/notes.txt",
                    "absolutePath": "/work/one/notes.txt", "mimeType": "text/plain"]
        }, sleep: { _ in }, updated: { updates.continuation.yield($0) })
        await uploads.add([item], fromDraft: true)
        var progress: [Int] = []
        for await update in updates.stream {
            if case .uploading(let sent) = update.state { progress.append(sent) }
            if case .uploaded = update.state { break }
            if update.waitsFor != nil || update.state == .failed { Issue.record("The upload stopped"); break }
        }
        #expect(progress.first == size - 3)
        #expect(progress.last == size)
    }
}
