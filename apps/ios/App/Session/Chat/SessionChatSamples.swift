#if DEBUG
import Foundation
import ZerosCore

extension SessionSample {
    nonisolated static func chat(_ name: String) -> SessionSample? {
<<<<<<< HEAD
        timeline(name) ?? text(name) ?? steps(name) ?? helpers(name) ?? media(name)
=======
        switch name {
        default: nil
        }
>>>>>>> origin/main
    }
}
#endif
