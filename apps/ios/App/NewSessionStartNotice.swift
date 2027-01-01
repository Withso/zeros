import Foundation

/// One decision for both the waiting screen and the field. A potentially accepted
/// request can only be checked or recovered in its own workspace.
enum NewSessionStartNotice: Equatable {
    case closed(Int)
    case kept(Int)
    case unchecked(Int)
    case target(String?)

    var message: String {
        switch self {
        case .closed(let number): String(localized: "#\(String(number)) isn’t open any more.")
        case .kept(let number): String(localized: "#\(String(number)) was closed after the workspace was made.")
        case .unchecked(let number): String(localized: "Couldn’t check #\(String(number)).")
        case .target(let name?): String(localized: "Couldn’t check the branch to merge into for \(name).")
        case .target(nil): String(localized: "Couldn’t check the branch to merge into.")
        }
    }

    var buttonID: String {
        switch self {
        case .kept: "open-unsent"
        case .closed, .target: "start-replace"
        case .unchecked: "start-recheck"
        }
    }

    var button: String {
        switch self {
        case .closed, .target: String(localized: "Pick another")
        case .kept: String(localized: "Open session")
        case .unchecked: String(localized: "Check again")
        }
    }
}
