#if DEBUG
import Foundation
import ZerosCore

private actor SignInScript {
    let clientDisabled: Bool
    let client = UUID().uuidString
    let subject = UUID().uuidString
    let sid = UUID().uuidString

    init(clientDisabled: Bool) { self.clientDisabled = clientDisabled }

    static let endedElsewhere = ProcessInfo.processInfo.arguments.contains("-scripted-ended-elsewhere")

    func respond(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        guard let url = request.url else { throw AuthFailure.unavailable }
        let json: [String: Any]
        var status = 200
        switch url.path {
        case "/user_management/authenticate":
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
                    "user": ["id": subject, "email": "fixture@example.invalid", "email_verified": true]]
        case "/v1/me":
            if ProcessInfo.processInfo.arguments.contains("-scripted-upgrade") {
                status = 426
                json = [:]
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
        let owner = NativeAccount(config: config) { signedOut in
            .scripted(config: config, send: { try await script.respond($0) }, signedOut: signedOut)
        }
        enum Step { case cancel, deny, timeout, succeed }
        let direct = clientDisabled || SignInScript.endedElsewhere || ProcessInfo.processInfo.arguments.contains("-scripted-upgrade")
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
#endif
