import PhotosUI
import SwiftUI

/// Apple's photo picker as a panel from below, half as high as the page, with the chat still in use above it: pictures
/// from edge to edge, the newest first. A tap picks one, a second tap takes it out again, and one can be dragged up
/// into the chat. Zeros sees only what you pick, so iOS asks for no permission.
struct ComposerPhotosPanel: View {
    static let height: CGFloat = 338

    /// What is picked, in the order you tapped.
    @Binding var picked: [PhotosPickerItem]
    let limit: Int
    /// Nil without a camera.
    let camera: (() -> Void)?
    let close: () -> Void
    @State private var detent = PresentationDetent.height(Self.height)

    private var isFull: Bool { detent == .large }

    var body: some View {
        PhotosPicker(selection: $picked, maxSelectionCount: limit, selectionBehavior: .continuousAndOrdered,
                     matching: .any(of: [.images, .videos]), preferredItemEncoding: .current,
                     photoLibrary: .shared()) { Text("Photos") }
            .photosPickerStyle(.inline)
            .photosPickerDisabledCapabilities(isFull ? [.stagingArea, .selectionActions]
                                                     : [.collectionNavigation, .search, .stagingArea, .selectionActions])
            .photosPickerAccessoryVisibility(isFull ? .automatic : .hidden, edges: .all)
            // Another picker, since one keeps what it was made with. What you picked stays picked.
            .id(isFull)
            .ignoresSafeArea()
            .overlay(alignment: .topLeading) {
                if !isFull { button("lucide-x", "Close", id: "photos-close", action: close).padding(.leading, 10).padding(.top, 14) }
            }
            .overlay(alignment: .bottomLeading) {
                if !isFull, let camera {
                    button("lucide-camera", "Camera", id: "photos-camera", action: camera).padding(14)
                }
            }
            .overlay(alignment: .bottomTrailing) {
                if !isFull { button("lucide-search", "Search", id: "photos-search") { detent = .large }.padding(14) }
            }
            .presentationDetents([.height(Self.height), .large], selection: $detent)
            .presentationBackgroundInteraction(.enabled(upThrough: .height(Self.height)))
            .presentationDragIndicator(.visible)
            .presentationContentInteraction(.scrolls)
    }

    private func button(_ image: String, _ label: LocalizedStringKey, id: String,
                        action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(image).font(.body).foregroundStyle(ZerosColor.ink).frame(width: 46, height: 46).contentShape(.circle)
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .circle)
        .accessibilityLabel(label)
        .accessibilityIdentifier(id)
    }
}
