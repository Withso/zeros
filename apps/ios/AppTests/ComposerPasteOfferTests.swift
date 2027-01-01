import Foundation
import Testing
@testable import Zeros

/// The Paste button above the field comes for a picture copied since you were last in a chat, and goes when you used
/// it or wrote.
@MainActor struct ComposerPasteOfferTests {
    /// What is copied on the iPhone.
    @MainActor private final class Clipboard {
        var copies = 7
        var hasPicture = true
        /// Ends when a slow clipboard may answer.
        var wait: Task<Void, Never>?

        func answer() async -> ComposerPasteOffer.Copied {
            await wait?.value
            return .init(count: copies, isPicture: hasPicture)
        }

        func copy(picture: Bool) {
            copies += 1
            hasPicture = picture
        }
    }

    private let clipboard = Clipboard()
    private let defaults: UserDefaults

    init() throws { defaults = try #require(UserDefaults(suiteName: "paste-offer-" + UUID().uuidString)) }

    private func offer() -> ComposerPasteOffer {
        ComposerPasteOffer(read: { [clipboard] in await clipboard.answer() }, defaults: defaults)
    }

    @Test func aPictureCopiedWhileYouWereAwayIsOffered() async {
        let offer = offer()
        await offer.look().value
        // What was there before Zeros first looked is nothing new.
        #expect(!offer.isShown)
        await offer.checkForReplacement().value
        clipboard.copy(picture: true)
        await offer.look().value
        #expect(offer.isShown)
        offer.close()
        #expect(!offer.isShown)
        // Coming back doesn't offer the same picture again.
        await offer.checkForReplacement().value
        await offer.look().value
        #expect(!offer.isShown)
    }

    @Test func workspaceSendClearsAnOldOfferEvenBeforeChatAppears() async {
        let offer = offer()
        await offer.look().value
        clipboard.copy(picture: true)
        await offer.look().value
        #expect(offer.isShown)
        clipboard.copy(picture: true)
        offer.sentFromWorkspace()
        #expect(!offer.isShown)
        await offer.look().value
        #expect(!offer.isShown)
        clipboard.copy(picture: true)
        await offer.look().value
        #expect(offer.isShown)
    }

    @Test func theNewChatAppearingAfterSendIsStillTheSameVisit() async {
        let offer = offer()
        await offer.look().value
        clipboard.copy(picture: true)
        await offer.look().value
        #expect(offer.isShown)
        offer.sentFromWorkspace()
        // Finish both the send check and the presenting field's departure.
        await offer.checkForReplacement().value
        #expect(!offer.isShown)
        // The count can advance in the foreground without leaving to copy another picture.
        clipboard.copies += 1
        await offer.look(afterSend: true).value
        #expect(!offer.isShown)
        await offer.checkForReplacement().value
        clipboard.copy(picture: true)
        await offer.look().value
        #expect(offer.isShown)
    }

    @Test(arguments: [true, false])
    func secondVisitOnlyOffersAPictureCopiedBeforeTheWaitingCard(_ copiedWhileAway: Bool) async {
        let first = offer()
        first.sentFromWorkspace()
        await first.checkForReplacement().value

        if copiedWhileAway { clipboard.copy(picture: true) }
        let restored = offer()
        await restored.enteringWaitingSession()?.value
        if !copiedWhileAway { clipboard.copies += 1 }
        await restored.look(afterSend: true).value
        #expect(!restored.isShown)
        await restored.checkForReplacement().value
        await restored.look().value
        #expect(restored.isShown == copiedWhileAway)
        restored.close()
        await restored.look().value
        #expect(!restored.isShown)
    }

    @Test(arguments: ["original", "sent", "another visit"])
    func lateWaitingPictureBelongsOnlyToTheOriginalHandoff(_ action: String) async {
        let first = offer()
        first.sentFromWorkspace()
        await first.checkForReplacement().value
        clipboard.copy(picture: true)

        let (gate, open) = AsyncStream.makeStream(of: Void.self)
        clipboard.wait = Task { for await _ in gate {} }
        let restored = offer()
        let waiting = restored.enteringWaitingSession()
        let arrival = restored.look(afterSend: true)
        if action == "sent" { restored.sentFromWorkspace() }
        if action == "another visit" { restored.look(afterSend: true) }
        #expect(!restored.isShown)
        open.finish()
        await waiting?.value
        await arrival.value
        #expect(!restored.isShown)
        await restored.checkForReplacement().value
        await restored.look().value
        #expect(restored.isShown == (action == "original"))
    }

    @Test func anotherSendWhileWaitingClosesTheNewOffer() async {
        let first = offer()
        await first.look().value
        clipboard.copy(picture: true)
        let restored = offer()
        await restored.enteringWaitingSession()?.value
        restored.sentFromWorkspace()
        await restored.look(afterSend: true).value
        await restored.look().value
        #expect(!restored.isShown)
    }

    @Test func aSlowNewChatAppearanceCannotConsumeTheNextVisitsPicture() async {
        let offer = offer()
        await offer.look().value
        offer.sentFromWorkspace()
        await offer.checkForReplacement().value
        let (gate, open) = AsyncStream.makeStream(of: Void.self)
        clipboard.wait = Task { for await _ in gate {} }
        let appearance = offer.look(afterSend: true)
        let departure = offer.checkForReplacement()
        clipboard.copy(picture: true)
        let returned = offer.look()
        open.finish()
        await appearance.value
        await departure.value
        await returned.value
        #expect(offer.isShown)
    }

    @Test func wordsAreNotOffered() async {
        let offer = offer()
        await offer.look().value
        clipboard.copy(picture: true)
        await offer.look().value
        clipboard.copy(picture: false)
        await offer.look().value
        #expect(!offer.isShown)
    }

    @Test func theOfferStaysUntilYouUseIt() async {
        let offer = offer()
        await offer.look().value
        clipboard.copy(picture: true)
        await offer.look().value
        // Another chat, or a glance at the notifications.
        await offer.checkForReplacement().value
        await offer.look().value
        #expect(offer.isShown)
    }

    @Test func theUnusedPictureIsStillOfferedAfterRelaunch() async {
        let first = offer()
        await first.look().value
        clipboard.copy(picture: true)
        await first.look().value
        #expect(first.isShown)
        await first.checkForReplacement().value
        let next = offer()
        await next.look().value
        #expect(next.isShown)
        next.close()
        let last = offer()
        await last.look().value
        #expect(!last.isShown)
    }

    @Test func aLateDepartureCannotConsumeTheNextCopy() async {
        let offer = offer()
        await offer.look().value
        let (gate, open) = AsyncStream.makeStream(of: Void.self)
        clipboard.wait = Task { for await _ in gate {} }
        let departure = offer.checkForReplacement()
        clipboard.copy(picture: true)
        let returned = offer.look()
        open.finish()
        await departure.value
        await returned.value
        #expect(offer.isShown)
    }

    @Test func aReplacementWhileLeavingDoesNotInheritTheOffer() async {
        let offer = offer()
        await offer.look().value
        clipboard.copy(picture: true)
        await offer.look().value
        #expect(offer.isShown)
        clipboard.copy(picture: false)
        await offer.checkForReplacement().value
        await offer.look().value
        #expect(!offer.isShown)
    }

    @Test func aCountThatGoesUpWhileYouAreHereIsNothingNew() async {
        let offer = offer()
        await offer.look().value
        clipboard.copies += 1
        await offer.checkForReplacement().value
        await offer.look().value
        #expect(!offer.isShown)
    }

    @Test func aPictureIsOfferedAfterZerosWasClosed() async {
        let before = offer()
        await before.look().value
        await before.checkForReplacement().value
        clipboard.copy(picture: true)
        let after = offer()
        await after.look().value
        #expect(after.isShown)
    }

    @Test func aSlowClipboardHoldsNothingUpAndItsLateAnswerShowsNothing() async {
        let offer = offer()
        await offer.look().value
        clipboard.copy(picture: true)
        let (gate, open) = AsyncStream.makeStream(of: Void.self)
        clipboard.wait = Task { for await _ in gate {} }
        let answer = offer.look()
        #expect(!offer.isShown)
        // You write before the clipboard answers.
        offer.close()
        open.finish()
        await answer.value
        #expect(!offer.isShown)
        await offer.look().value
        #expect(!offer.isShown)
    }

    @Test func aLookupStartedBeforeSendCannotReopenThePictureInTheNewChat() async {
        let offer = offer()
        await offer.look().value
        clipboard.copy(picture: true)
        let (gate, open) = AsyncStream.makeStream(of: Void.self)
        clipboard.wait = Task { for await _ in gate {} }
        let previous = offer.look()
        offer.sentFromWorkspace()
        let destination = offer.look()
        open.finish()
        await previous.value
        await destination.value
        #expect(!offer.isShown)
        clipboard.copy(picture: true)
        await offer.look().value
        #expect(offer.isShown)
    }

    @Test func relaunchAfterSendOnlyOffersANewerPicture() async {
        let source = offer()
        await source.look().value
        clipboard.copy(picture: true)
        await source.look().value
        #expect(source.isShown)
        source.sentFromWorkspace()
        await source.look().value
        let reopened = offer()
        await reopened.look().value
        #expect(!reopened.isShown)
        clipboard.copy(picture: true)
        await reopened.look().value
        #expect(reopened.isShown)
    }
}
