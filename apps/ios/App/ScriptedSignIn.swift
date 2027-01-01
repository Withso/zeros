#if DEBUG
import SwiftUI
import ZerosCore

private actor SignInScript {
    let clientDisabled: Bool
    let client = UUID().uuidString
    let subject = UUID().uuidString
    let sid = UUID().uuidString

    init(clientDisabled: Bool) { self.clientDisabled = clientDisabled }

    /// -scripted-deletion: the account waits for its deletion until it is restored.
    private var deletion = ProcessInfo.processInfo.arguments.contains("-scripted-deletion") ? UUID().uuidString : nil

    /// With -scripted-outdated, Home reads the fixture workspaces. Once New session asks for projects
    /// or repositories, the server refuses this version.
    static let goesOutdated = ProcessInfo.processInfo.arguments.contains("-scripted-outdated")
    private var outdated = false

    static let endedElsewhere = ProcessInfo.processInfo.arguments.contains("-scripted-ended-elsewhere")

    func respond(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        guard let url = request.url else { throw AuthFailure.unavailable }
        let json: [String: Any]
        var status = 200
        if Self.goesOutdated, url.path.hasPrefix("/v1/") {
            if url.path.hasSuffix("/repositories") || url.path.hasSuffix("/cloud-projects") { outdated = true }
            let answers = ["/v1/me": "FixtureIdentity", "/v1/cloud-v2/workspaces": "FixtureWorkspaces"]
            guard outdated || answers[url.path] != nil else { throw AuthFailure.unavailable }
            let answer = outdated ? nil : Bundle.main.url(forResource: answers[url.path], withExtension: "json")
            return try (answer.map { try Data(contentsOf: $0) } ?? Data(),
                        HTTPURLResponse(url: url, statusCode: outdated ? 426 : 200, httpVersion: nil, headerFields: nil)!)
        }
        switch url.path {
        case "/user_management/authenticate":
            // -scripted-slow-sign-in: no answer until the app ends, as on the Access board's Signing in.
            if ProcessInfo.processInfo.arguments.contains("-scripted-slow-sign-in") {
                while true { try await Task.sleep(for: .seconds(3_600)) }
            }
            let body = (try? JSONSerialization.jsonObject(with: request.httpBody ?? Data())) as? [String: String]
            let refreshing = body?["grant_type"] == "refresh_token"
            // -scripted-ended-elsewhere: the session was ended on another device, so the provider refuses its refresh.
            // Its access expires within the minute, so the next authorised call refreshes and meets the refusal.
            if Self.endedElsewhere && refreshing {
                status = 400
                json = ["error": "invalid_grant"]
                break
            }
            let claims: [String: Any] = ["sub": subject, "sid": sid, "client_id": client,
                                         "exp": Date().addingTimeInterval(Self.endedElsewhere ? 30 : 3600).timeIntervalSince1970]
            let bytes = try JSONSerialization.data(withJSONObject: claims)
            let payload = bytes.base64EncodedString().replacingOccurrences(of: "=", with: "")
                .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "+", with: "-")
            json = ["access_token": UUID().uuidString + "." + payload + "." + UUID().uuidString,
                    "refresh_token": UUID().uuidString, "authentication_method": "GoogleOAuth",
                    "user": ["id": subject, "email": Self.goesOutdated ? "ada@example.invalid" : "fixture@example.invalid",
                             "email_verified": true]]
        case "/v1/me":
            if ProcessInfo.processInfo.arguments.contains("-scripted-upgrade") {
                status = 426
                json = [:]
                break
            }
            if deletion != nil {
                status = 401
                json = ["error": ["code": "account_deleted"]]
                break
            }
            if clientDisabled {
                status = 401
                json = ["error": ["code": "unauthorized", "message": "Invalid access token contract [AUTH_CLIENT_ID_REJECTED]"]]
                break
            }
            json = ["user": ["id": "scripted-account", "email": "fixture@example.invalid"],
                    "workspaceAccess": "membership", "organizations": [], "teams": [],
                    "capabilities": ["createOrganization": false, "pro": false]]
        case "/v1/account/deletion":
            json = ["deletion": deletion.map {
                ["id": $0, "state": "scheduled", "purgeAfter": "2026-12-26T09:30:00.000Z"]
            } ?? NSNull()]
        case "/v1/account/deletion/restore":
            deletion = nil
            json = [:]
        case "/auth/ios-revoke", "/v1/auth/sessions/revoke-others": json = [:]
        default: throw AuthFailure.unavailable
        }
        return try (JSONSerialization.data(withJSONObject: json),
                    HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!)
    }
}

extension NativeAccount {
    static func scripted(clientDisabled: Bool) -> NativeAccount {
        let script = SignInScript(clientDisabled: clientDisabled)
        let config = NativeAuthConfig(channel: .alpha, version: "0.1.0", clientID: script.client)
        let owner = NativeAccount(config: config, liveReads: SignInScript.goesOutdated) { signedOut in
            .scripted(config: config, send: { try await script.respond($0) }, signedOut: signedOut)
        }
        enum Step { case cancel, deny, timeout, succeed }
        let direct = clientDisabled || !Set(ProcessInfo.processInfo.arguments)
            .isDisjoint(with: ["-scripted-ended-elsewhere", "-scripted-upgrade", "-scripted-deletion", "-scripted-outdated",
                                 "-scripted-slow-sign-in"])
        var steps = (direct ? [] : [Step.cancel, .deny, .timeout]).makeIterator()
        owner.scriptedBrowser = { start in
            let outcome: String
            switch steps.next() ?? .succeed {
            case .cancel: throw CancellationError()
            case .timeout: throw AuthFailure.missingCallback
            case .deny: outcome = "error=provider_error"
            case .succeed: outcome = "code=" + UUID().uuidString
            }
            let items = URLComponents(url: start, resolvingAgainstBaseURL: false)?.queryItems
            guard let state = items?.first(where: { $0.name == "state" })?.value,
                  let url = URL(string: config.scheme + "://auth/callback#" + outcome + "&state=" + state)
            else { throw AuthFailure.callback }
            return url
        }
        return owner
    }
}

/// A scripted account has no server to read, so in Home's place it shows who signed in and what ends the session.
struct ScriptedAccountView: View {
    let account: NativeAccount

    var body: some View {
        Form {
            if let me = account.identity { Text(verbatim: me.user.email) }
            Button { Task { await account.logout(.current) } } label: { Text(verbatim: "Sign out") }
            Button { Task { await account.revokeOthers() } } label: { Text(verbatim: "Sign out other sessions") }
            if let notice = account.notice { Text(notice) }
        }
        .disabled(account.working)
        .tint(Color(uiColor: .label))
    }
}
#endif
