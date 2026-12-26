import PhotosUI
import SwiftUI

/// Apple's photo picker as a panel from below, half as high as the page, with the chat still in use above it: pictures
/// from edge to edge, the newest first. A tap picks one, a second tap takes it out again, and one can be dragged up
/// into the chat. Zeros sees only what you pick, so iOS asks for no permission.
struct ComposerPhotosPanel: View {
    static let height: CGFloat = 312

    /// What is picked, in the order you tapped.
    @Binding var picked: [PhotosPickerItem]
    let limit: Int
    /// Nil without a camera.
    let camera: (() -> Void)?
    let close: () -> Void
    @State private var detent = PresentationDetent.height(Self.height)
    /// The larger picker has its pictures.
    @State private var isLargeReady = false

    private var isFull: Bool { detent == .large }

    var body: some View {
        // The buttons stand on the panel, not on the picker: that one gets larger once it has its pictures.
        Color.clear
            .overlay {
                // It makes room for the large one's bar at once, so its pictures only move, and don't jump.
                picker(isLarge: false).allowsHitTesting(!isLargeReady)
                    .offset(y: isFull ? Self.bar : 0).animation(.snappy(duration: 0.35), value: isFull)
            }
            .overlay {
                // Another picker, since one keeps what it was made with. What you picked stays picked. It is grey until
                // it has its pictures and doesn't say when, so the small one's stay in sight that long.
                if isFull {
                    picker(isLarge: true).opacity(isLargeReady ? 1 : 0).allowsHitTesting(isLargeReady)
                        .task {
                            try? await Task.sleep(for: .seconds(1.2))
                            guard !Task.isCancelled else { return }
                            withAnimation(.easeOut(duration: 0.25)) { isLargeReady = true }
                        }
                }
            }
            .overlay {
                if !isFull { ComposerPhotosButtons(close: close, camera: camera, search: { detent = .large }) }
            }
            .ignoresSafeArea()
            .presentationDetents([.height(Self.height), .large], selection: $detent)
            .presentationBackgroundInteraction(.enabled(upThrough: .height(Self.height)))
            .presentationDragIndicator(.visible)
            .presentationContentInteraction(.scrolls)
            .onChange(of: isFull) { isLargeReady = false }
    }

    /// How high the large picker's title and search field are.
    private static let bar: CGFloat = 110

    private func picker(isLarge: Bool) -> some View {
        PhotosPicker(selection: $picked, maxSelectionCount: limit, selectionBehavior: .continuousAndOrdered,
                     matching: .any(of: [.images, .videos]), preferredItemEncoding: .current,
                     photoLibrary: .shared()) { Text("Photos") }
            .photosPickerStyle(.inline)
            .photosPickerDisabledCapabilities(isLarge ? [.stagingArea, .selectionActions]
                                                      : [.collectionNavigation, .search, .stagingArea, .selectionActions])
            .photosPickerAccessoryVisibility(isLarge ? .automatic : .hidden, edges: .all)
            .ignoresSafeArea()
    }
}

/// The panel's three round buttons, of UIKit's glass. SwiftUI's stood outside of the panel on iOS 26.5, over the clock:
/// it lays glass out on the whole screen while the panel is only half as high.
private struct ComposerPhotosButtons: UIViewRepresentable {
    let close: () -> Void
    let camera: (() -> Void)?
    let search: () -> Void

    func makeUIView(context: Context) -> Buttons { Buttons() }

    func updateUIView(_ view: Buttons, context: Context) {
        view.actions = ["photos-close": close, "photos-search": search]
        view.actions["photos-camera"] = camera
    }

    final class Buttons: UIView {
        var actions: [String: () -> Void] = [:] {
            didSet { camera.isHidden = actions["photos-camera"] == nil }
        }
        private lazy var close = button("lucide-x", String(localized: "Close"), id: "photos-close")
        private lazy var camera = button("lucide-camera", String(localized: "Camera"), id: "photos-camera")
        private lazy var search = button("lucide-search", String(localized: "Search"), id: "photos-search")
        private static let side: CGFloat = 46, edge: CGFloat = 14

        private func button(_ image: String, _ label: String, id: String) -> UIButton {
            var look = UIButton.Configuration.glass()
            look.image = UIImage(named: image)
            look.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 17)
            look.baseForegroundColor = UIColor(ZerosColor.ink)
            look.cornerStyle = .capsule
            look.contentInsets = .zero
            let button = UIButton(configuration: look, primaryAction: UIAction { [weak self] _ in self?.actions[id]?() })
            button.accessibilityLabel = label
            button.accessibilityIdentifier = id
            addSubview(button)
            return button
        }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            setNeedsLayout()
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            let seen = seen.insetBy(dx: Self.edge, dy: Self.edge)
            guard window != nil, seen.width > 0, seen.height > 0 else { return }
            let size = CGSize(width: Self.side, height: Self.side)
            close.frame = CGRect(origin: seen.origin, size: size)
            camera.frame = CGRect(origin: CGPoint(x: seen.minX, y: seen.maxY - Self.side), size: size)
            search.frame = CGRect(origin: CGPoint(x: seen.maxX - Self.side, y: seen.maxY - Self.side), size: size)
        }

        /// The part of this view that lies within every view around it: the panel, also where this one is larger.
        private var seen: CGRect {
            var seen = bounds, around = superview
            while let view = around, !(view is UIWindow) {
                if !view.bounds.isEmpty { seen = seen.intersection(convert(view.bounds, from: view)) }
                around = view.superview
            }
            return seen
        }

        /// The pictures between the buttons stay in reach.
        override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
            let hit = super.hitTest(point, with: event)
            return hit === self ? nil : hit
        }
    }
}
