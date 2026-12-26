import SwiftUI

/// Starts a scroll view at its end and keeps it there while more comes in, until you scroll away from it. Back at the
/// end it follows again.
private struct SessionFollowsEnd: ViewModifier {
    let active: Bool
    @State private var atEnd = true

    func body(content: Content) -> some View {
        content
            .defaultScrollAnchor(active ? UnitPoint.bottom : nil, for: .initialOffset)
            .defaultScrollAnchor(active && atEnd ? UnitPoint.bottom : nil, for: .sizeChanges)
            // What fits stands at the top.
            .defaultScrollAnchor(.top, for: .alignment)
            // Only your own scrolling counts: text that comes in moves the end away too.
            .onScrollPhaseChange { _, phase, context in
                guard phase == .idle else {
                    if phase == .interacting { atEnd = false }
                    return
                }
                let geometry = context.geometry
                let left = geometry.contentSize.height - geometry.contentOffset.y - geometry.containerSize.height
                    + geometry.contentInsets.bottom
                atEnd = left < 24
            }
    }
}

extension View {
    func sessionFollowsEnd(_ active: Bool) -> some View { modifier(SessionFollowsEnd(active: active)) }
}
