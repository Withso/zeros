import SwiftUI

/// Draws the chips of a text, and while the text is written its last words fainter: new ones come in softly over the
/// place where they will stay, so nothing moves.
struct SessionWritingFade: ViewModifier {
    let isWriting: Bool
    /// The letters of the text.
    let count: Int
    let unit: CGFloat

    @Environment(\.accessibilityReduceMotion) private var reduced
    /// How many letters are there; it runs after `count`.
    @State private var shown: Double
    /// How much fainter the end is: 1 while it is written, then 0.
    @State private var faint: Double
    /// Drawn by the renderer. A text that is done is Apple's plain one again, whose links can be tapped.
    @State private var isFading: Bool

    init(isWriting: Bool, count: Int, unit: CGFloat) {
        self.isWriting = isWriting
        self.count = count
        self.unit = unit
        _shown = State(initialValue: Double(max(0, count - 24)))
        _faint = State(initialValue: isWriting ? 1 : 0)
        _isFading = State(initialValue: isWriting)
    }

    func body(content: Content) -> some View {
        Group {
            if isFading, !reduced {
                content.textRenderer(SessionWritingRenderer(shown: shown, faint: faint, count: count, unit: unit))
            } else {
                content.backgroundPreferenceValue(Text.LayoutKey.self) { layouts in
                    SessionChipGround(layouts: layouts, unit: unit)
                }
            }
        }
        .onAppear { if isWriting { comeIn() } }
        .onChange(of: count) { if isFading { comeIn() } }
        .onChange(of: isWriting) { _, writes in
            if writes {
                (isFading, faint, shown) = (true, 1, Double(count))
            } else {
                withAnimation(.easeOut(duration: 0.4)) { faint = 0 } completion: { if !isWriting { isFading = false } }
            }
        }
    }

    private func comeIn() { withAnimation(.linear(duration: 0.4)) { shown = Double(count) } }
}

/// The chips' ground behind a text that Apple draws.
private struct SessionChipGround: View {
    let layouts: Text.LayoutKey.Value
    let unit: CGFloat

    private var hasChips: Bool {
        layouts.contains { $0.layout.contains { line in line.contains { $0[SessionChip.self] != nil } } }
    }

    var body: some View {
        if hasChips {
            GeometryReader { proxy in
                Canvas { context, _ in
                    for text in layouts {
                        var context = context
                        let origin = proxy[text.origin]
                        context.translateBy(x: origin.x, y: origin.y)
                        SessionChips.draw(text.layout, unit: unit, in: context)
                    }
                }
            }
            // A file's chip is a little higher than its line.
            .padding(-4)
            .accessibilityHidden(true)
        }
    }
}

nonisolated struct SessionWritingRenderer: TextRenderer {
    var shown: Double
    var faint: Double
    let count: Int
    let unit: CGFloat

    var animatableData: AnimatablePair<Double, Double> {
        get { AnimatablePair(shown, faint) }
        set { (shown, faint) = (newValue.first, newValue.second) }
    }

    var displayPadding: EdgeInsets { EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0) }

    /// How strong the letter at a place is: the newest at a third, as in the frames, and full about four words before.
    static func opacity(at place: Double, shown: Double, faint: Double) -> Double {
        let distance = shown - place
        guard distance > 0 else { return 1 - min(1, max(0, faint)) }
        let arrived = min(1, distance / 3)
        let settled = min(1, max(0, (distance - 7) / 15))
        return 1 - faint * (1 - arrived * (0.34 + 0.66 * settled))
    }

    func draw(layout: Text.Layout, in context: inout GraphicsContext) {
        let total = layout.reduce(0) { $0 + $1.reduce(0) { $0 + $1.count } }
        // Two letters can be drawn as one, so the places are stretched to the letters of the text.
        let step = Double(count) / Double(max(1, total))
        func opacity(_ place: Int) -> Double { Self.opacity(at: Double(place) * step, shown: shown, faint: faint) }
        var place = 0
        var last: Int?
        for line in layout {
            let start = place
            let end = start + line.reduce(0) { $0 + $1.count }
            SessionChips.draw(line, after: &last, unit: unit, in: context) { opacity(start + $0) }
            if opacity(end) >= 1 {
                context.draw(line)
            } else {
                for letter in line.lazy.flatMap({ $0 }) {
                    var context = context
                    context.opacity *= opacity(place)
                    context.draw(letter)
                    place += 1
                }
            }
            place = end
        }
    }
}
