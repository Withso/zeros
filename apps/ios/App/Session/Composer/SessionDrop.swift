import SwiftUI
import ZerosCore

extension View {
    /// Takes what is dragged over the chat, and opens Apple's photos panel under the field.
    func sessionDrop(model: SessionModel) -> some View { modifier(SessionDrop(model: model)) }
}

private struct SessionDrop: ViewModifier {
    let model: SessionModel

    func body(content: Content) -> some View {
        @Bindable var field = model.field
        content
            // Never larger than the room there is, whatever the field does.
            .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity, alignment: .bottom)
            .overlay { ComposerDropGlass(hover: field.hover) }
            .background {
                if model.canWrite {
                    ComposerDropCatcher(hover: { field.hover = $0 }, drop: { model.composer.add($0, flies: true) },
                                        landing: landing) { model.composer.landed($0, $1) }
                }
            }
            .onGeometryChange(for: SessionField.Room.self) { place in
                let frame = place.frame(in: .global)
                return SessionField.Room(top: max(frame.minY, place.safeAreaInsets.top), bottom: frame.maxY,
                                         safeBottom: place.safeAreaInsets.bottom.rounded())
            } action: { field.room = $0 }
            .sheet(isPresented: $field.showsPhotos) { ComposerPhotos(model: model) }
    }

    private func landing(_ id: String) -> CGRect? {
        guard !id.isEmpty else { return nil }
        let words = model.field.openWords(model.composer.text, isOpen: model.fieldIsOpen && !model.field.words.isEmpty)
        return model.composerTiles.place(of: id, above: words)
    }
}

/// The photos panel of this chat: what is ticked in it are the field's tiles.
private struct ComposerPhotos: View {
    let model: SessionModel
    @State private var showsCamera = false

    var body: some View {
        @Bindable var composer = model.composer
        let field = model.field
        ComposerPhotosPanel(picked: $composer.photos, limit: composer.photos.count + composer.room,
                            camera: camera, close: { field.showsPhotos = false })
            .background {
                ComposerPlaceReader { [weak field] place in
                    guard let field, let window = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first
                    else { return }
                    // Pulled up to its full height it covers the field, which stays where it was.
                    let height = window.screen.bounds.height - place.minY
                    if height < 500, abs(height - field.panel) > 0.5 { field.panel = height }
                }
                .ignoresSafeArea()
            }
            .fullScreenCover(isPresented: $showsCamera) {
                ComposerCamera { model.composer.add(camera: $0) }.ignoresSafeArea()
            }
    }

    private var camera: (() -> Void)? { ComposerCamera.isThere ? { takePhoto() } : nil }

    private func takePhoto() {
        Task {
            if await ComposerCamera.mayOpen() { showsCamera = true } else {
                model.field.showsPhotos = false
                model.composer.note = .cameraOff
            }
        }
    }
}
