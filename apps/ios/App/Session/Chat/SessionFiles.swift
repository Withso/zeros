import UIKit
import ZerosCore

/// The pictures and files of one workspace, as the chat shows them. It reads each picture once for everyone who asks,
/// keeps small ones in memory, and shows a copy from before while the workspace sleeps.
@MainActor
final class SessionFiles {
    /// How large a picture is needed, in pixels on its long side.
    enum Size: Int, CaseIterable, Sendable {
        /// Above your message: 92 points.
        case tile = 480
        /// As wide as the chat's text.
        case text = 1_290
        /// Over the whole screen, with room to zoom in.
        case whole = 4_096
    }

    enum Content: Equatable, Sendable {
        case text(String)
        case picture(SessionPicture)
    }

    /// What is known of a picture without reading it again.
    private struct Fact {
        /// Its size in pixels.
        var size: CGSize
        var version: String?
        /// When the workspace last said that it is still at this version. Nil: it comes from the shelf.
        var checkedAt: Date?
    }

    private let requests: () -> any WorkspaceRequests
    private let places: () -> SessionFilePlaces
    private let isAsleep: () -> Bool
    private let shelf: SessionPictureShelf?
    private let now: () -> Date
    private let ink = NSCache<NSString, UIImage>()
    /// Whole files, so a picture you saw in the chat opens at once.
    private let whole = NSCache<NSString, NSData>()
    private var facts: [String: Fact] = [:]
    private var loading: [String: Task<UIImage, any Error>] = [:]
    private var fetching: [String: Task<Data, any Error>] = [:]
    private let turns = SessionTurns(3)

    /// A file can change while the chat is open, so its version is asked for again after this long, as on the Mac.
    private static let fresh: TimeInterval = 30

    init(requests: @escaping () -> any WorkspaceRequests, places: @escaping () -> SessionFilePlaces,
         isAsleep: @escaping () -> Bool = { false }, shelf: SessionPictureShelf? = nil, now: @escaping () -> Date = { Date() }) {
        self.requests = requests
        self.places = places
        self.isAsleep = isAsleep
        self.shelf = shelf
        self.now = now
        ink.totalCostLimit = 96 << 20
        whole.totalCostLimit = 32 << 20
        guard let shelf else { return }
        // Read early: the sizes give a picture's place its shape before the picture is there.
        Task { [weak self] in
            for (key, entry) in await shelf.all() where self?.facts[key] == nil {
                self?.facts[key] = Fact(size: CGSize(width: entry.width, height: entry.height), version: entry.version)
            }
        }
    }

    /// The workspace's own, the same for each of its chats that is open.
    static func shared(by model: SessionModel) -> SessionFiles {
        // Another sign-in, or the organization opened anew, begins without anything of the one before.
        let key = Shared(workspace: model.workspace, generation: model.scope.generation)
        if let files = all[key]?.files { return files }
        let workspace = model.workspace, bridges = model.scope.chats.bridges, workspaces = model.workspaces
        let files = SessionFiles(requests: { bridges[workspace] }, places: { SessionFilePlaces(workspaces.document(workspace)) },
                                 isAsleep: { workspaces.document(workspace)?.state == .known(.stopped) },
                                 shelf: SessionPictureShelf(journal: model.scope.cache, workspace: workspace))
        all = all.filter { $0.value.files != nil }
        all[key] = Weak(files: files)
        return files
    }

    private struct Shared: Hashable { let workspace: ChatCacheKey.Workspace, generation: UUID }
    private struct Weak { weak var files: SessionFiles? }
    private static var all: [Shared: Weak] = [:]

    // MARK: Without waiting

    /// The picture if it is in memory, in this size or else in another.
    func known(_ picture: SessionPicture, _ size: Size = .text) -> UIImage? {
        let key = picture.key
        return ink.object(forKey: name(key, size)) ?? Size.allCases.lazy.compactMap { self.ink.object(forKey: self.name(key, $0)) }.first
    }

    /// Its size in pixels, if anything is known of it.
    func shape(of picture: SessionPicture) -> CGSize? {
        if let size = facts[picture.key]?.size { return size }
        guard case .data(let text) = picture.source, let start = SessionDataAddress.beginning(of: text) else { return nil }
        return SessionPictureInk.pngSize(start)
    }

    /// A small copy from an earlier look at it.
    func saved(_ picture: SessionPicture) async -> UIImage? {
        guard let data = await shelf?.picture(picture.key) else { return nil }
        return await SessionPictureInk.picture(data, longest: Size.text.rawValue)
    }

    // MARK: Reading

    /// The picture at a size. Throws a `SessionFileFailure`.
    func picture(_ picture: SessionPicture, _ size: Size = .text) async throws -> UIImage {
        let key = picture.key, name = name(key, size) as String
        if isFresh(picture), let image = ink.object(forKey: name as NSString) { return image }
        if let task = loading[name] { return try await task.value }
        // A task of its own: the row that asks can leave the screen, and others wait for the same picture.
        let task = Task { try await load(picture, size) }
        loading[name] = task
        defer { loading[name] = nil }
        return try await task.value
    }

    /// The whole file of a picture, to look at it closely and to share it.
    func original(_ picture: SessionPicture) async throws -> Data {
        let key = picture.key
        if isFresh(picture), let data = whole.object(forKey: key as NSString) { return data as Data }
        if let task = fetching[key] { return try await task.value }
        let task = Task { try await turns.take { try await self.fetch(picture) } }
        fetching[key] = task
        defer { fetching[key] = nil }
        return try await task.value
    }

    /// What a file's page shows. Throws a `SessionFileFailure`.
    func file(_ path: String, attachment: String? = nil) async throws -> Content {
        guard !isAsleep() else { throw SessionFileFailure.asleep }
        let picture = SessionPicture(id: attachment ?? path, name: SessionFilePlaces.name(of: path), source: .path(path))
        switch try await reader.read(path, attachment: attachment) {
        case .text(let text): return .text(text)
        case .picture(let data, let version):
            try await learn(picture, data, version: version)
            return .picture(picture)
        case .unchanged: throw SessionFileFailure.noAnswer
        }
    }

    /// A small picture that came with your message stands for the whole one until that is read.
    func thumbnail(_ text: String, of picture: SessionPicture) async -> UIImage? {
        if let image = known(picture, .tile) { return image }
        guard let address = SessionDataAddress(text),
              let image = await SessionPictureInk.picture(address.data, longest: Size.tile.rawValue) else { return nil }
        remember(image, picture.key, .tile)
        return image
    }

    // MARK: Inside

    private var reader: SessionFileReader { SessionFileReader(requests: requests(), places: places()) }

    private func name(_ key: String, _ size: Size) -> NSString { "\(key)\n\(facts[key]?.version ?? "")\n\(size.rawValue)" as NSString }

    /// Only a file of the workspace can change.
    private func isFresh(_ picture: SessionPicture) -> Bool {
        guard case .path = picture.source else { return true }
        if isAsleep() { return true }
        return facts[picture.key]?.checkedAt.map { now().timeIntervalSince($0) < Self.fresh } ?? false
    }

    private func remember(_ image: UIImage, _ key: String, _ size: Size) {
        ink.setObject(image, forKey: name(key, size), cost: Int(image.size.width * image.size.height * image.scale * image.scale) * 4)
    }

    private func load(_ picture: SessionPicture, _ size: Size) async throws -> UIImage {
        let key = picture.key
        if size != .whole, whole.object(forKey: key as NSString) == nil, let image = try await unchanged(picture, size) {
            remember(image, key, size)
            return image
        }
        let data = try await original(picture)
        // The size a moment ago, and the same version: nothing to draw again.
        if let image = ink.object(forKey: name(key, size)) { return image }
        guard let image = await SessionPictureInk.picture(data, longest: size.rawValue) else { throw SessionFileFailure.unknownKind }
        remember(image, key, size)
        if size != .whole { await shelve(image, picture, size) }
        return image
    }

    /// The small copy from before, if the picture is still the same: then it isn't read again.
    private func unchanged(_ picture: SessionPicture, _ size: Size) async throws -> UIImage? {
        let key = picture.key
        guard let fact = facts[key], let image = await saved(picture) else { return nil }
        // The copy of a tile is too coarse for the chat.
        let wanted = min(CGFloat(size.rawValue), max(fact.size.width, fact.size.height))
        guard max(image.size.width, image.size.height) >= wanted * 0.9 else { return nil }
        switch picture.source {
        case .data: return nil
        case .web: return image
        case .path(let path):
            guard !isAsleep(), let version = fact.version else { return nil }
            switch try await turns.take({ try await self.reader.read(path, attachment: picture.id, having: version) }) {
            case .unchanged:
                facts[key]?.checkedAt = now()
                return image
            case .picture(let data, let version):
                try await learn(picture, data, version: version)
                return nil
            case .text: throw SessionFileFailure.unknownKind
            }
        }
    }

    private func fetch(_ picture: SessionPicture) async throws -> Data {
        let key = picture.key
        switch picture.source {
        case .data(let text):
            guard let address = await Self.unpack(text) else { throw SessionFileFailure.unknownKind }
            try await learn(picture, address.data, version: nil)
            return address.data
        case .web(let url):
            let data = try await SessionWebPictures.read(url)
            try await learn(picture, data, version: nil)
            return data
        case .path(let path):
            guard !isAsleep() else { throw SessionFileFailure.asleep }
            let held = whole.object(forKey: key as NSString)
            switch try await reader.read(path, attachment: picture.id, having: held == nil ? nil : facts[key]?.version) {
            case .unchanged:
                guard let held else { throw SessionFileFailure.noAnswer }
                facts[key]?.checkedAt = now()
                return held as Data
            case .picture(let data, let version):
                try await learn(picture, data, version: version)
                return data
            case .text: throw SessionFileFailure.unknownKind
            }
        }
    }

    @concurrent nonisolated private static func unpack(_ text: String) async -> SessionDataAddress? { SessionDataAddress(text) }

    private func learn(_ picture: SessionPicture, _ data: Data, version: String?) async throws {
        guard let size = await Self.measure(data) else { throw SessionFileFailure.unknownKind }
        facts[picture.key] = Fact(size: size, version: version, checkedAt: now())
        whole.setObject(data as NSData, forKey: picture.key as NSString, cost: data.count)
    }

    @concurrent nonisolated private static func measure(_ data: Data) async -> CGSize? { SessionPictureInk.size(of: data) }

    /// Pictures that are written in the message itself are kept with the chat already.
    private func shelve(_ image: UIImage, _ picture: SessionPicture, _ size: Size) async {
        if case .data = picture.source { return }
        guard let shelf, let fact = facts[picture.key] else { return }
        // A tile's copy is smaller than the chat's, and doesn't take its place.
        if size == .tile, let kept = await shelf.all()[picture.key], kept.version == fact.version { return }
        guard let file = await SessionPictureInk.file(image) else { return }
        await shelf.keep(file, for: picture.key, version: fact.version, size: fact.size)
    }
}

nonisolated extension SessionPicture {
    /// The same for the same picture, wherever it stands.
    var key: String {
        switch source {
        case .path(let path): "path:" + path
        case .web(let url): "web:" + url.absoluteString
        // Its bytes can be millions of letters: the length and the end tell two of one message apart.
        case .data(let text): "data:\(id):\(text.utf8.count):\(text.suffix(24))"
        }
    }

    /// A drawing in words, which only its own page can show.
    var isDrawing: Bool {
        switch source {
        case .path(let path): SessionFileReader.isDrawing(path)
        case .web(let url): url.pathExtension.lowercased() == "svg"
        case .data(let text): text.hasPrefix("data:image/svg")
        }
    }
}

/// Lets a few work at a time; the others wait for their turn. A chat with many pictures would fill the connection.
@MainActor
final class SessionTurns {
    private var free: Int
    private var waiting: [CheckedContinuation<Void, Never>] = []

    init(_ most: Int) { free = most }

    func take<Value: Sendable>(_ work: @MainActor () async throws -> Value) async throws -> Value {
        if free > 0 { free -= 1 } else { await withCheckedContinuation { waiting.append($0) } }
        defer { if waiting.isEmpty { free += 1 } else { waiting.removeFirst().resume() } }
        return try await work()
    }
}
