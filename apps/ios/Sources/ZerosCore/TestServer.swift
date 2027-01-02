#if DEBUG
import Foundation

/// -zeros-test-server <address>: one server on this Mac answers for every host the account, its reads and its live
/// connections name. The app still names the real hosts, so each of its checks on a host stays as it is.
public struct TestServer: Sendable {
    public static let argument = "-zeros-test-server"
    /// Who signs in: the code the sign-in page would bring back, for the server to tell people apart by.
    public static let codeArgument = "-zeros-test-code"

    public static let current: TestServer? = {
        let arguments = ProcessInfo.processInfo.arguments
        guard arguments.contains(argument) else { return nil }
        // Going on without it would send a test to the real servers.
        guard let server = TestServer(arguments: arguments) else {
            preconditionFailure("\(argument) takes an https address on this Mac, such as https://127.0.0.1:8443")
        }
        return server
    }()

    let address: URLComponents
    public let code: String

    public init?(arguments: [String]) {
        func value(_ name: String) -> String? {
            arguments.firstIndex(of: name).flatMap { arguments.indices.contains($0 + 1) ? arguments[$0 + 1] : nil }
        }
        guard let raw = value(Self.argument), let address = URLComponents(string: raw), address.scheme == "https",
              let host = address.host, ["127.0.0.1", "localhost"].contains(host), address.user == nil, address.password == nil,
              ["", "/"].contains(address.path), address.query == nil, address.fragment == nil else { return nil }
        self.address = address
        code = value(Self.codeArgument) ?? "test"
    }

    /// The same request to this server. X-Forwarded-Host tells it which host was meant.
    public func reroute(_ request: URLRequest) -> URLRequest {
        guard let url = request.url, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return request }
        var request = request
        request.setValue(parts.host, forHTTPHeaderField: "X-Forwarded-Host")
        parts.host = address.host
        parts.port = address.port
        request.url = parts.url
        return request
    }

    /// Kept apart from a real account's on the same simulator.
    private static var directory: URL { URL.applicationSupportDirectory.appending(path: "TestServer", directoryHint: .isDirectory) }

    public static func savedCopies() -> GRDBChatCache { GRDBChatCache(directory: directory) }

    static func vault() -> FileVault { FileVault(file: directory.appending(path: "session.json")) }
}

/// The test server's sign-in in a file: a simulator build without a signing team has no keychain group, and the next
/// launch has to find it.
struct FileVault: AuthVault {
    let file: URL

    func read() throws -> AuthRecord? {
        guard FileManager.default.fileExists(atPath: file.path) else { return nil }
        return try JSONDecoder().decode(AuthRecord.self, from: Data(contentsOf: file))
    }

    func write(_ record: AuthRecord?) throws {
        guard let record else {
            if FileManager.default.fileExists(atPath: file.path) { try FileManager.default.removeItem(at: file) }
            return
        }
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder().encode(record).write(to: file, options: .atomic)
    }
}

extension AuthSession {
    /// The session a release build has, with its real requests, streams and waits, against `server`.
    public static func testServer(_ server: TestServer, config: NativeAuthConfig, cache: any ChatCache,
                                  savedIdentity: @escaping @Sendable (ChatCacheKey.Account) async -> CloudMeResponse?,
                                  signedOut: @escaping @Sendable () async -> Void) -> AuthSession {
        testServer(server, config: config, vault: TestServer.vault(), cache: cache, configuration: .ephemeral,
                   savedIdentity: savedIdentity, signedOut: signedOut)
    }

    static func testServer(_ server: TestServer, config: NativeAuthConfig, vault: any AuthVault, cache: any ChatCache,
                           configuration: URLSessionConfiguration,
                           savedIdentity: @escaping @Sendable (ChatCacheKey.Account) async -> CloudMeResponse? = { _ in nil },
                           signedOut: @escaping @Sendable () async -> Void = {}) -> AuthSession {
        let network = NativeAuthNetwork(configuration: configuration)
        return AuthSession(config: config, vault: vault, cache: cache,
                           send: { try await network.send(server.reroute($0)) },
                           events: { try await network.events(server.reroute($0), observer: $1) },
                           now: Date.init, sleep: { try await Task.sleep(for: .seconds($0)) },
                           savedIdentity: savedIdentity, signedOut: signedOut)
    }
}
#endif
