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
            .sheet(item: item(\.over)) { $0.content() }
            .fullScreenCover(item: item(\.cover)) { $0.content() }
    }

    /// Nothing here while the other one is in front.
    private func item(_ path: ReferenceWritableKeyPath<SessionModel, SessionDestination?>) -> Binding<SessionDestination?> {
        Binding { (model.sheet != nil) == inSheet ? model[keyPath: path] : nil } set: { model[keyPath: path] = $0 }
    }
}
