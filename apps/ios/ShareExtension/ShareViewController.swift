import Intents
import SwiftUI
import UIKit
import ZerosCore

/// "Zeros" in the share sheet of another app. What you share goes into the folder this extension has in common with the
/// app, and the app sends it when it opens: only the app can sign in, and only it is connected to your workspaces.
@objc(ShareViewController)
final class ShareViewController: UIViewController, UIAdaptivePresentationControllerDelegate {
    /// The extension's own name behind the app's: "build.zeros.ios.share".
    private let inbox = Bundle.main.bundleIdentifier
        .flatMap { AppChannel(rawValue: String($0.dropLast(".share".count))) }.flatMap { SharedInbox(channel: $0) }
    private var intake: ShareIntake?
    private var isSending = false

    override init(nibName nibNameOrNil: String?, bundle nibBundleOrNil: Bundle?) {
        super.init(nibName: nibNameOrNil, bundle: nibBundleOrNil)
        // Without a card of its own from iOS, so the other app stays in sight around our small sheet.
        modalPresentationStyle = .fullScreen
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError("init(coder:) is never used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .clear
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard intake == nil else { return }
        let intake = ShareIntake()
        self.intake = intake
        Task {
            let asked = (extensionContext?.intent as? INSendMessageIntent)?.conversationIdentifier
            let share = ComposerShare(chats: await inbox?.chats() ?? [], asked: asked)
            show(share, intake)
            let brought = (extensionContext?.inputItems as? [NSExtensionItem] ?? []).flatMap { $0.attachments ?? [] }
            intake.read(brought, into: share)
        }
    }

    private func show(_ share: ComposerShare, _ intake: ShareIntake) {
        let sheet = UIHostingController(rootView: Content(
            share: share, intake: intake, close: { [weak self] in self?.leave() },
            send: { [weak self] in self?.send(share, intake) }))
        sheet.overrideUserInterfaceStyle = .dark
        sheet.sheetPresentationController?.detents = [
            .custom(identifier: .init("share")) { min(ComposerShareSheet.height, $0.maximumDetentValue) }, .large(),
        ]
        sheet.sheetPresentationController?.prefersGrabberVisible = true
        sheet.presentationController?.delegate = self
        present(sheet, animated: true)
    }

    private struct Content: View {
        let share: ComposerShare
        let intake: ShareIntake
        let close: () -> Void
        let send: () -> Void

        var body: some View {
            ComposerShareSheet(share: share, pictures: intake.pictures, remove: { id in
                share.remove(id)
                intake.discard(id)
            }, close: close, send: send)
            // Outside an app nothing says that the sheet is in use, and the loader would stand still.
            .environment(\.scenePhase, .active)
        }
    }

    private func send(_ share: ComposerShare, _ intake: ShareIntake) {
        guard !isSending, let inbox, let message = share.message(at: Date()),
              let chat = share.chats.first(where: { $0.id == share.chosen }) else { return }
        isSending = true
        Task {
            do {
                try await inbox.add(message, from: intake.folder)
                ShareSuggestions.sent(to: chat)
                leave(sent: true)
            } catch {
                isSending = false
                // A chat you lost meanwhile isn't there any more. Anything else, you can try again.
                share.offer(await inbox.chats())
                UINotificationFeedbackGenerator().notificationOccurred(.error)
            }
        }
    }

    private func leave(sent: Bool = false) {
        dismiss(animated: true) { self.end(sent: sent) }
    }

    /// You pulled the sheet down.
    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) { end(sent: false) }

    private func end(sent: Bool) {
        intake?.discard()
        if sent {
            extensionContext?.completeRequest(returningItems: nil)
        } else {
            extensionContext?.cancelRequest(withError: CocoaError(.userCancelled))
        }
    }
}
