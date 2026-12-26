import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// A workspace that answers from a script and remembers what it was asked.
nonisolated final class ScriptedWorkspace: WorkspaceRequests, @unchecked Sendable {
    struct Ask: Equatable { let op: String, params: [String: CloudJSONValue] }

    private let lock = NSLock()
    private var log: [Ask] = []
    private let answer: @Sendable (Ask) async throws -> CloudJSONValue

    init(_ answer: @escaping @Sendable (Ask) async throws -> CloudJSONValue) { self.answer = answer }

    var asks: [Ask] { lock.withLock { log } }
    var paths: [String] { asks.compactMap { $0.params["path"]?.text } }

    func request(_ op: String, _ params: [String: CloudJSONValue], timeout: Duration) async throws -> CloudJSONValue {
        let ask = Ask(op: op, params: params)
        lock.withLock { log.append(ask) }
        return try await answer(ask)
    }
}

nonisolated struct SessionFilesTests {
    private static let gone: CloudJSONValue = ["kind": "error", "bytes": 0, "error": "file no longer exists on disk"]

    /// The head of a PNG of this size, which is all the phone needs to know it.
    private static func png(_ width: UInt8, _ height: UInt8, more: Int = 0) -> Data {
        Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, width, 0, 0, 0, height]
             + [UInt8](repeating: 7, count: more))
    }

    // MARK: Places

    @Test func aPathIsBelowTheWorkspacesFolder() {
        let places = SessionFilePlaces(root: "/work/zeros")
        #expect(places.places(for: "./App/Row.swift") == [SessionFilePlace(path: "App/Row.swift")])
        #expect(places.places(for: "/work/zeros/App/Row.swift") == [SessionFilePlace(path: "App/Row.swift")])
        #expect(places.places(for: "file:///work/zeros/My%20file.md") == [SessionFilePlace(path: "My file.md")])
        for outside in ["/tmp/shot.png", "/work/zeros-2/a.md", "~/notes.md", "../a.md", "App/../../a.md", ""] {
            #expect(places.places(for: outside).isEmpty, "\(outside)")
        }
        #expect(SessionFilePlaces().places(for: "/work/zeros/a.md").isEmpty)
    }

    @Test func severalRepositoriesAreAskedByName() {
        let places = SessionFilePlaces(root: "/work", repositories: [.init(name: "acme/app", root: "/work/app"),
                                                                    .init(name: "acme/site", root: "/work/site")])
        #expect(places.places(for: "site/a/b.md") == [SessionFilePlace(path: "a/b.md", repository: "acme/site")])
        #expect(places.places(for: "/work/app/a.md") == [SessionFilePlace(path: "a.md", repository: "acme/app")])
        #expect(places.places(for: ".context/notes.md") == [SessionFilePlace(path: ".context/notes.md", project: true)])
        #expect(places.places(for: ".context/notes.md")[0].params == ["path": ".context/notes.md", "project": true])
        #expect(places.places(for: "site/a.md")[0].params == ["path": "a.md", "repository": "acme/site"])
    }

    @Test func anAttachmentIsLookedForWhereItsRecordCanBe() {
        let all = [".context/attachments/a1/one.png", ".context/local/attachments/a1/one.png", ".context/shared/attachments/a1/one.png",
                   ".context-graph/local/attachments/a1/one.png", ".context-graph/shared/attachments/a1/one.png"]
        let places = SessionFilePlaces()
        #expect(places.places(for: all[0], attachment: "a1").map(\.path) == all)
        #expect(places.places(for: all[2], attachment: "a1").map(\.path) == [all[2], all[0], all[1], all[3], all[4]])
        // An old chat's own folder, and any other file, are looked for only where they are said to be.
        #expect(places.places(for: ".context/attachments/chat-1/one.png", attachment: "a1").count == 1)
        #expect(places.places(for: "App/Row.swift", attachment: "a1").count == 1)
        #expect(places.places(for: ".context/local/attachments/a1/b/c.png").count == 1)
    }

    @Test func aFilesPageHasItsNameFolderAndLanguage() {
        let places = SessionFilePlaces(root: "/work/zeros")
        #expect(SessionFilePlaces.name(of: "App/Design/Row.swift") == "Row.swift")
        #expect(places.folder(of: "/work/zeros/App/Design/Row.swift") == "App/Design")
        #expect(places.folder(of: "README.md") == nil)
        #expect(places.folder(of: ".context/attachments/a1/spacing.md") == nil)
        #expect(SessionFilePlaces.language(of: "App/Row.SWIFT") == "swift")
        #expect(SessionFilePlaces.language(of: "docker/Dockerfile") == "dockerfile")
        #expect(SessionFilePlaces.language(of: ".gitignore") == ".gitignore")
    }

    @Test func aSizeIsAFewLetters() {
        #expect(SessionFilePlaces.size(4_096) == "4 KB")
        #expect(SessionFilePlaces.size(1_500_000) == "1.5 MB")
    }

    // MARK: Reading

    @Test func anAttachmentIsReadFromTheFirstPlaceThatHasIt() async throws {
        let workspace = ScriptedWorkspace { ask in
            ask.params["path"] == ".context/shared/attachments/a1/notes.md" ? ["kind": "text", "bytes": 2, "content": "hi"] : Self.gone
        }
        let reader = SessionFileReader(requests: workspace)
        #expect(try await reader.read(".context/attachments/a1/notes.md", attachment: "a1") == .text("hi"))
        #expect(workspace.paths.count == 3)
        #expect(workspace.asks.allSatisfy { $0.op == "file.read" && $0.params["streamMedia"] == true })
        await #expect(throws: SessionFileFailure.missing) { try await reader.read("gone.md") }
    }

    @Test func aPictureIsReadInPieces() async throws {
        let whole = Self.png(9, 9, more: SessionFileReader.piece * 2 + 100)
        let workspace = ScriptedWorkspace { ask in
            guard ask.op == "file.readRange" else {
                return ["kind": "image", "bytes": .integer(Int64(whole.count)), "media": ["mimeType": "image/png", "version": "1:2"]]
            }
            let offset = try #require(ask.params["offset"]?.integer), length = try #require(ask.params["length"]?.integer)
            #expect(ask.params["version"] == "1:2")
            let piece = whole[offset..<min(offset + length, whole.count)]
            return ["bytes": .integer(Int64(piece.count)), "base64": .string(piece.base64EncodedString())]
        }
        let reader = SessionFileReader(requests: workspace)
        #expect(try await reader.read("home.png") == .picture(whole, version: "1:2"))
        #expect(workspace.asks.count == 4)
        // The same version isn't sent again.
        #expect(try await reader.read("home.png", having: "1:2") == .unchanged)
        #expect(workspace.asks.count == 5)
    }

    @Test func aPictureThatChangesWhileItIsReadIsReadOnceMore() async throws {
        let picture = Self.png(9, 9), workspace = ScriptedWorkspace { [changes = Counter()] ask in
            guard ask.op == "file.readRange" else {
                return ["kind": "image", "bytes": .integer(Int64(picture.count)), "media": ["version": .string("v\(changes.value)")]]
            }
            if changes.next() == 1 { throw WorkspaceRequestFailure.refused(code: "FILE_CHANGED", message: "") }
            return ["base64": .string(picture.base64EncodedString())]
        }
        #expect(try await SessionFileReader(requests: workspace).read("home.png") == .picture(picture, version: "v1"))
        let restless = ScriptedWorkspace { ask in
            guard ask.op == "file.readRange" else { return ["kind": "image", "bytes": 9, "media": ["version": "v"]] }
            throw WorkspaceRequestFailure.refused(code: "FILE_CHANGED", message: "")
        }
        await #expect(throws: SessionFileFailure.noAnswer) { try await SessionFileReader(requests: restless).read("home.png") }
    }

    @Test func whatCantBeShownSaysWhy() async {
        func failure(_ answer: CloudJSONValue) async -> SessionFileFailure? {
            let reader = SessionFileReader(requests: ScriptedWorkspace { _ in answer })
            do { _ = try await reader.read("a") } catch { return error as? SessionFileFailure }
            return nil
        }
        #expect(await failure(["kind": "too-large", "bytes": 3_000_000]) == .tooLarge)
        #expect(await failure(["kind": "image", "bytes": 26_214_401, "media": ["version": "1"]]) == .tooLarge)
        #expect(await failure(["kind": "binary", "bytes": 12]) == .unknownKind)
        #expect(await failure(Self.gone) == .missing)
        #expect(await failure(["kind": "error", "bytes": 0, "error": "The file could not be read within this workspace."]) == .noAnswer)
        #expect(await failure("what") == .noAnswer)
        let outside = SessionFileReader(requests: ScriptedWorkspace { _ in Self.gone })
        await #expect(throws: SessionFileFailure.outside) { try await outside.read("/etc/hosts") }
    }

    @Test func aSleepingWorkspaceIsAskedOnlyOnce() async {
        let workspace = ScriptedWorkspace { _ in throw WorkspaceRequestFailure.asleep }
        let reader = SessionFileReader(requests: workspace)
        await #expect(throws: SessionFileFailure.asleep) { try await reader.read(".context/attachments/a1/one.png", attachment: "a1") }
        #expect(workspace.asks.count == 1)
    }

    @Test func aDrawingIsReadAsItsWords() async throws {
        let reader = SessionFileReader(requests: ScriptedWorkspace { _ in
            ["kind": "image", "bytes": 6, "dataUrl": .string("data:image/svg+xml;base64," + Data("<svg/>".utf8).base64EncodedString())]
        })
        #expect(try await reader.read("icon.svg") == .text("<svg/>"))
    }

    @Test func bytesAreReadFromAnAddress() {
        let png = Self.png(3, 4)
        #expect(SessionDataAddress("data:image/png;base64," + png.base64EncodedString()) == SessionDataAddress(data: png, type: "image/png"))
        #expect(SessionDataAddress(png.base64EncodedString())?.data == png)
        #expect(SessionDataAddress("data:image/svg+xml,%3Csvg/%3E")?.data == Data("<svg/>".utf8))
        #expect(SessionDataAddress("https://example.invalid/a.png") == nil)
        #expect(SessionDataAddress("") == nil)
        // The size is known from the first letters.
        for text in [png.base64EncodedString(), "data:image/png;base64," + Self.png(3, 4, more: 900).base64EncodedString()] {
            #expect(SessionDataAddress.beginning(of: text).flatMap(SessionPictureInk.pngSize) == CGSize(width: 3, height: 4))
        }
    }

    @Test func onlySafeAddressesOnTheWebAreAsked() {
        #expect(SessionWebPictures.allows(URL(string: "https://example.invalid/a.png")))
        #expect(!SessionWebPictures.allows(URL(string: "http://example.invalid/a.png")))
        #expect(!SessionWebPictures.allows(URL(string: "file:///etc/hosts")))
        #expect(!SessionWebPictures.allows(nil))
    }

    // MARK: One reader for everyone

    @MainActor @Test func aPictureIsReadOnceAndAskedForItsVersionLater() async throws {
        let picture = Self.png(9, 9), clock = Counter()
        let workspace = ScriptedWorkspace { ask in
            ask.op == "file.read" ? ["kind": "image", "bytes": .integer(Int64(picture.count)), "media": ["version": "1"]]
                : ["base64": .string(picture.base64EncodedString())]
        }
        let files = SessionFiles(requests: { workspace }, places: { SessionFilePlaces() },
                                 now: { Date(timeIntervalSince1970: Double(clock.value)) })
        let shot = SessionPicture(id: "p", name: "home.png", source: .path("home.png"))
        #expect(files.shape(of: shot) == nil)
        async let one = files.original(shot), two = files.original(shot)
        #expect(try await [one, two] == [picture, picture])
        #expect(workspace.asks.count == 2)
        #expect(files.shape(of: shot) == CGSize(width: 9, height: 9))
        _ = try await files.original(shot)
        #expect(workspace.asks.count == 2)
        for _ in 0..<31 { clock.next() }
        #expect(try await files.original(shot) == picture)
        #expect(workspace.asks.count == 3, "Only its version was asked for")
    }

    @MainActor @Test func aSleepingWorkspaceIsntAsked() async {
        let workspace = ScriptedWorkspace { _ in Self.gone }
        let files = SessionFiles(requests: { workspace }, places: { SessionFilePlaces() }, isAsleep: { true })
        await #expect(throws: SessionFileFailure.asleep) {
            try await files.picture(SessionPicture(id: "p", name: "home.png", source: .path("home.png")))
        }
        await #expect(throws: SessionFileFailure.asleep) { try await files.file("a.md") }
        #expect(workspace.asks.isEmpty)
    }

    // MARK: Copies for later

    @Test func smallCopiesGoWithTheAccount() async throws {
        let store = GRDBChatCache.inMemory()
        let workspace = OrganizationKey(account: FixtureTransport.account, organizationID: "org").workspace("w1")
        let shelf = SessionPictureShelf(journal: store, workspace: workspace), picture = Self.png(9, 9)
        await shelf.keep(picture, for: "path:home.png", version: "1", size: CGSize(width: 90, height: 60))
        // The next launch.
        let next = SessionPictureShelf(journal: store, workspace: workspace)
        #expect(await next.all()["path:home.png"]?.version == "1")
        #expect(await next.all()["path:home.png"]?.width == 90)
        #expect(await next.picture("path:home.png") == picture)
        #expect(await next.picture("path:other.png") == nil)
        #expect(await SessionPictureShelf(journal: store, workspace: OrganizationKey(account: FixtureTransport.account, organizationID: "org")
            .workspace("w2")).all().isEmpty)
        try await store.purge(workspace)
        #expect(await SessionPictureShelf(journal: store, workspace: workspace).picture("path:home.png") == nil)
    }

    @Test func thePictureUsedLongestAgoMakesRoom() {
        func entry(_ bytes: Int, _ at: Double) -> SessionPictureShelf.Entry {
            .init(version: nil, width: 1, height: 1, bytes: bytes, usedAt: Date(timeIntervalSince1970: at))
        }
        let half = SessionPictureShelf.mostBytes / 2
        #expect(SessionPictureShelf.over(["a": entry(half, 3), "b": entry(half, 1)]).isEmpty)
        #expect(SessionPictureShelf.over(["a": entry(half, 3), "b": entry(half, 1), "c": entry(half, 2)]) == ["b"])
        let many = Dictionary(uniqueKeysWithValues: (0..<42).map { ("\($0)", entry(1, Double($0))) })
        #expect(SessionPictureShelf.over(many) == ["0", "1"])
    }
}

nonisolated final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    var value: Int { lock.withLock { count } }
    @discardableResult func next() -> Int { lock.withLock { count += 1; return count } }
}
