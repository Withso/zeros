import CryptoKit
import Foundation

/// UUIDv5 shared with Android. Only automatic continuations compete for this one message ID.
nonisolated enum ContinuationID {
    private static let namespace = UUID(uuidString: "6f3c1c5e-8a0b-4d53-9b1e-2f7c4a90d6e1")!

    static func make(chat: String, turn: String) -> String {
        var name = withUnsafeBytes(of: namespace.uuid) { Data($0) }
        name.append(contentsOf: "continue\n\(chat)\n\(turn)".utf8)
        var bytes = Array(Insecure.SHA1.hash(data: name).prefix(16))
        bytes[6] = (bytes[6] & 0x0f) | 0x50
        bytes[8] = (bytes[8] & 0x3f) | 0x80
        return UUID(uuid: (bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
                           bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]))
            .uuidString.lowercased()
    }
}
