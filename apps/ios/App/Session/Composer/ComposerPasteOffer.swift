import Foundation
import Observation

/// Whether Apple's Paste button stands above the field: a picture was copied since you were last here. One for the
/// whole app, so a picture you don't want in this chat is still offered in the next. It reads only how often something
/// was copied and whether that is a picture; iOS neither asks you about that nor shows a notice.
@Observable final class ComposerPasteOffer {
    private(set) var isShown = false
    @ObservationIgnored private let copies: () -> Int
    @ObservationIgnored private let hasPicture: () -> Bool
    @ObservationIgnored private let defaults: UserDefaults
    private static let key = "composer-copies-seen"

    init(copies: @escaping () -> Int, hasPicture: @escaping () -> Bool, defaults: UserDefaults = .standard) {
        self.copies = copies
        self.hasPicture = hasPicture
        self.defaults = defaults
    }

    /// The count when you were last here, also after Zeros was closed.
    private var seen: Int? {
        get { defaults.object(forKey: Self.key) as? Int }
        set { defaults.set(newValue, forKey: Self.key) }
    }

    /// A chat opened, or you came back to it.
    func look() {
        let now = copies()
        if let seen, now != seen { isShown = hasPicture() }
        seen = now
    }

    /// You leave the chat. The count can also go up by itself while you write, so it is read again here.
    func leave() { seen = copies() }

    /// You pasted, you write, or Zeros is no longer on the screen.
    func close() { isShown = false }
}
