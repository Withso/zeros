import SwiftUI
import UIKit
import UniformTypeIdentifiers
import ZerosCore

/// What you hold over the chat.
struct ComposerHover: Equatable {
    /// Why it can't be let go here, "Zip files can't be attached"; nil when it can.
    var refusal: String?
}

/// Marks a tile that you move, so the chat doesn't take it for something new.
struct ComposerTileDrag {
    let id: String

    static func isIn(_ session: any UIDropSession) -> Bool {
        session.items.contains { $0.localObject is ComposerTileDrag }
    }
}

/// Takes what you drop anywhere on the chat: out of the photos panel, a fresh screenshot, Photos, Files, Safari, Mail.
/// The lifting, the picture under your finger, the green plus with its count and the way back are Apple's; this says
/// where it may land, and where each picture flies to.
struct ComposerDropCatcher: UIViewRepresentable {
    /// Nil once nothing is held over the chat any more.
    let hover: (ComposerHover?) -> Void
    /// Reads what was let go and answers with one id for each, in order. The system hands them over only during this call.
    let drop: ([NSItemProvider]) -> [String]
    /// The place of the dropped one's tile, in the window. Nil lets it shrink away where it was let go.
    let landing: (String) -> CGRect?
    /// It has arrived there, with what was seen flying, for the moment until its file is read.
    let landed: (String, UIImage?) -> Void

    func makeUIView(context: Context) -> Anchor {
        let anchor = Anchor()
        anchor.isUserInteractionEnabled = false
        anchor.interaction = UIDropInteraction(delegate: context.coordinator)
        return anchor
    }

    func updateUIView(_ anchor: Anchor, context: Context) { context.coordinator.catcher = self }

    static func dismantleUIView(_ anchor: Anchor, coordinator: Coordinator) { anchor.place(on: nil) }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    /// Puts the interaction on the whole page, its bar at the top included. A sheet lies beside the page and not in it,
    /// so what you still hold over the photos panel isn't over the chat yet.
    final class Anchor: UIView {
        fileprivate var interaction: UIDropInteraction?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            place(on: window == nil ? nil : page)
        }

        fileprivate func place(on view: UIView?) {
            guard let interaction, interaction.view !== view else { return }
            interaction.view?.removeInteraction(interaction)
            view?.addInteraction(interaction)
        }

        private var page: UIView? {
            var responder: UIResponder? = self
            var page: UIView?
            while let next = responder?.next {
                if let controller = next as? UIViewController {
                    page = controller.navigationController?.view ?? controller.viewIfLoaded ?? page
                    if controller.navigationController != nil { break }
                }
                responder = next
            }
            return page
        }
    }

    @MainActor final class Coordinator: NSObject, UIDropInteractionDelegate {
        fileprivate var catcher: ComposerDropCatcher
        private var hover: ComposerHover?
        /// The dropped ones' ids, by the item that brought each.
        private var ids: [ObjectIdentifier: String] = [:]
        /// What each looked like when it was let go, by its id.
        private var looks: [String: UIImage] = [:]

        init(_ catcher: ComposerDropCatcher) { self.catcher = catcher }

        private func show(_ hover: ComposerHover?) {
            guard hover != self.hover else { return }
            self.hover = hover
            catcher.hover(hover)
        }

        func dropInteraction(_ interaction: UIDropInteraction, canHandle session: any UIDropSession) -> Bool {
            // A tile that changes its place stays in its row.
            !session.items.isEmpty && !ComposerTileDrag.isIn(session)
        }

        func dropInteraction(_ interaction: UIDropInteraction,
                             sessionDidUpdate session: any UIDropSession) -> UIDropProposal {
            let hover = ComposerHover(refusal: Self.refusal(session.items.map(\.itemProvider)))
            show(hover)
            return UIDropProposal(operation: hover.refusal == nil ? .copy : .cancel)
        }

        func dropInteraction(_ interaction: UIDropInteraction, sessionDidExit session: any UIDropSession) { show(nil) }

        func dropInteraction(_ interaction: UIDropInteraction, sessionDidEnd session: any UIDropSession) { show(nil) }

        func dropInteraction(_ interaction: UIDropInteraction, performDrop session: any UIDropSession) {
            ids = Dictionary(zip(session.items.map(ObjectIdentifier.init), catcher.drop(session.items.map(\.itemProvider))),
                             uniquingKeysWith: { first, _ in first })
            show(nil)
        }

        func dropInteraction(_ interaction: UIDropInteraction, previewForDropping item: UIDragItem,
                             withDefault preview: UITargetedDragPreview) -> UITargetedDragPreview? {
            guard !UIAccessibility.isReduceMotionEnabled, let page = interaction.view,
                  let place = ids[ObjectIdentifier(item)].flatMap(catcher.landing) else { return preview }
            let size = preview.view.bounds.size
            guard size.width > 0, size.height > 0 else { return preview }
            if let id = ids[ObjectIdentifier(item)] { looks[id] = Self.look(of: preview.view) }
            // The tile shows the middle of the picture, so its shorter side fills the tile, and the rest goes on the way.
            let scale = max(place.width / size.width, place.height / size.height)
            let shown = CGSize(width: place.width / scale, height: place.height / scale)
            let parameters = UIDragPreviewParameters()
            parameters.backgroundColor = .clear
            parameters.visiblePath = UIBezierPath(
                roundedRect: CGRect(x: (size.width - shown.width) / 2, y: (size.height - shown.height) / 2,
                                    width: shown.width, height: shown.height),
                cornerRadius: ComposerSize.tileCorner / scale)
            let center = page.convert(CGPoint(x: place.midX, y: place.midY), from: nil)
            return UITargetedDragPreview(view: preview.view, parameters: parameters, target: UIDragPreviewTarget(
                container: page, center: center, transform: CGAffineTransform(scaleX: scale, y: scale)))
        }

        /// Nil when the system draws it where this app can't see it.
        private static func look(of view: UIView) -> UIImage? {
            let format = UIGraphicsImageRendererFormat.preferred()
            format.opaque = false
            let look = UIGraphicsImageRenderer(bounds: view.bounds, format: format).image { context in
                if !view.drawHierarchy(in: view.bounds, afterScreenUpdates: false) { view.layer.render(in: context.cgContext) }
            }
            // One pixel of the whole picture: clear when nothing was drawn.
            var pixel: [UInt8] = [0, 0, 0, 0]
            guard let whole = look.cgImage,
                  let small = CGContext(data: &pixel, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
                                        space: CGColorSpaceCreateDeviceRGB(),
                                        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
            small.draw(whole, in: CGRect(x: 0, y: 0, width: 1, height: 1))
            return pixel[3] > 200 ? look : nil
        }

        func dropInteraction(_ interaction: UIDropInteraction, item: UIDragItem,
                             willAnimateDropWith animator: any UIDragAnimating) {
            guard let id = ids[ObjectIdentifier(item)] else { return }
            animator.addCompletion { [weak self] _ in self?.land(id) }
        }

        func dropInteraction(_ interaction: UIDropInteraction, concludeDrop session: any UIDropSession) {
            // Whatever didn't fly is there all the same.
            for id in ids.values { land(id) }
            ids = [:]
        }

        private func land(_ id: String) { catcher.landed(id, looks.removeValue(forKey: id)) }

        /// Only when nothing you hold can go: next to one that can, a refused one becomes a tile that says so.
        static func refusal(_ providers: [NSItemProvider]) -> String? {
            let refused = providers.compactMap { provider -> String? in
                let name = ComposerProvider.name(provider)
                let type = ComposerProvider.type(provider)?.preferredMIMEType
                guard AttachmentPolicy.verdict(name: name, mimeType: type, size: 0) == .notAllowed else { return nil }
                return AttachmentPolicy.refusedKind(name)
            }
            guard let kind = refused.first, refused.count == providers.count else { return nil }
            let shown = refused.allSatisfy { $0 == kind } ? kind : "These files"
            return String(localized: "\(shown) can't be attached")
        }
    }
}

/// What a dropped, picked or pasted thing says about itself before it is read.
enum ComposerProvider {
    /// The kind that says most: a picture or film in a format agents read before the same one in another.
    static func type(_ provider: NSItemProvider) -> UTType? {
        let types = provider.registeredTypeIdentifiers.compactMap { UTType($0) }
        for wanted in [UTType.png, .jpeg, .gif, .webP, .image, .movie] {
            if let type = types.first(where: { $0.conforms(to: wanted) }) { return type }
        }
        return types.first { $0.conforms(to: .data) && !$0.isDynamic } ?? types.first
    }

    /// Its name with an ending, since a photo's own often has none.
    static func name(_ provider: NSItemProvider) -> String {
        let type = type(provider)
        let name = provider.suggestedName ?? ""
        let ending = type?.preferredFilenameExtension ?? ""
        guard !name.isEmpty else { return type?.conforms(to: .image) == true ? "Photo.\(ending)" : "File.\(ending)" }
        return (name as NSString).pathExtension.isEmpty && !ending.isEmpty ? "\(name).\(ending)" : name
    }
}

/// The whole chat as soft grey glass while you hold something over it, the title and its buttons above it.
struct ComposerDropGlass: View {
    let hover: ComposerHover?
    @State private var settled = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ZStack {
            if let hover {
                Rectangle().fill(.ultraThinMaterial)
                    .overlay {
                        LinearGradient(colors: [Color(white: 0.26, opacity: 0.66), Color(white: 0.33, opacity: 0.60),
                                                Color(white: 0.24, opacity: 0.70)], startPoint: .top, endPoint: .bottom)
                    }
                    .ignoresSafeArea()
                    .transition(.opacity)
                VStack(spacing: 8) {
                    Image(hover.refusal == nil ? "lucide-image" : "lucide-ban").font(.system(size: 22))
                    Text(hover.refusal ?? String(localized: "Drop to attach")).font(.body)
                }
                .foregroundStyle(Color(white: 0.784))
                .offset(y: settled || reduceMotion ? 0 : 8)
                .scaleEffect(settled || reduceMotion ? 1 : 0.96)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                .padding(.top, 170)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("composer-drop")
                .onAppear { withAnimation(.spring(duration: 0.4, bounce: 0.25)) { settled = true } }
                .onDisappear { settled = false }
                .transition(.opacity)
            }
        }
        .allowsHitTesting(false)
        .animation(.easeOut(duration: hover == nil ? 0.3 : 0.25), value: hover == nil)
        .sensoryFeedback(.impact(weight: .light), trigger: hover != nil) { _, now in now }
        .onChange(of: hover) { _, now in
            if let now { AccessibilityNotification.Announcement(now.refusal ?? String(localized: "Drop to attach")).post() }
        }
    }
}
