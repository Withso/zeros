import CryptoKit
import Foundation

public enum AttachmentFilesError: Error, Sendable, Equatable {
    /// Nothing lies there, or only a link.
    case notFound
    /// A folder, or anything else that isn't one file.
    case notAFile
    case tooLarge
    /// This iPhone couldn't read or keep it: no room left, for one.
    case failed
}

/// A file opened once for reading. It is checked and read through that one descriptor, without following a link, so it
/// can't be swapped between the check and the read. A read names its own place, so several can share it.
public final class AttachmentFile: Sendable {
    public let size: Int
    fileprivate let descriptor: Int32

    private init(descriptor: Int32, size: Int) {
        self.descriptor = descriptor
        self.size = size
    }

    public convenience init(_ url: URL) throws {
        let descriptor = open(url.path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
        guard descriptor >= 0 else {
            throw [ENOENT, ELOOP, ENOTDIR].contains(errno) ? AttachmentFilesError.notFound : .failed
        }
        var info = stat()
        guard fstat(descriptor, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG else {
            close(descriptor)
            throw AttachmentFilesError.notAFile
        }
        self.init(descriptor: descriptor, size: Int(info.st_size))
    }

    deinit { close(descriptor) }

    /// Read from the same descriptor as the upload, a piece at a time, off the uploads actor.
    func sha256() async throws -> String {
        var hash = SHA256()
        var offset = 0
        while offset < size {
            try Task.checkCancellation()
            let data = try read(at: offset, count: min(AttachmentPolicy.pieceBytes, size - offset))
            guard !data.isEmpty else { throw AttachmentFilesError.failed }
            hash.update(data: data)
            offset += data.count
        }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }

    /// `count` bytes from `offset`; fewer only where the file ends.
    public func read(at offset: Int, count: Int) throws -> Data {
        guard count > 0 else { return Data() }
        var piece = Data(count: count)
        let read = try piece.withUnsafeMutableBytes { buffer in
            guard let start = buffer.baseAddress else { return 0 }
            var read = 0
            while read < count {
                let got = pread(descriptor, start + read, count - read, off_t(offset + read))
                if got < 0, errno == EINTR { continue }
                guard got >= 0 else { throw AttachmentFilesError.failed }
                guard got > 0 else { break }
                read += got
            }
            return read
        }
        return read == count ? piece : piece.prefix(read)
    }
}

/// The composer's own folder on this iPhone: a copy of everything you bring with a message until it is sent, and what
/// each chat's message says so far. It never goes into a backup. Each chat has a folder of its own, and a file in it is
/// named by its item's id: the name you see never becomes a path. Access that ended is fenced as in the chat cache, so
/// a late copy or save can't put anything back.
public actor AttachmentFiles {
    static let draftName = "draft.json"

    private let directory: URL
    private var purgedAccounts = Set<ChatCacheKey.Account>()
    private var purgedWorkspaces = Set<URL>()
    /// The folders of the organizations in each account's last complete membership list.
    private var members: [ChatCacheKey.Account: Set<URL>] = [:]

    public init() {
        self.init(directory: URL.applicationSupportDirectory.appending(path: "Composer", directoryHint: .isDirectory))
    }

    public init(directory: URL) { self.directory = directory }

    /// Copies a picked file in and says how large it is. Where the system can, the copy shares the original's blocks,
    /// so a long video takes no time and no room; elsewhere it goes over a piece at a time. The file is there whole or
    /// not at all.
    @discardableResult
    public func copy(_ source: URL, as id: String, in chat: ChatCacheKey,
                     limit: Int = AttachmentPolicy.maxBytes) throws -> Int {
        try copy(AttachmentFile(source), as: id, in: chat, limit: limit)
    }

    /// Photos can remove its temporary URL before the phone has room to make the chat's copy.
    @discardableResult
    public func copy(_ source: AttachmentFile, as id: String, in chat: ChatCacheKey,
                     limit: Int = AttachmentPolicy.maxBytes) throws -> Int {
        guard source.size <= limit else { throw AttachmentFilesError.tooLarge }
        try place(id, in: chat) { try Self.write(source, to: $0) }
        return source.size
    }

    private static func write(_ source: AttachmentFile, to copy: URL) throws {
        #if canImport(Darwin)
        if Self.clone(source, to: copy) { return }
        #endif
        let writing = try Self.create(copy)
        var offset = 0
        while offset < source.size {
            let piece = try source.read(at: offset, count: min(AttachmentPolicy.pieceBytes, source.size - offset))
            guard !piece.isEmpty else { throw AttachmentFilesError.failed }
            try writing.write(contentsOf: piece)
            offset += piece.count
        }
    }

    /// Keeps bytes the app made itself: a photo from the camera, a long pasted text.
    public func write(_ data: Data, as id: String, in chat: ChatCacheKey) throws {
        try place(id, in: chat) { try Self.create($0).write(contentsOf: data) }
    }

    public func open(_ name: String, in chat: ChatCacheKey) throws -> AttachmentFile {
        try AttachmentFile(existing(name, in: chat))
    }

    /// Where a file lies, for a thumbnail or a preview; nil for a name that isn't an id.
    public nonisolated func url(_ name: String, in chat: ChatCacheKey) -> URL? {
        Self.isID(name) ? folder(chat).appending(path: name) : nil
    }

    /// The workspace only needs the Markdown. Keep its source here for reopening a tile
    /// and for recovering a queued attachment, which comes back with just its id.
    public struct Review: Codable, Sendable {
        public let comment: ReviewComment
        public let reference: ReviewComment.Reference
        let label: String?
        let detail: String
    }

    public func saveReview(_ comment: ReviewComment, item: ComposerItem, in chat: ChatCacheKey) throws {
        guard Self.isID(item.id), let reference = item.review else { throw AttachmentFilesError.failed }
        let review = Review(comment: comment, reference: reference, label: item.label, detail: item.detail)
        try put(item.id + ".review", in: chat) { url in
            try Self.create(url).write(contentsOf: JSONEncoder().encode(review))
        }
    }

    public func review(_ id: String, in chat: ChatCacheKey) -> Review? {
        guard let file = try? existing(id, in: chat) else { return nil }
        let url = file.appendingPathExtension("review")
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(Review.self, from: data)
    }

    /// A queued prompt carries the attachment ID, not the local source of its tile.
    public func saveSource(_ item: ComposerItem, in chat: ChatCacheKey) throws {
        guard Self.isID(item.id) else { throw AttachmentFilesError.failed }
        try put(item.id + ".source", in: chat) { url in
            try Self.create(url).write(contentsOf: JSONEncoder().encode(item))
        }
    }

    public func restoringSources(_ items: [ComposerItem], in chat: ChatCacheKey) -> [ComposerItem] {
        items.map { item in
            if item.kind == .comment, let saved = review(item.id, in: chat) {
                var copy = ComposerItem(id: item.id, kind: .comment, name: item.name, label: saved.label, detail: saved.detail,
                                        mimeType: item.mimeType, size: item.size, file: item.file, group: item.group, state: item.state)
                copy.review = saved.reference
                return copy
            }
            guard item.kind == .quote || item.kind == .comment,
                  let file = try? existing(item.id, in: chat),
                  let data = try? Data(contentsOf: file.appendingPathExtension("source")),
                  var saved = try? JSONDecoder().decode(ComposerItem.self, from: data),
                  saved.id == item.id, saved.kind == item.kind, saved.name == item.name else { return item }
            saved.state = item.state
            saved.group = item.group
            saved.file = item.file
            return saved
        }
    }

    public func delete(_ name: String, in chat: ChatCacheKey) throws {
        try Self.remove(existing(name, in: chat))
    }

    /// The files a chat has here.
    func names(in chat: ChatCacheKey) throws -> Set<String> {
        try admit(chat.workspace)
        return Set(try Self.contents(folder(chat)).map(\.lastPathComponent).filter(Self.isID))
    }

    /// Erases what no saved draft names: what an earlier launch copied and never kept. `others` are files something
    /// else still needs, such as a message waiting to be sent. Anything put here since `date`, the start of this
    /// launch, stays, because its draft may not be saved yet, and so does a chat whose draft can't be read.
    public func sweep(_ account: ChatCacheKey.Account, keeping others: Set<String> = [], before date: Date) throws {
        for folder in try chatFolders(of: account) {
            let draft: ComposerDraft?
            do { draft = try savedDraft(in: folder)?.draft } catch { continue }
            let kept = Set(draft?.items.compactMap(\.file) ?? []).union(others)
            for file in try Self.contents(folder) where !kept.contains(file.lastPathComponent) {
                if file.pathExtension == "source" || file.pathExtension == "review",
                   kept.contains(file.deletingPathExtension().lastPathComponent) { continue }
                guard file.lastPathComponent != Self.draftName, let placed = Self.placed(file),
                      placed < date else { continue }
                try? Self.remove(file)
            }
        }
    }

    // MARK: Access

    /// Access to the workspace ended. Until `activate` confirms it again nothing can be put back.
    public func purge(_ scope: ChatCacheKey.Workspace) throws {
        purgedWorkspaces.insert(folder(scope))
        try Self.remove(folder(scope))
    }

    public func activate(_ scope: ChatCacheKey.Workspace) { purgedWorkspaces.remove(folder(scope)) }

    /// Erases every organization of the account except these, its complete membership list, and refuses the others
    /// until a later list names them.
    public func purgeOrganizations(of account: ChatCacheKey.Account, keeping organizationIDs: Set<String>) throws {
        let kept = Set(organizationIDs.map { folder(account, organizationID: $0) })
        members[account] = kept
        let names = Set(kept.map(\.lastPathComponent))
        for organization in try Self.contents(folder(account)) where !names.contains(organization.lastPathComponent) {
            try Self.remove(organization)
        }
    }

    /// Sign-out: refused until sign-in activates the account.
    public func purge(_ scope: ChatCacheKey.Account) throws {
        purgedAccounts.insert(scope)
        members[scope] = nil
        try Self.remove(folder(scope))
    }

    public func activate(_ account: ChatCacheKey.Account) throws {
        guard purgedAccounts.contains(account) else { return }
        // A sign-out that couldn't erase everything finishes first.
        try Self.remove(folder(account))
        purgedAccounts.remove(account)
    }

    private func admit(_ account: ChatCacheKey.Account) throws {
        guard !purgedAccounts.contains(account) else { throw ChatCacheError.accountPurged }
    }

    func admit(_ workspace: ChatCacheKey.Workspace) throws {
        try admit(workspace.account)
        let organization = folder(workspace.account, organizationID: workspace.organizationID)
        guard !purgedWorkspaces.contains(folder(workspace)),
              members[workspace.account]?.contains(organization) ?? true else { throw ChatCacheError.workspacePurged }
    }

    /// Before the rename only the workspace reads the opening. After it, SavedDraft reads the
    /// chat and draft fields at the destination. A failed rename leaves the opening intact.
    private struct Opening: Codable {
        let opening: Data
        var chat: ChatCacheKey?
        var draft: ComposerDraft?
    }

    private func openingURL(_ workspace: ChatCacheKey.Workspace) -> URL {
        folder(workspace).appending(path: "opening.json")
    }

    public func opening(_ workspace: ChatCacheKey.Workspace) throws -> Data? {
        try admit(workspace)
        do {
            let file = try AttachmentFile(openingURL(workspace))
            return try JSONDecoder().decode(Opening.self, from: file.read(at: 0, count: file.size)).opening
        } catch AttachmentFilesError.notFound { return nil }
    }

    public func saveOpening(_ data: Data?, in workspace: ChatCacheKey.Workspace) throws {
        try admit(workspace)
        let url = openingURL(workspace)
        guard let data else { return try Self.remove(url) }
        try prepare(folder(workspace), of: workspace.account)
        try JSONEncoder().encode(Opening(opening: data)).write(to: url, options: .atomic)
    }

    public func moveOpening(_ data: Data, draft: ComposerDraft, to chat: ChatCacheKey) throws {
        guard try opening(chat.workspace) == data else { throw AttachmentFilesError.failed }
        try prepare(folder(chat), of: chat.workspace.account)
        let source = openingURL(chat.workspace), target = folder(chat).appending(path: Self.draftName)
        let prepared = Opening(opening: data, chat: chat, draft: draft)
        try JSONEncoder().encode(prepared).write(to: source, options: .atomic)
        guard rename(source.path, target.path) == 0 else { throw AttachmentFilesError.failed }
    }

    // New sessions have no workspace or chat yet. The extension keeps these files out of chat enumeration.
    private func newSessionFolder(_ account: ChatCacheKey.Account, _ organizationID: String) throws -> URL {
        try admit(account)
        let organization = folder(account, organizationID: organizationID)
        guard members[account]?.contains(organization) ?? true else { throw ChatCacheError.workspacePurged }
        return organization.appending(path: "new-session", directoryHint: .isDirectory)
    }

    public func prepareNewSessionStops(account: ChatCacheKey.Account, organizationID: String) throws {
        try prepare(newSessionFolder(account, organizationID), of: account)
    }

    // No directory creation here. A late tap cannot recreate a purged account.
    private nonisolated func stopURL(account: ChatCacheKey.Account, organizationID: String) -> URL {
        folder(account, organizationID: organizationID).appending(path: "new-session", directoryHint: .isDirectory)
            .appending(path: "pending.stop")
    }

    public nonisolated func recordStop(_ value: Data, account: ChatCacheKey.Account, organizationID: String) throws {
        try value.write(to: stopURL(account: account, organizationID: organizationID), options: .atomic)
    }

    public func recordedStop(account: ChatCacheKey.Account, organizationID: String) throws -> Data? {
        _ = try newSessionFolder(account, organizationID)
        do { return try Data(contentsOf: stopURL(account: account, organizationID: organizationID)) }
        catch CocoaError.fileReadNoSuchFile { return nil }
    }

    public nonisolated func retireStop(account: ChatCacheKey.Account, organizationID: String) throws {
        try Self.remove(stopURL(account: account, organizationID: organizationID))
    }

    public func saveSharedFile(_ source: AttachmentFile, id: String, account: ChatCacheKey.Account,
                               organizationID: String) throws {
        guard Self.isID(id), source.size <= AttachmentPolicy.maxBytes else { throw AttachmentFilesError.failed }
        let folder = try newSessionFolder(account, organizationID)
        try prepare(folder, of: account)
        let part = folder.appending(path: UUID().uuidString + ".part")
        defer { unlink(part.path) }
        try Self.write(source, to: part)
        guard rename(part.path, folder.appending(path: id + ".tile").path) == 0 else { throw Self.writeError() }
    }

    public func stageSharedFile(_ item: ComposerItem, in chat: ChatCacheKey) throws {
        guard Self.isID(item.id) else { throw AttachmentFilesError.failed }
        let folder = try newSessionFolder(chat.workspace.account, chat.workspace.organizationID)
        let source = try AttachmentFile(folder.appending(path: item.id + ".tile"))
        guard source.size == item.size else { throw AttachmentFilesError.failed }
        try copy(source, as: item.id, in: chat)
    }

    public func saveNewSessionFile(_ bytes: Data, id: String, account: ChatCacheKey.Account,
                                   organizationID: String) throws {
        guard Self.isID(id) else { throw AttachmentFilesError.failed }
        let folder = try newSessionFolder(account, organizationID)
        try prepare(folder, of: account)
        try bytes.write(to: folder.appending(path: id + ".tile"), options: .atomic)
    }

    public func newSessionFile(_ id: String, account: ChatCacheKey.Account, organizationID: String) throws -> Data {
        guard Self.isID(id) else { throw AttachmentFilesError.failed }
        let folder = try newSessionFolder(account, organizationID)
        let file = try AttachmentFile(folder.appending(path: id + ".tile"))
        guard file.size <= AttachmentPolicy.maxBytes else { throw AttachmentFilesError.tooLarge }
        return try file.read(at: 0, count: file.size)
    }

    public func pruneNewSessionFiles(keeping ids: Set<String>, account: ChatCacheKey.Account,
                                     organizationID: String) throws {
        let folder = try newSessionFolder(account, organizationID)
        for url in try Self.contents(folder) {
            if url.pathExtension == "part" ||
                (url.pathExtension == "tile" && !ids.contains(url.deletingPathExtension().lastPathComponent)) {
                try Self.remove(url)
            }
        }
    }

    /// Read and write in one turn on the file owner, preserving later typing and other files.
    public func finishFirstUpload(_ upload: WaitingUpload, in chat: ChatCacheKey) throws {
        let ids = Set(upload.items.map(\.id))
        guard var field = try draft(chat), field.items.contains(where: { ids.contains($0.id) }) else { return }
        field.items.removeAll { ids.contains($0.id) }
        field.text = field.text.behind(upload.text) ?? field.text
        try save(field, for: chat)
    }

    // MARK: Folders

    // Account, organization, workspace and chat, one inside the other. Ids are hashed: a server's id never becomes a
    // path. An organization's and a workspace's match in any letter case, as everywhere else.
    private nonisolated func folder(_ account: ChatCacheKey.Account) -> URL {
        directory.appending(path: Self.hash([account.environment, account.accountID]), directoryHint: .isDirectory)
    }

    private nonisolated func folder(_ account: ChatCacheKey.Account, organizationID: String) -> URL {
        folder(account).appending(path: Self.hash([organizationID.lowercased()]), directoryHint: .isDirectory)
    }

    private nonisolated func folder(_ workspace: ChatCacheKey.Workspace) -> URL {
        folder(workspace.account, organizationID: workspace.organizationID)
            .appending(path: Self.hash([workspace.workspaceID.lowercased()]), directoryHint: .isDirectory)
    }

    nonisolated func folder(_ chat: ChatCacheKey) -> URL {
        folder(chat.workspace).appending(path: Self.hash([chat.chatID]), directoryHint: .isDirectory)
    }

    func chatFolders(of account: ChatCacheKey.Account) throws -> [URL] {
        try admit(account)
        return try Self.contents(folder(account)).flatMap(Self.contents).flatMap(Self.contents)
            .filter { $0.pathExtension.isEmpty }
    }

    private static func hash(_ parts: [String]) -> String {
        // Hashed as a list, not joined, so two different ids can't name the same folder.
        let bytes = Data(parts.map { "\($0.utf8.count):\($0)" }.joined().utf8)
        return SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    }

    static func contents(_ folder: URL) throws -> [URL] {
        do {
            return try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
        } catch CocoaError.fileReadNoSuchFile {
            return []
        }
    }

    /// An item's id, as the workspace takes it too.
    static func isID(_ name: String) -> Bool {
        (1...128).contains(name.utf8.count) && name.utf8.allSatisfy { byte in
            switch byte {
            case UInt8(ascii: "a")...UInt8(ascii: "z"), UInt8(ascii: "A")...UInt8(ascii: "Z"),
                 UInt8(ascii: "0")...UInt8(ascii: "9"), UInt8(ascii: "_"), UInt8(ascii: "-"): true
            default: false
            }
        }
    }

    // MARK: Files

    private func existing(_ name: String, in chat: ChatCacheKey) throws -> URL {
        try admit(chat.workspace)
        guard let url = url(name, in: chat) else { throw AttachmentFilesError.notFound }
        return url
    }

    private func place(_ id: String, in chat: ChatCacheKey, _ fill: (URL) throws -> Void) throws {
        guard Self.isID(id) else { throw AttachmentFilesError.failed }
        try put(id, in: chat, fill)
    }

    /// Fills a file under a name no id can have, then gives it its own, so a copy that was cut short never counts.
    func put(_ name: String, in chat: ChatCacheKey, _ fill: (URL) throws -> Void) throws {
        try admit(chat.workspace)
        let folder = folder(chat)
        try prepare(folder, of: chat.workspace.account)
        let part = folder.appending(path: name + "." + UUID().uuidString)
        do {
            try fill(part)
            guard rename(part.path, folder.appending(path: name).path) == 0 else { throw Self.writeError() }
        } catch {
            unlink(part.path)
            if GRDBChatCache.storageFailure(error) { throw error }
            throw error is AttachmentFilesError ? error : AttachmentFilesError.failed
        }
    }

    private func prepare(_ folder: URL, of account: ChatCacheKey.Account) throws {
        guard !FileManager.default.fileExists(atPath: folder.path) else { return }
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true,
                                                attributes: Self.protection)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var top = self.folder(account)
        try top.setResourceValues(values)
    }

    /// Readable from the first unlock on, so an upload goes on while the iPhone is locked. New files take it from their
    /// folder.
    private static var protection: [FileAttributeKey: Any] {
        #if os(iOS)
        [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
        #else
        [:]
        #endif
    }

    private static func writeError() -> Error {
        let error = POSIXError(POSIXErrorCode(rawValue: errno) ?? .EINVAL)
        return GRDBChatCache.storageFailure(error) ? error : AttachmentFilesError.failed
    }

    static func create(_ url: URL) throws -> FileHandle {
        let descriptor = newFile(url)
        guard descriptor >= 0 else { throw writeError() }
        return FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    }

    #if canImport(Darwin)
    /// False when it has to be copied: the system can't clone it, it grew since it was checked, or it can't take our
    /// protection. A clone keeps the original's, which could leave it unreadable while the iPhone is locked.
    private static func clone(_ source: AttachmentFile, to url: URL) -> Bool {
        guard fclonefileat(source.descriptor, AT_FDCWD, url.path, 0) == 0 else { return false }
        do {
            try FileManager.default.setAttributes(protection, ofItemAtPath: url.path)
            if try AttachmentFile(url).size == source.size { return true }
        } catch {
            // Copied instead.
        }
        unlink(url.path)
        return false
    }
    #endif

    static func remove(_ url: URL) throws {
        do {
            try FileManager.default.removeItem(at: url)
        } catch CocoaError.fileNoSuchFile {
            // Gone already.
        }
    }

    /// When the file came here. A copy can keep its original's own dates, so this is when its name was given.
    private static func placed(_ url: URL) -> Date? {
        var info = stat()
        guard lstat(url.path, &info) == 0 else { return nil }
        #if canImport(Darwin)
        let time = info.st_ctimespec
        #else
        let time = info.st_ctim
        #endif
        return Date(timeIntervalSince1970: TimeInterval(time.tv_sec) + TimeInterval(time.tv_nsec) / 1_000_000_000)
    }
}

/// Outside the actor, whose own `open` would hide the system's.
private func newFile(_ url: URL) -> Int32 {
    open(url.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
}
