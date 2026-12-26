#if DEBUG
import Foundation

/// A sign-in kept in memory. A second session on the same one is the next launch.
public final class ScriptedVault: AuthVault, @unchecked Sendable {
    private let lock = NSLock()
    private var record: AuthRecord?
    public init() {}
    func read() throws -> AuthRecord? { lock.withLock { record } }
    func write(_ value: AuthRecord?) throws { lock.withLock { record = value } }
}

extension AuthSession {
    public static func scripted(config: NativeAuthConfig, configuration: URLSessionConfiguration,
                                now: @escaping @Sendable () -> Date = Date.init,
                                signedOut: @escaping @Sendable () async -> Void) -> AuthSession {
        let network = NativeAuthNetwork(configuration: configuration)
        return AuthSession(config: config, vault: ScriptedVault(), cache: GRDBChatCache.inMemory(),
                           send: network.send, events: network.events, now: now, sleep: { _ in }, signedOut: signedOut)
    }

    public static func scripted(config: NativeAuthConfig, vault: ScriptedVault = ScriptedVault(),
                                savedIdentity: @escaping @Sendable (ChatCacheKey.Account) async -> CloudMeResponse? = { _ in nil },
                                send: @escaping @Sendable (URLRequest) async throws -> (Data, HTTPURLResponse),
                                signedOut: @escaping @Sendable () async -> Void) -> AuthSession {
        AuthSession(config: config, vault: vault, cache: GRDBChatCache.inMemory(),
                    send: send, now: Date.init, sleep: { _ in }, savedIdentity: savedIdentity, signedOut: signedOut)
    }
}
#endif
