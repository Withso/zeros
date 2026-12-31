import Foundation
import Testing
@testable import ZerosCore

struct NewSessionFilesTests {
    @Test func organizationFilesSurviveSweepButNotLossOfAccess() async throws {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let account = ChatCacheKey.Account(environment: "fixture", accountID: "account")
        let files = GRDBChatCache(directory: root).attachments
        let bytes = Data("draft".utf8)
        try await files.saveNewSessionFile(bytes, id: "photo", account: account, organizationID: "Org")
        try await files.sweep(account, before: .distantFuture)
        let again = GRDBChatCache(directory: root).attachments
        #expect(try await again.newSessionFile("photo", account: account, organizationID: "org") == bytes)
        await #expect(throws: AttachmentFilesError.self) {
            try await again.newSessionFile("photo", account: account, organizationID: "other")
        }
        await #expect(throws: AttachmentFilesError.self) {
            try await again.saveNewSessionFile(bytes, id: "../bad", account: account, organizationID: "Org")
        }
        try await again.purgeOrganizations(of: account, keeping: [])
        await #expect(throws: ChatCacheError.self) {
            try await again.saveNewSessionFile(bytes, id: "late", account: account, organizationID: "Org")
        }
        try await again.purgeOrganizations(of: account, keeping: ["org"])
        await #expect(throws: AttachmentFilesError.self) {
            try await again.newSessionFile("photo", account: account, organizationID: "Org")
        }
    }
}
