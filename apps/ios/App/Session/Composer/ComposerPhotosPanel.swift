import PhotosUI
import SwiftUI

/// Apple's photo picker as a panel from below, half as high as the page, with the chat still in use above it: pictures
/// from edge to edge, the newest first. A tap picks one, a second tap takes it out again, and one can be dragged up
/// into the chat. Zeros sees only what you pick, so iOS asks for no permission.
struct ComposerPhotosPanel: View {
    static let height: CGFloat = 312
    /// Its upper edge above the screen's bottom: Apple adds the strip with the handle, and leaves some room below.
    static let top: CGFloat = height + 28, margin: CGFloat = 8

    /// What is picked, in the order you tapped.
    @Binding var picked: [PhotosPickerItem]
    let limit: Int
    /// Nil without a camera.
    let camera: (() -> Void)?
    let close: () -> Void
    /// How high it stands, counted from the screen's bottom, for what has to stay above it.
    let measured: (CGFloat) -> Void
    @State private var detent = PresentationDetent.height(Self.height)
    /// The panel in the window while it is half as high as the page. Once Apple's picker has its pictures, the views
    /// in the panel are as large as the screen, and can't tell any more where it is.
    @State private var place: CGRect?
    /// The larger picker has its pictures.
    @State private var isLargeReady = false
    /// Turned on its side, the phone is too low for half a page: the panel fills it.
    @Environment(\.verticalSizeClass) private var heightClass

    private var isFull: Bool { detent == .large }

    var body: some View {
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
                if !isFull {
                    ComposerPhotosButtons(place: heightClass == .compact ? nil : place, isHalf: heightClass != .compact, close: close,
                                          camera: camera, search: { detent = .large })
                }
            }
            .background { ComposerPlaceReader { read($0) } }
            .ignoresSafeArea()
            .presentationDetents([.height(Self.height), .large], selection: $detent)
            .presentationBackgroundInteraction(.enabled(upThrough: .height(Self.height)))
            .presentationDragIndicator(.visible)
            .presentationContentInteraction(.scrolls)
            .onChange(of: isFull) { isLargeReady = false }
    }

    private func read(_ place: CGRect) {
        guard let window = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else { return }
        // Once it is turned back nothing says where it is, so its place from before has to last.
        guard window.screen.bounds.height > window.screen.bounds.width else { return }
        // Pulled up to its full height it covers the field, which stays where it was.
        let height = window.screen.bounds.height - place.minY
        guard height > 0, height < 500, place != self.place else { return }
        self.place = place
        measured(height)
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
    let place: CGRect?
    /// The panel is half as high as the page.
    let isHalf: Bool
    let close: () -> Void
    let camera: (() -> Void)?
    let search: () -> Void

    func makeUIView(context: Context) -> Buttons { Buttons() }

    func updateUIView(_ view: Buttons, context: Context) {
        view.actions = ["photos-close": close, "photos-search": search]
        view.actions["photos-camera"] = camera
        view.place = place
        view.isHalf = isHalf
    }

    final class Buttons: UIView {
        var actions: [String: () -> Void] = [:] {
            didSet { camera.isHidden = actions["photos-camera"] == nil }
        }
        /// The panel in the window.
        var place: CGRect? {
            didSet { if place != oldValue { setNeedsLayout() } }
        }
        var isHalf = true {
            didSet { if isHalf != oldValue { setNeedsLayout() } }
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
            var area = place.map { bounds.intersection(convert($0, from: nil)) } ?? bounds
            // Opened on its side and then turned upright, it never said where it stands.
            if place == nil, isHalf, area.height > 500 {
                let top = ComposerPhotosPanel.top, margin = ComposerPhotosPanel.margin
                area = CGRect(x: margin, y: area.maxY - top, width: area.width - 2 * margin, height: top - margin)
            }
            let panel = area.insetBy(dx: Self.edge, dy: Self.edge)
            guard window != nil, panel.width > 0, panel.height > 0 else { return }
            let size = CGSize(width: Self.side, height: Self.side)
            close.frame = CGRect(origin: panel.origin, size: size)
            camera.frame = CGRect(origin: CGPoint(x: panel.minX, y: panel.maxY - Self.side), size: size)
            search.frame = CGRect(origin: CGPoint(x: panel.maxX - Self.side, y: panel.maxY - Self.side), size: size)
        }

        /// The pictures between the buttons stay in reach.
        override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
            let hit = super.hitTest(point, with: event)
            return hit === self ? nil : hit
        }
    }
}
