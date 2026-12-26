import Foundation
import ZerosCore

/// One box of an opened step: what it ran, what came back, what it changed.
nonisolated struct SessionStepBox: Identifiable, Equatable, Sendable {
    enum Content: Equatable, Sendable {
        /// As typed, for the mono type.
        case command(String)
        /// What came back, for the mono type. `leftOut`: how many lines at its start aren't here; its end always is.
        case output(String, leftOut: Int)
        /// `more`: how many changed lines aren't here.
        case change([ToolDiff.Line], more: Int)
        /// What the step was asked with, one "name: value" a line, or an address.
        case input(String)
        /// As `output`, in red.
        case error(String, leftOut: Int)
        /// A thought, a message, or what a helper was asked or told.
        case words([SessionBlock])
        case pictures([SessionPicture])
    }

    /// Its place in the step, from 0: the same while output grows.
    let id: Int
    /// "Command", "Output", "Change", "Input", "Error", or nothing.
    let title: String?
    let content: Content
    /// All of it, also what isn't shown.
    let copyText: String
}

/// Works out a step's boxes. Call it when the step is opened, away from `body`: a row can hold a whole file.
nonisolated enum SessionStepBoxes {
    static func make(_ step: SessionStep) -> [SessionStepBox] { [] }
}
