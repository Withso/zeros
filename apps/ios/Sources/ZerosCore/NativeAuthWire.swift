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

    var environment: String { channel == .alpha ? "alpha" : "production" }
    public var scheme: String { channel == .alpha ? "zeros-ios-alpha" : "zeros-ios" }
    private var suffix: String { channel == .alpha ? "-alpha" : "" }
    var app: URL { URL(string: "https://app\(suffix).zeros.build")! }
    var api: URL { URL(string: "https://api\(suffix).zeros.build")! }
    public var header: String { "ios/\(environment)/\(version)" }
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

public enum AuthFailure: Error, Equatable {
    case callback, providerDenied, missingCallback, clientDisabled, timeout, unavailable, invalidGrant, binding, signedOut, busy, storage
}

struct TokenReply: Decodable {
    struct User: Decodable { let id: String; let email: String; let email_verified: Bool }
    let access_token: String
    let refresh_token: String
    let user: User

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

struct AuthHTTPError: Error {
    let status: Int
    let code: String?
    let clientDisabled: Bool
    let retryAfter: TimeInterval?
    var isTransient: Bool { status == 408 || status == 429 || (500..<600).contains(status) }

    init(_ response: HTTPURLResponse, data: Data) {
        status = response.statusCode
        let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        let detail = body?["error"] as? [String: Any]
        code = detail?["code"] as? String ?? body?["error"] as? String
        clientDisabled = status == 401 && code == "unauthorized"
            && (detail?["message"] as? String)?.contains("[AUTH_CLIENT_ID_REJECTED]") == true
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

    init() {
        let cfg = URLSessionConfiguration.ephemeral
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

    func events(_ request: URLRequest) async throws -> SecurityEventEnd {
        let (bytes, response) = try await session.bytes(for: request)
        defer { bytes.task.cancel() }
        guard let http = response as? HTTPURLResponse else { throw AuthFailure.unavailable }
        if http.statusCode == 401 { return SecurityEventEnd(authorityHint: true) }
        guard http.statusCode == 200, http.mimeType == "text/event-stream" else { throw AuthFailure.unavailable }
        var stream = SecurityEventParser()
        var line = [UInt8]()
        for try await byte in bytes {
            try Task.checkCancellation()
            if byte == 10 {
                if line.last == 13 { line.removeLast() }
                stream.consume(String(decoding: line, as: UTF8.self))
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
    var authorityHint = false
}

struct SecurityEventParser {
    private(set) var end = SecurityEventEnd()
    private var event = ""
    private var id: Int64?
    mutating func consume(_ line: String) {
        if line.isEmpty {
            if let id { end.cursor = id }
            if event == "ready" { end.ready = true }
            if event == "session.revoked" || event == "account.revoked" { end.authorityHint = true }
            event = ""
            id = nil
            return
        }
        guard let separator = line.firstIndex(of: ":") else { return }
        let value = line[line.index(after: separator)...].trimmingCharacters(in: .whitespaces)
        switch line[..<separator] {
        case "event": event = value
        case "id":
            if let next = Int64(value), next >= 0 { id = next }
        default: break
        }
    }
}

struct NativeAuthWire: Sendable {
    let config: NativeAuthConfig
    let send: @Sendable (URLRequest) async throws -> (Data, HTTPURLResponse)
    let sleep: @Sendable (TimeInterval) async throws -> Void

    func request(_ url: URL, bearer: String? = nil, body: [String: String]? = nil) async throws -> Data {
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        req.setValue(config.header, forHTTPHeaderField: "X-Zeros-Client")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let bearer { req.setValue("Bearer " + bearer, forHTTPHeaderField: "Authorization") }
        if let body {
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONEncoder().encode(body)
        }
        let (data, response) = try await send(req)
        guard (200..<300).contains(response.statusCode) else { throw AuthHTTPError(response, data: data) }
        return data
    }

    func grant(_ body: [String: String], refreshing: Bool) async throws -> TokenReply {
        var fields = body
        fields["client_id"] = config.clientID
        let limit = refreshing ? 3 : 1
        for attempt in 1...limit {
            try Task.checkCancellation()
            do {
                let data = try await request(URL(string: "https://api.workos.com/user_management/authenticate")!, body: fields)
                return try JSONDecoder().decode(TokenReply.self, from: data)
            } catch let error as AuthHTTPError where error.code == "invalid_grant" && (400...401).contains(error.status) {
                throw AuthFailure.invalidGrant
            } catch {
                try Task.checkCancellation()
                let http = error as? AuthHTTPError
                guard attempt < limit, http?.isTransient ?? (error is URLError),
                      (error as? URLError)?.code != .cancelled else { throw AuthFailure.unavailable }
                let delay = http?.retryAfter ?? Double(attempt)
                // Do not truncate a long Retry-After and retry earlier than the provider allows.
                guard delay <= 600 else { throw AuthFailure.unavailable }
                try await sleep(delay)
            }
        }
        throw AuthFailure.unavailable
    }

    func me(_ reply: TokenReply, expected: String?) async throws -> CloudMeResponse {
        let data: Data
        do { data = try await request(config.api.appending(path: "v1/me"), bearer: reply.access_token) }
        catch let error as AuthHTTPError where error.clientDisabled { throw AuthFailure.clientDisabled }
        let me = try JSONDecoder().decode(CloudMeResponse.self, from: data)
        // The Zeros account UUID is not the WorkOS subject.
        guard !me.user.id.isEmpty, expected == nil || me.user.id == expected,
              me.user.email.caseInsensitiveCompare(reply.user.email) == .orderedSame else { throw AuthFailure.binding }
        return me
    }

    func revoke(_ bearer: String, scope: AuthScope) async throws {
        _ = try await request(config.api.appending(path: "auth/ios-revoke"), bearer: bearer, body: ["scope": scope.rawValue])
    }

    func snapshotConfirmsRevocation(fresh bearer: String) async throws -> Bool {
        for index in 0..<2 {
            try Task.checkCancellation()
            do {
                _ = try await request(config.api.appending(path: "v1/auth/snapshot"), bearer: bearer)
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
