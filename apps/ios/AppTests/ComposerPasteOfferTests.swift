import Foundation
import Testing
@testable import Zeros

/// The Paste button above the field comes for a picture copied since you were last in a chat, and goes when you used
/// it or wrote.
@MainActor struct ComposerPasteOfferTests {
    /// What is copied on the iPhone.
    private final class Clipboard {
        var copies = 7
        var hasPicture = true

        func copy(picture: Bool) {
            copies += 1
            hasPicture = picture
        }
    }

    private let clipboard = Clipboard()
    private let defaults: UserDefaults

    init() throws { defaults = try #require(UserDefaults(suiteName: "paste-offer-" + UUID().uuidString)) }

    private func offer() -> ComposerPasteOffer {
        ComposerPasteOffer(copies: { [clipboard] in clipboard.copies },
                           hasPicture: { [clipboard] in clipboard.hasPicture }, defaults: defaults)
    }

    @Test func aPictureCopiedWhileYouWereAwayIsOffered() {
        let offer = offer()
        offer.look()
        // What was there before Zeros first looked is nothing new.
        #expect(!offer.isShown)
        offer.leave()
        clipboard.copy(picture: true)
        offer.look()
        #expect(offer.isShown)
        offer.close()
        #expect(!offer.isShown)
        // Coming back doesn't offer the same picture again.
        offer.leave()
        offer.look()
        #expect(!offer.isShown)
    }

    @Test func wordsAreNotOffered() {
        let offer = offer()
        offer.look()
        clipboard.copy(picture: true)
        offer.look()
        clipboard.copy(picture: false)
        offer.look()
        #expect(!offer.isShown)
    }

    @Test func theOfferStaysUntilYouUseIt() {
        let offer = offer()
        offer.look()
        clipboard.copy(picture: true)
        offer.look()
        // Another chat, or a glance at the notifications.
        offer.leave()
        offer.look()
        #expect(offer.isShown)
    }

    @Test func aCountThatGoesUpWhileYouAreHereIsNothingNew() {
        let offer = offer()
        offer.look()
        clipboard.copies += 1
        offer.leave()
        offer.look()
        #expect(!offer.isShown)
    }

    @Test func aPictureIsOfferedAfterZerosWasClosed() {
        let before = offer()
        before.look()
        before.leave()
        clipboard.copy(picture: true)
        let after = offer()
        after.look()
        #expect(after.isShown)
    }
}
