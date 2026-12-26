import SwiftUI

extension View {
    /// What opens over everything else: pictures over the whole screen, and a file over an open sheet. Only the screen in
    /// front can bring something up, so the sheet has it too while one is open.
    func sessionOver(_ model: SessionModel, inSheet: Bool) -> some View { modifier(SessionOver(model: model, inSheet: inSheet)) }
}

private struct SessionOver: ViewModifier {
    @Bindable var model: SessionModel
    let inSheet: Bool

    func body(content: Content) -> some View {
        content
            .sheet(item: Binding { inSheet ? model.over : nil } set: { model.over = $0 }) { $0.content() }
            // Nothing here while the other one is in front.
            .fullScreenCover(item: Binding { (model.sheet != nil) == inSheet ? model.cover : nil } set: { model.cover = $0 }) {
                SessionPictureViewer($0, model: model)
            }
            .onDisappear { if inSheet { model.over = nil } }
    }
}
