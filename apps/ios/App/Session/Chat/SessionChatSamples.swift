#if DEBUG
import Foundation
import ZerosCore

extension SessionSample {
    nonisolated static func chat(_ name: String) -> SessionSample? {
        timeline(name) ?? text(name) ?? steps(name) ?? helpers(name) ?? media(name) ?? shown(name)
    }
}
#endif
