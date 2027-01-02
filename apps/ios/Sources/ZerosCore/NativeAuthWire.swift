import CryptoKit
import Foundation

public struct NativeAuthConfig: Sendable {
    public let channel: AppChannel
    let version: String
    let clientID: String

    public init(channel: AppChannel, version: String, clientID: String) {
        self.channel = channel
        self.version = version
        self.clientID = clientID
    }

    public var environment: String { channel == .alpha ? "alpha" : "production" }
    public var scheme: String { channel == .alpha ? "zeros-ios-alpha" : "zeros-ios" }
    private var suffix: String { channel == .alpha ? "-alpha" : "" }
    var app: URL { URL(string: "https://app\(suffix).zeros.build")! }
    public var api: URL { URL(string: "https://api\(suffix).zeros.build")! }
    public var header: String { "ios/\(environment)/\(version)" }

    func prepare(_ source: URLRequest, bearer: String?) -> URLRequest {
        var request = source
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue(header, forHTTPHeaderField: "X-Zeros-Client")
        if request.url?.host == api.host {
            CloudWorkspaceAPI.setCapabilities(on: &request)
        }
        if let bearer { request.setValue("Bearer " + bearer, forHTTPHeaderField: "Authorization") }
        return request
    }
}

extension Data {
    var urlSafe: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}

struct AuthorizationAttempt {
    let verifier: String
    let state: String
    let deadline: Date

    init(config: NativeAuthConfig, now: Date) {
        verifier = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0).urlSafe }
        state = config.scheme + "." + SymmetricKey(size: .bits256).withUnsafeBytes { Data($0).urlSafe }
        deadline = now.addingTimeInterval(600)
    }

    func start(_ config: NativeAuthConfig, fresh: Bool) -> URL {
        var url = URLComponents(url: config.app.appending(path: "auth/ios"), resolvingAgainstBaseURL: false)!
        url.queryItems = [.init(name: "state", value: state),
                          .init(name: "code_challenge", value: Data(SHA256.hash(data: Data(verifier.utf8))).urlSafe)]
        if fresh { url.queryItems?.append(.init(name: "fresh", value: "1")) }
        return url.url!
    }

    func code(from url: URL, scheme: String, now: Date) throws -> String {
        guard now < deadline else { throw AuthFailure.timeout }
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false), parts.scheme == scheme,
              parts.host == "auth", parts.path == "/callback", parts.user == nil, parts.password == nil,
              parts.port == nil, parts.query == nil, let fragment = parts.percentEncodedFragment,
              fragment.utf8.count <= 16_384 else { throw AuthFailure.callback }
        var params = URLComponents()
        params.percentEncodedQuery = fragment
        let items = params.queryItems ?? []
        let states = items.filter { $0.name == "state" }
        guard states.count == 1,
              let received = states.first?.value, received.utf8.count == state.utf8.count,
              zip(state.utf8, received.utf8).reduce(UInt8(0), { $0 | ($1.0 ^ $1.1) }) == 0 else { throw AuthFailure.callback }
        let codes = items.filter { $0.name == "code" }, errors = items.filter { $0.name == "error" }
        if codes.isEmpty, errors.count == 1, errors[0].value == "provider_error" { throw AuthFailure.providerDenied }
        guard errors.isEmpty, codes.count == 1,
              let code = codes.first?.value, !code.isEmpty, code.utf8.count <= 8192 else { throw AuthFailure.callback }
        return code
    }
}

/// An account that is to be deleted.
public struct AccountDeletion: Sendable, Equatable {
    public let email: String
    public let date: Date

    public init(email: String, date: Date) {
        self.email = email
        self.date = date
    }
}

public enum AuthFailure: Error, Equatable {
    case upgradeRequired(String?)
    case callback, providerDenied, missingCallback, clientDisabled, timeout, unavailable, invalidGrant, binding, signedOut, busy, storage
    /// The provider answered a refresh and turned it down for a reason other than a used refresh token. Unlike
    /// `unavailable`, it is an answer, so it never counts as being offline.
    case refused
    /// The account waits for its deletion, and `AuthSession.restoreAccount` still keeps it.
    case deletionScheduled(AccountDeletion)

    var isUpgrade: Bool {
        if case .upgradeRequired = self { return true }
        return false
    }
}

struct TokenReply: Decodable {
    struct User: Decodable { let id: String; let email: String; let email_verified: Bool }
    let access_token: String
    let refresh_token: String
    let user: User
    /// How the person signed in ("GoogleOAuth", "Password"…). A refresh may leave it out.
    let authentication_method: String?

    struct Hints: Decodable {
        let sub: String
        let sid: String
        let client_id: String
        let exp: Double
    }

    func hints(config: NativeAuthConfig) throws -> Hints {
        let parts = access_token.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3, parts.allSatisfy({ !$0.isEmpty }), access_token.utf8.count <= 65536,
              !refresh_token.isEmpty, !user.id.isEmpty, !user.email.isEmpty, user.email_verified else { throw AuthFailure.binding }
        var payload = parts[1].replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        payload += String(repeating: "=", count: (4 - payload.utf8.count % 4) % 4)
        guard let data = Data(base64Encoded: payload), let hints = try? JSONDecoder().decode(Hints.self, from: data),
              hints.client_id == config.clientID, hints.sub == user.id, !hints.sid.isEmpty else { throw AuthFailure.binding }
        return hints
    }
}

public struct AuthHTTPError: Error {
    public let status: Int
    public let code: String?
    let clientDisabled: Bool
    /// The agent's login that is missing is the workspace creator's, not yours.
    public let waitsForCreator: Bool
    public let repository: String?
    public let branch: String?
    public let unregisteredRoute: Bool
    public let retryAfter: TimeInterval?
    let upgrade: AuthFailure?
    public var isTransient: Bool { status == 408 || status == 429 || (500..<600).contains(status) }

    init(_ response: HTTPURLResponse, data: Data) {
        status = response.statusCode
        let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        let detail = body?["error"] as? [String: Any]
        code = detail?["code"] as? String ?? body?["error"] as? String
        repository = (detail?["details"] as? [String: Any])?["repository"] as? String
        branch = (detail?["details"] as? [String: Any])?["branch"] as? String
        // The router's unmatched route. A registered project list sets no-store, including on membership failures.
        unregisteredRoute = status == 404 && code == "not_found" && detail?["message"] as? String == "Not found"
            && detail?["details"] == nil && response.value(forHTTPHeaderField: "Cache-Control")?.contains("no-store") != true
        upgrade = status == 426 ? .upgradeRequired(detail?["minimumVersion"] as? String) : nil
        clientDisabled = status == 401 && code == "unauthorized"
            && (detail?["message"] as? String)?.contains("[AUTH_CLIENT_ID_REJECTED]") == true
        waitsForCreator = detail?["loginRequiredFrom"] as? String == "creator"
        let raw = response.value(forHTTPHeaderField: "Retry-After")
        if let raw, let seconds = TimeInterval(raw), seconds >= 0, seconds.isFinite {
            retryAfter = seconds
        } else if let raw {
            let format = DateFormatter()
            format.locale = Locale(identifier: "en_US_POSIX")
            format.timeZone = TimeZone(secondsFromGMT: 0)
            format.dateFormat = "EEE',' dd MMM yyyy HH':'mm':'ss z"
            retryAfter = format.date(from: raw).map { max(0, $0.timeIntervalSinceNow) }
        } else { retryAfter = nil }
    }
}

final class NoAuthRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

struct NativeAuthNetwork: Sendable {
    private let session: URLSession

    init(configuration cfg: URLSessionConfiguration = .ephemeral) {
        cfg.urlCache = nil
        cfg.httpCookieStorage = nil
        cfg.urlCredentialStorage = nil
        session = URLSession(configuration: cfg, delegate: NoAuthRedirects(), delegateQueue: nil)
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw AuthFailure.unavailable }
        return (data, http)
    }

    func events(_ request: URLRequest, observer: EventObserver) async throws -> SecurityEventEnd {
        #if DEBUG
        let start = ProcessInfo.processInfo.systemUptime
        var status = 0, count = 0
        defer { observer.diagnostics.record(.events, status: status, elapsed: ProcessInfo.processInfo.systemUptime - start, bytes: count) }
        #endif
        let (bytes, response) = try await session.bytes(for: request)
        defer { bytes.task.cancel() }
        guard let http = response as? HTTPURLResponse else { throw AuthFailure.unavailable }
        #if DEBUG
        status = http.statusCode
        #endif
        if http.statusCode == 401 || http.statusCode == 426 {
            var data = Data()
            do {
                for try await byte in bytes {
                    data.append(byte)
                    if data.count >= 8192 { break }
                }
            } catch where http.statusCode == 426 { throw AuthFailure.upgradeRequired(nil) }
            #if DEBUG
            count = data.count
            #endif
            let error = AuthHTTPError(http, data: data)
            if let upgrade = error.upgrade { throw upgrade }
            if error.clientDisabled { throw AuthFailure.clientDisabled }
            return SecurityEventEnd(authorityHint: true)
        }
        guard http.statusCode == 200, http.mimeType == "text/event-stream" else { throw AuthFailure.unavailable }
        var stream = SecurityEventParser(cursor: request.value(forHTTPHeaderField: "Last-Event-ID").flatMap(Int64.init))
        var line = [UInt8]()
        var announced = false
        for try await byte in bytes {
            #if DEBUG
            count += 1
            #endif
            try Task.checkCancellation()
            if byte == 10 {
                if line.last == 13 { line.removeLast() }
                let previous = stream.end.cursor
                stream.consume(String(decoding: line, as: UTF8.self))
                if stream.end.cursor != previous, let cursor = stream.end.cursor {
                    await observer.consumed(cursor, stream.end.gap, stream.end.hint)
                }
                if stream.end.ready && !announced {
                    announced = true
                    await observer.offered(stream.end.accountStream)
                }
                if stream.end.authorityHint { break }
                line.removeAll(keepingCapacity: true)
            } else {
                guard line.count < 65536 else { throw AuthFailure.unavailable }
                line.append(byte)
            }
        }
        return stream.end
    }
}

struct SecurityEventEnd: Sendable {
    var cursor: Int64?
    var ready = false
    /// The account stream this server offers in `ready`, when it is a Zeros TLS socket.
    var accountStream: URL?
    var authorityHint = false
    var gap = false
    var hint: WorkspaceHint?
}

/// The server's word that a workspace changed, which leaves out how. Its document says so, or without one the list.
public struct WorkspaceHint: Sendable, Equatable {
    public let organizationID: String
    public let workspaceID: String
    public let deleted: Bool

    public init(organizationID: String, workspaceID: String, deleted: Bool = false) {
        self.organizationID = organizationID
        self.workspaceID = workspaceID
        self.deleted = deleted
    }

    /// Nil for other data, and for a change that isn't in the workspace's document.
    init?(_ data: Data) {
        guard let event = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let organization = event["organizationId"] as? String, let payload = event["payload"] as? [String: Any],
              payload["resource"] as? String == "cloud_workspace", let workspace = payload["workspaceId"] as? String,
              payload["detail"] as? Bool != false else { return nil }
        self.init(organizationID: organization, workspaceID: workspace, deleted: payload["change"] as? String == "deleted")
    }
}

struct EventObserver: Sendable {
    var consumed: @Sendable (Int64, Bool, WorkspaceHint?) async -> Void
    var offered: @Sendable (URL?) async -> Void = { _ in }
    #if DEBUG
    var diagnostics: RequestDiagnostics
    #endif
}

struct SecurityEventParser {
    /// What the account may open or do somewhere changed. The event leaves out what, so it is read again as after a gap.
    private static let accessChanges: Set = ["account.authorization_changed", "organization.access_revoked",
                                             "organization.authorization_changed"]
    private(set) var end = SecurityEventEnd()
    private var event = ""
    private var data = ""
    private var id: Int64?
    private var readyCursor: Int64?
    private var readyStream: String?

    init(cursor: Int64? = nil) { end.cursor = cursor }

    mutating func consume(_ line: String) {
        if line.isEmpty {
            defer { event = ""; data = ""; id = nil; readyCursor = nil; readyStream = nil }
            end.gap = false
            end.hint = nil
            if let id, let cursor = end.cursor, id <= cursor { return }
            if let id { end.cursor = id }
            if event == "ready" {
                end.ready = true
                end.accountStream = AccountStreamContract.offered(readyStream)
                if let readyCursor {
                    if let held = end.cursor, readyCursor != held { end.gap = true }
                    end.cursor = readyCursor
                }
            }
            if event == "organization.data_changed" { end.hint = WorkspaceHint(Data(data.utf8)) }
            if event == "session.revoked" || event == "account.revoked" { end.authorityHint = true }
            if Self.accessChanges.contains(event) { end.gap = true }
            return
        }
        guard let separator = line.firstIndex(of: ":") else { return }
        let value = line[line.index(after: separator)...].trimmingCharacters(in: .whitespaces)
        switch line[..<separator] {
        case "event": event = value
        case "data" where event == "ready":
            let body = try? JSONSerialization.jsonObject(with: Data(value.utf8)) as? [String: Any]
            if let next = body?["cursor"] as? Int64, next >= 0 { readyCursor = next }
            readyStream = body?["accountStreamUrl"] as? String
        case "data": data = value
        case "id":
            if let next = Int64(value), next >= 0 { id = next }
        default: break
        }
    }
}

struct NativeAuthWire: Sendable {
    #if DEBUG
    let diagnostics = RequestDiagnostics()
    #endif
    let config: NativeAuthConfig
    let send: @Sendable (URLRequest) async throws -> (Data, HTTPURLResponse)
    let sleep: @Sendable (TimeInterval) async throws -> Void

    func read(_ request: URLRequest, route: CloudReadRoute) async throws -> (Data, HTTPURLResponse) {
        #if DEBUG
        let start = ProcessInfo.processInfo.systemUptime
        var status = 0, count = 0
        defer { diagnostics.record(route, status: status, elapsed: ProcessInfo.processInfo.systemUptime - start, bytes: count) }
        #endif
        let result = try await send(request)
        #if DEBUG
        status = result.1.statusCode
        count = result.0.count
        #endif
        return result
    }

    func request(_ route: CloudReadRoute, bearer: String? = nil, body: [String: String]? = nil) async throws -> Data {
        let host = route == .authenticate ? URL(string: "https://api.workos.com")! : config.api
        let url = host.appending(path: String(route.rawValue.dropFirst()))
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONEncoder().encode(body)
        }
        let request = config.prepare(req, bearer: bearer)
        let (data, response) = try await read(request, route: route)
        guard (200..<300).contains(response.statusCode) else {
            let error = AuthHTTPError(response, data: data)
            if let upgrade = error.upgrade { throw upgrade }
            if error.clientDisabled { throw AuthFailure.clientDisabled }
            throw error
        }
        return data
    }

    /// `pause` waits before the next try, for as long as the provider asks.
    func grant(_ body: [String: String], refreshing: Bool, pause: (@Sendable (TimeInterval) async throws -> Void)? = nil,
               beforeRetry: @Sendable () async throws -> Void = {}) async throws -> TokenReply {
        var fields = body
        fields["client_id"] = config.clientID
        let limit = refreshing ? 3 : 1
        for attempt in 1...limit {
            try Task.checkCancellation()
            if attempt > 1 { try await beforeRetry() }
            do {
                let data = try await request(.authenticate, body: fields)
                return try JSONDecoder().decode(TokenReply.self, from: data)
            } catch let error as AuthHTTPError where error.code == "invalid_grant" && (400...401).contains(error.status) {
                throw AuthFailure.invalidGrant
            } catch {
                try Task.checkCancellation()
                let http = error as? AuthHTTPError
                // A reply that wasn't HTTP at all is as unknown as no reply.
                let transient = http?.isTransient ?? (error is URLError || error as? AuthFailure == .unavailable)
                guard attempt < limit, transient, (error as? URLError)?.code != .cancelled else {
                    // Only a provider out of reach, or one answering for now, leaves the sign-in unknown. Any other
                    // answer turned the refresh down.
                    throw transient || error is URLError ? AuthFailure.unavailable : AuthFailure.refused
                }
                let delay = http?.retryAfter ?? Double(attempt)
                // Do not truncate a long Retry-After and retry earlier than the provider allows.
                guard delay <= 600 else { throw AuthFailure.unavailable }
                try await (pause ?? sleep)(delay)
            }
        }
        throw AuthFailure.unavailable
    }

    func me(_ reply: TokenReply, expected: String?) async throws -> CloudMeResponse {
        let data = try await request(.me, bearer: reply.access_token)
        let me = try JSONDecoder().decode(CloudMeResponse.self, from: data)
        // The Zeros account UUID is not the WorkOS subject.
        guard !me.user.id.isEmpty, expected == nil || me.user.id == expected,
              me.user.email.caseInsensitiveCompare(reply.user.email) == .orderedSame else { throw AuthFailure.binding }
        return me
    }

    /// The deletion this account waits for, while it can still be restored.
    func scheduledDeletion(_ reply: TokenReply) async throws -> (id: String, account: AccountDeletion)? {
        struct Answer: Decodable {
            struct Deletion: Decodable { let id, state, purgeAfter: String }
            let deletion: Deletion?
        }
        let data = try await request(.deletion, bearer: reply.access_token)
        guard let deletion = try JSONDecoder().decode(Answer.self, from: data).deletion, deletion.state == "scheduled",
              let date = try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(deletion.purgeAfter) else { return nil }
        return (deletion.id, AccountDeletion(email: reply.user.email, date: date))
    }

    func restoreAccount(_ bearer: String, deletion: String) async throws {
        _ = try await request(.restoreAccount, bearer: bearer, body: ["requestId": deletion])
    }

    func revoke(_ bearer: String, scope: AuthScope) async throws {
        _ = try await request(.revoke, bearer: bearer, body: ["scope": scope.rawValue])
    }

    func snapshotConfirmsRevocation(fresh bearer: String) async throws -> Bool {
        for index in 0..<2 {
            try Task.checkCancellation()
            do {
                _ = try await request(.snapshot, bearer: bearer)
                return false
            } catch let error as AuthHTTPError where error.status == 401 {
                if error.code == "account_deleted" { return true }
                guard error.code == "session_revoked" else { throw AuthFailure.unavailable }
                if index == 1 { return true }
            }
        }
        return false
    }
}
