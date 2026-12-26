import CryptoKit
import Foundation
import ZerosCore

/// Small copies of a workspace's pictures, so they show at once in the next launch and while the workspace sleeps. They
/// lie in the account's own store beside Home's saved copy: signing out, and losing the organization or the workspace,
/// erase them there without any step of their own.
actor SessionPictureShelf {
    struct Entry: Codable, Equatable, Sendable {
        /// The file's version when it was read. A picture that is still at it needn't be read again.
        var version: String?
        /// The whole picture's size, in pixels.
        var width: Double
        var height: Double
        var bytes: Int
        var usedAt: Date
    }

    /// For one workspace. The picture used longest ago goes first.
    static let mostPictures = 40, mostBytes = 6 << 20, mostBytesEach = 800 << 10

    private let journal: any SavedReadJournal
    private let account: ChatCacheKey.Account
    private let scope: SavedReadScope
    private let now: @Sendable () -> Date
    private var entries: [String: Entry]?

    private static let list = "pictures"
    private static func name(_ key: String) -> String {
        "picture." + SHA256.hash(data: Data(key.utf8)).prefix(16).map { String(format: "%02x", $0) }.joined()
    }

    init(journal: any SavedReadJournal, workspace: ChatCacheKey.Workspace, now: @escaping @Sendable () -> Date = { Date() }) {
        self.journal = journal
        self.now = now
        account = workspace.account
        scope = .workspace(organizationID: workspace.organizationID, workspaceID: workspace.workspaceID)
    }

    /// What is kept, by the picture's key.
    func all() async -> [String: Entry] {
        if let entries { return entries }
        let read = try? await journal.savedRead(Self.list, in: scope, of: account)
        // Someone else read it meanwhile, and may have added to it.
        if let entries { return entries }
        let kept = read.flatMap { try? JSONDecoder().decode([String: Entry].self, from: $0.value) } ?? [:]
        entries = kept
        return kept
    }

    func picture(_ key: String) async -> Data? {
        guard await all()[key] != nil else { return nil }
        let read = try? await journal.savedRead(Self.name(key), in: scope, of: account)
        if read != nil { entries?[key]?.usedAt = now() }
        return read?.value
    }

    func keep(_ picture: Data, for key: String, version: String?, size: CGSize) async {
        guard picture.count <= Self.mostBytesEach else { return }
        var kept = await all()
        kept[key] = Entry(version: version, width: size.width, height: size.height, bytes: picture.count, usedAt: now())
        let gone = Self.over(kept)
        for key in gone { kept[key] = nil }
        entries = kept
        guard let list = try? JSONEncoder().encode(kept) else { return }
        let changes = [SavedReadChange(Self.list, in: scope, value: list), SavedReadChange(Self.name(key), in: scope, value: picture)]
        try? await journal.save(changes + gone.map { SavedReadChange(Self.name($0), in: scope, value: nil) }, of: account, at: now())
    }

    /// The ones there is no more room for.
    static func over(_ entries: [String: Entry]) -> [String] {
        var bytes = entries.values.reduce(0) { $0 + $1.bytes }, count = entries.count, gone: [String] = []
        for (key, entry) in entries.sorted(by: { ($0.value.usedAt, $0.key) < ($1.value.usedAt, $1.key) }) {
            guard count > mostPictures || bytes > mostBytes else { break }
            gone.append(key)
            count -= 1
            bytes -= entry.bytes
        }
        return gone
    }
}
