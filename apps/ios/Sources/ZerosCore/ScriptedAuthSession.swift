#if DEBUG
import Foundation

private final class VolatileAuthVault: AuthVault, @unchecked Sendable {
    private let lock = NSLock()
    private var record: AuthRecord?
    func read() throws -> AuthRecord? { lock.withLock { record } }
    func write(_ value: AuthRecord?) throws { lock.withLock { record = value } }
}

extension AuthSession {
    public static func scripted(config: NativeAuthConfig, configuration: URLSessionConfiguration,
                                now: @escaping @Sendable () -> Date = Date.init,
                                signedOut: @escaping @Sendable () async -> Void) -> AuthSession {
        let network = NativeAuthNetwork(configuration: configuration)
        return AuthSession(config: config, vault: VolatileAuthVault(), cache: GRDBChatCache.inMemory(),
                           send: network.send, events: network.events, now: now, sleep: { _ in }, signedOut: signedOut)
    }

    public static func scripted(config: NativeAuthConfig,
                                send: @escaping @Sendable (URLRequest) async throws -> (Data, HTTPURLResponse),
                                signedOut: @escaping @Sendable () async -> Void) -> AuthSession {
        AuthSession(config: config, vault: VolatileAuthVault(), cache: GRDBChatCache.inMemory(),
                    send: send, now: Date.init, sleep: { _ in }, signedOut: signedOut)
    }
}
#endif
