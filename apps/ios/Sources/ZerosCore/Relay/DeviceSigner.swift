import Foundation

protocol RelayPrivate: CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {}

extension RelayPrivate {
    var description: String { "<private>" }
    var debugDescription: String { description }
    var customMirror: Mirror { Mirror(self, children: [:]) }
}

enum DeviceKeyError: Error { case unavailable }

struct DeviceSigner: Sendable, RelayPrivate {
    let publicKey: Data
    let current: @Sendable () async -> Bool
    let sign: @Sendable (Data) async throws -> Data
}
