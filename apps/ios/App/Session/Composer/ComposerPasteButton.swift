import SwiftUI
import UIKit

/// Apple's own Paste button above the field. A tap on it counts as your yes, so iOS doesn't ask whether Zeros may read
/// what you copied; that holds only for Apple's button, whose words, icon and size are Apple's too.
struct ComposerPasteButton: UIViewRepresentable {
    let paste: ([NSItemProvider]) -> Void

    func makeUIView(context: Context) -> UIPasteControl {
        let look = UIPasteControl.Configuration()
        look.displayMode = .iconAndLabel
        look.cornerStyle = .capsule
        look.baseBackgroundColor = UIColor(ZerosColor.ink)
        look.baseForegroundColor = UIColor(ZerosColor.canvas)
        let button = UIPasteControl(configuration: look)
        button.target = context.coordinator
        return button
    }

    func updateUIView(_ button: UIPasteControl, context: Context) { context.coordinator.take = paste }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView button: UIPasteControl, context: Context) -> CGSize? {
        let size = button.intrinsicContentSize
        return CGSize(width: size.width, height: max(38, size.height))
    }

    func makeCoordinator() -> Coordinator { Coordinator(paste) }

    /// Takes the pictures. The button is grey while nothing copied is one.
    final class Coordinator: UIResponder {
        fileprivate var take: ([NSItemProvider]) -> Void

        init(_ take: @escaping ([NSItemProvider]) -> Void) {
            self.take = take
            super.init()
            pasteConfiguration = UIPasteConfiguration(forAccepting: UIImage.self)
        }

        override func paste(itemProviders: [NSItemProvider]) { take(itemProviders) }
    }
}

extension ComposerPasteOffer {
    /// The clipboard can keep you waiting, for example while it asks your Mac. So it gets a thread of its own.
    private nonisolated static let clipboard = DispatchQueue(label: "composer-clipboard", qos: .userInitiated)

    #if DEBUG
    /// Takes away what an earlier test copied.
    nonisolated static func forget() async {
        await withCheckedContinuation { done in
            clipboard.async {
                UIPasteboard.general.items = []
                done.resume()
            }
        }
    }
    #endif

    /// For what you copy anywhere on this iPhone.
    convenience init() {
        self.init(read: {
            await withCheckedContinuation { answer in
                Self.clipboard.async {
                    let board = UIPasteboard.general
                    answer.resume(returning: Copied(count: board.changeCount, isPicture: board.hasImages))
                }
            }
        })
    }
}

extension View {
    /// Tells the offer when this chat opens, when you leave it, and when you come back.
    func offersPaste(_ offer: ComposerPasteOffer, in chat: ChatStore? = nil) -> some View {
        modifier(PasteOffering(offer: offer, chat: chat))
    }
}

private struct PasteOffering: ViewModifier {
    let offer: ComposerPasteOffer
    let chat: ChatStore?
    @Environment(\.scenePhase) private var scenePhase

    func body(content: Content) -> some View {
        content
            .onAppear {
                offer.look(afterSend: chat?.openingAfterSend == true)
                chat?.openingAfterSend = false
            }
            .onDisappear { offer.checkForReplacement() }
            .onReceive(NotificationCenter.default.publisher(for: UIPasteboard.changedNotification)) { _ in
                if scenePhase == .active, offer.isShown { offer.checkForReplacement() }
            }
            .onChange(of: scenePhase) { before, now in
                if before == .active { offer.checkForReplacement() }
                if now == .active { offer.look() }
            }
    }
}
