import Foundation
import Observation

/// Whether Apple's Paste button stands above the field: a picture was copied since you were last here. One for the
/// whole app, so a picture you don't want in this chat is still offered in the next. It reads only how often something
/// was copied and whether that is a picture; iOS neither asks you about that nor shows a notice.
@Observable final class ComposerPasteOffer {
    /// What is copied on this iPhone.
    nonisolated struct Copied: Equatable, Sendable {
        /// How often something was copied since the iPhone started.
        var count: Int
        var isPicture: Bool
    }

    private(set) var isShown = false
    @ObservationIgnored private let read: @Sendable () async -> Copied
    @ObservationIgnored private let defaults: UserDefaults
    /// The last question to the clipboard. Its answer can take seconds, so the screen never waits for it.
    @ObservationIgnored private var asking: Task<Void, Never>?
    /// How often the offer was closed: an answer that comes after that shows nothing.
    @ObservationIgnored private var closes = 0
    private static let key = "composer-copies-seen"

    init(read: @escaping @Sendable () async -> Copied, defaults: UserDefaults = .standard) {
        self.read = read
        self.defaults = defaults
    }

    /// The count when you were last here, also after Zeros was closed.
    private var seen: Int? {
        get { defaults.object(forKey: Self.key) as? Int }
        set { defaults.set(newValue, forKey: Self.key) }
    }

    /// A chat opened, or you came back to it.
    @discardableResult func look() -> Task<Void, Never> {
        let before = closes
        return ask { offer, now in
            if !now.isPicture { offer.isShown = false }
            else if let seen = offer.seen, now.count != seen { offer.isShown = offer.closes == before }
            offer.seen = now.count
        }
    }

    /// You leave the chat. The count can also go up by itself while you write, so it is read again here.
    @discardableResult func leave() -> Task<Void, Never> {
        ask { offer, now in
            if offer.seen != now.count { offer.isShown = false }
            offer.seen = now.count
        }
    }

    func close() {
        closes += 1
        isShown = false
    }

    /// One question after the other, so the answers come in the order of what you did.
    private func ask(_ then: @escaping (ComposerPasteOffer, Copied) -> Void) -> Task<Void, Never> {
        let earlier = asking, read = read
        let task = Task { [weak self] in
            await earlier?.value
            let now = await read()
            if let self { then(self, now) }
        }
        asking = task
        return task
    }
}
