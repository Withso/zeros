import Foundation

protocol RelayPrivate: CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {}

extension RelayPrivate {
    var description: String { "<private>" }
    var debugDescription: String { description }
    var customMirror: Mirror { Mirror(self, children: [:]) }
}

enum DeviceKeyError: Error, Equatable {
    case unavailable
    #if targetEnvironment(simulator)
    case add(Int32), read(Int32), delete(Int32)
    #endif
}

struct DeviceSigner: Sendable, RelayPrivate {
    let publicKey: Data
    let current: @Sendable () async -> Bool
    let sign: @Sendable (Data) async throws -> Data
}
