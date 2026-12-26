#if DEBUG
import Foundation
import ZerosCore

extension SessionSample {
    nonisolated static func chats(_ name: String) -> SessionSample? {
        switch name {
        default: changes(name) ?? notices(name)
        }
    }
}
#endif
