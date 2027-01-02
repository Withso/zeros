import Foundation
import Testing
@testable import ZerosCore

/// Answers as the test server and writes down where each request went.
private final class LocalProtocol: URLProtocol, @unchecked Sendable {
    struct Visit: Equatable { let host: String?; let port: Int?; let meant: String?; let path: String }
    private static let lock = NSLock()
    nonisolated(unsafe) private static var visits: [Visit] = []
    static func drain() -> [Visit] { lock.withLock { defer { visits = [] }; return visits } }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        guard let url = request.url else { return }
        Self.lock.withLock {
            Self.visits.append(.init(host: url.host, port: url.port, meant: request.value(forHTTPHeaderField: "X-Forwarded-Host"),
                                     path: url.path))
        }
        var headers = ["Content-Type": "application/json"]
        let body: String
        switch url.path {
        case "/user_management/authenticate":
            let claims = #"{"sub":"user_1","sid":"session_1","client_id":"client_zeros_test_server","exp":\#(Date().timeIntervalSince1970 + 3600)}"#
            body = #"{"access_token":"a.\#(Data(claims.utf8).urlSafe).c","refresh_token":"r","user":{"id":"user_1","email":"ada@example.invalid","email_verified":true}}"#
        case "/v1/me":
            body = #"{"user":{"id":"account_1","email":"ada@example.invalid"},"capabilities":{"createOrganization":false,"pro":false},"workspaceAccess":"membership","organizations":[],"teams":[]}"#
        case "/v1/auth/events":
            headers["Content-Type"] = "text/event-stream"
            body = ""
        default: body = "{}"
        }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: headers)!,
                            cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

@Suite(.serialized)
struct TestServerTests {
    private let config = NativeAuthConfig(channel: .alpha, version: "1.2.3", clientID: "client_zeros_test_server")

    private func server(_ address: String, _ more: String...) -> TestServer? {
        TestServer(arguments: ["Zeros", TestServer.argument, address] + more)
    }

    @Test func onlyAnHttpsAddressOnThisMacIsTaken() throws {
        #expect(server("https://127.0.0.1:8443")?.code == "test")
        #expect(server("https://localhost/", TestServer.codeArgument, "ada")?.code == "ada")
        for address in ["http://127.0.0.1:8443", "https://api-alpha.zeros.build", "https://127.0.0.1.example.com", "https://10.0.0.2",
                        "https://me:secret@localhost", "https://localhost/v1", "https://localhost?a=b", "localhost:8443", ""] {
            #expect(server(address) == nil, "\(address)")
        }
        #expect(TestServer(arguments: ["Zeros", TestServer.argument]) == nil)
        #expect(TestServer(arguments: ["Zeros"]) == nil)
    }

    @Test func aRequestKeepsAllButItsHost() throws {
        let server = try #require(server("https://127.0.0.1:8443"))
        var request = try URLRequest(url: #require(URL(string: "wss://api-alpha.zeros.build/v2/relay/a%2Fb?x=1%202")))
        request.setValue("Bearer token", forHTTPHeaderField: "Authorization")
        let sent = server.reroute(request)
        #expect(sent.url?.absoluteString == "wss://127.0.0.1:8443/v2/relay/a%2Fb?x=1%202")
        #expect(sent.value(forHTTPHeaderField: "Authorization") == "Bearer token")
        #expect(sent.value(forHTTPHeaderField: "X-Forwarded-Host") == "api-alpha.zeros.build")
    }

    @Test func signingInReadingAndTheStreamStayOnThisMacAndTheNextLaunchIsSignedIn() async throws {
        _ = LocalProtocol.drain()
        let folder = URL.temporaryDirectory.appending(path: "TestServer-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let server = try #require(server("https://127.0.0.1:8443"))
        func launch() -> AuthSession {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [LocalProtocol.self]
            return .testServer(server, config: config, vault: FileVault(file: folder.appending(path: "session.json")),
                               cache: GRDBChatCache.inMemory(), configuration: configuration)
        }
        let first = launch()
        let page = try await first.begin()
        let state = try #require(URLComponents(url: page, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "state" }?.value)
        let me = try await first.complete(#require(URL(string: "zeros-ios-alpha://auth/callback#code=ada&state=\(state)")))
        let owner = ChatCacheKey.Account(environment: config.environment, accountID: me.user.id)
        _ = try await first.cloudRead(URLRequest(url: config.api.appending(path: "v1/cloud-v2/workspaces")), owner: owner, route: .list)
        let listening = Task { await first.monitorForeground() }
        var visits: [LocalProtocol.Visit] = []
        for _ in 0..<200 where !visits.contains(where: { $0.path == "/v1/auth/events" }) {
            try await Task.sleep(for: .milliseconds(20))
            visits += LocalProtocol.drain()
        }
        listening.cancel()
        await listening.value
        visits += LocalProtocol.drain()
        #expect(visits.allSatisfy { $0.host == "127.0.0.1" && $0.port == 8443 })
        #expect(Set(visits.map(\.path)).isSuperset(of: ["/user_management/authenticate", "/v1/me", "/v1/cloud-v2/workspaces", "/v1/auth/events"]))
        #expect(Set(visits.compactMap(\.meant)) == ["api.workos.com", "api-alpha.zeros.build"])

        #expect(try await launch().restore()?.user.id == me.user.id)
        #expect(LocalProtocol.drain().allSatisfy { $0.host == "127.0.0.1" })
    }
}
