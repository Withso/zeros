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
    /// An unfinished count from the way out must not consume a new picture on the way back.
    @ObservationIgnored private var visit = 0
    /// The handoff can take this check before its answer arrives. Clipboard
    /// reads run in order, so the count is ready by the time we compare it.
    private final class WaitingPicture { var count: Int? }
    @ObservationIgnored private var beforeWaiting: WaitingPicture?
    private static let key = "composer-copies-seen"
    private static let pendingKey = "composer-picture-offered"

    init(read: @escaping @Sendable () async -> Copied, defaults: UserDefaults = .standard) {
        self.read = read
        self.defaults = defaults
        pending = defaults.object(forKey: Self.pendingKey) as? Int
    }

    /// The count when you were last here, also after Zeros was closed.
    private var seen: Int? {
        get { defaults.object(forKey: Self.key) as? Int }
        set { defaults.set(newValue, forKey: Self.key) }
    }

    /// Save only the change count. After a restart, show nothing until it matches the clipboard again.
    @ObservationIgnored private var pending: Int? {
        didSet {
            if oldValue != pending { defaults.set(pending, forKey: Self.pendingKey) }
            isShown = pending != nil
        }
    }

    /// Only the first look after relaunch can distinguish a copy made while away
    /// from a count change while the waiting card is already on screen.
    @discardableResult func enteringWaitingSession() -> Task<Void, Never>? {
        guard asking == nil, closes == 0, let seen else { return nil }
        let picture = WaitingPicture()
        beforeWaiting = picture
        return ask { _, now in
            if now.isPicture, now.count != seen { picture.count = now.count }
        }
    }

    /// A chat opened, or you came back to it.
    @discardableResult func look(afterSend: Bool = false) -> Task<Void, Never> {
        visit += 1
        // The count can advance between Send and the new field appearing, still
        // in the same visit. A slow answer must leave the next visit alone.
        if afterSend {
            let earlier = beforeWaiting
            close()
            return checkForReplacement(keeping: earlier)
        }
        beforeWaiting = nil
        let before = closes
        return ask { offer, now in
            let fresh = offer.seen.map { $0 != now.count } ?? false
            let wanted = offer.closes == before && now.isPicture && (fresh || offer.pending == now.count)
            offer.pending = wanted ? now.count : nil
            offer.seen = now.count
        }
    }

    /// A copy in Zeros, or one last check on the way out. The count can go up by itself while you write.
    @discardableResult func checkForReplacement() -> Task<Void, Never> {
        checkForReplacement(keeping: nil)
    }

    private func checkForReplacement(keeping earlier: WaitingPicture?) -> Task<Void, Never> {
        ask { [visit, closes] offer, now in
            guard visit == offer.visit else { return }
            if now.isPicture, now.count == earlier?.count, closes == offer.closes {
                // Keep the count for the next visit, leaving the just-sent field clear.
                offer.pending = now.count
                offer.isShown = false
            } else if !now.isPicture || offer.pending != now.count {
                offer.pending = nil
            }
            offer.seen = now.count
        }
    }

    /// A workspace send can precede the chat's first clipboard check. Count the
    /// current picture as seen, including when that check is still in flight.
    func sentFromWorkspace() {
        close()
        _ = ask { offer, now in offer.seen = now.count }
    }

    func close() {
        beforeWaiting = nil
        closes += 1
        if pending != nil { pending = nil }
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
