#if DEBUG
import Foundation
import ZerosCore

extension NativeAccount {
    /// The app's own sign-in and live reads against `server`. Its sign-in page is skipped: it brings back the code of
    /// the launch argument.
    static func testServer(_ server: TestServer, cache: GRDBChatCache) -> NativeAccount {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.1.0"
        let config = NativeAuthConfig(channel: .alpha, version: version, clientID: "client_zeros_test_server")
        let account = NativeAccount(config: config, liveReads: true) { signedOut in
            .testServer(server, config: config, cache: cache,
                        savedIdentity: { await SavedIdentity.read(cache, $0) }, signedOut: signedOut)
        }
        account.scriptedBrowser = { start in
            let items = URLComponents(url: start, resolvingAgainstBaseURL: false)?.queryItems
            var answer = URLComponents()
            answer.queryItems = [.init(name: "code", value: server.code),
                                 .init(name: "state", value: items?.first { $0.name == "state" }?.value)]
            guard let fragment = answer.percentEncodedQuery,
                  let url = URL(string: "\(config.scheme)://auth/callback#\(fragment)") else { throw AuthFailure.callback }
            return url
        }
        return account
    }
}
#endif
