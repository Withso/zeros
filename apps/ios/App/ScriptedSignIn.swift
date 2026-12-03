#if DEBUG
import Foundation
import ZerosCore

private actor SignInScript {
    let client = UUID().uuidString
    let subject = UUID().uuidString
    let sid = UUID().uuidString

    func respond(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        guard let url = request.url else { throw AuthFailure.unavailable }
        let json: [String: Any]
        switch url.path {
        case "/user_management/authenticate":
            let claims: [String: Any] = ["sub": subject, "sid": sid, "client_id": client,
                                         "exp": Date().addingTimeInterval(3600).timeIntervalSince1970]
            let bytes = try JSONSerialization.data(withJSONObject: claims)
            let payload = bytes.base64EncodedString().replacingOccurrences(of: "=", with: "")
                .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "+", with: "-")
            json = ["access_token": UUID().uuidString + "." + payload + "." + UUID().uuidString,
                    "refresh_token": UUID().uuidString,
                    "user": ["id": subject, "email": "fixture@example.invalid", "email_verified": true]]
        case "/v1/me":
            json = ["user": ["id": "scripted-account", "email": "fixture@example.invalid"],
                    "workspaceAccess": "membership", "organizations": [], "teams": [],
                    "capabilities": ["createOrganization": false, "pro": false]]
        case "/auth/ios-revoke", "/v1/auth/sessions/revoke-others": json = [:]
        default: throw AuthFailure.unavailable
        }
        return try (JSONSerialization.data(withJSONObject: json),
                    HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    }
}

extension NativeAccount {
    static func scripted() -> NativeAccount {
        let script = SignInScript()
        let config = NativeAuthConfig(channel: .alpha, version: "0.1.0", clientID: script.client)
        let owner = NativeAccount(config: config) { signedOut in
            .scripted(config: config, send: { try await script.respond($0) }, signedOut: signedOut)
        }
        var cancel = true
        owner.scriptedBrowser = { start in
            if cancel { cancel = false; throw CancellationError() }
            let items = URLComponents(url: start, resolvingAgainstBaseURL: false)?.queryItems
            guard let state = items?.first(where: { $0.name == "state" })?.value,
                  let url = URL(string: config.scheme + "://auth/callback#state=" + state + "&code=" + UUID().uuidString)
            else { throw AuthFailure.callback }
            return url
        }
        return owner
    }
}
#endif
