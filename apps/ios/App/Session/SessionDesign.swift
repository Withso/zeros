import Foundation

/// The new session screens are built part by part beside today's. Until the last part is there nobody gets them: only a
/// build for development opens them, with `-new-session`.
enum SessionDesign {
    static let isOn: Bool = {
        #if DEBUG
        ProcessInfo.processInfo.arguments.contains("-new-session")
        #else
        false
        #endif
    }()
}

/// The sizes every part of a session shares, in points at the default text size.
enum SessionMetrics {
    /// The chat's text from the screen's sides.
    static let margin: CGFloat = 20
    /// The message field and the cards above it, from the screen's sides, and while you write.
    static let dockMargin: CGFloat = 14
    static let dockMarginWriting: CGFloat = 10
    /// Between two cards, and between the last card and the message field.
    static let dockGap: CGFloat = 8
}
