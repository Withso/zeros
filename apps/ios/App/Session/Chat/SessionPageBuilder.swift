import Foundation
import ZerosCore

nonisolated extension SessionPage {
    /// Works the chat out of its rows, oldest first. `blocks` hands back an answer's parts, read once for each text.
    static func make(_ rows: [SessionRow], _ inputs: SessionPageInputs, startsHere: Bool,
                     blocks: (_ id: String, _ text: String) -> [SessionBlock]) -> SessionPage {
        SessionPage(startsHere: startsHere)
    }
}
