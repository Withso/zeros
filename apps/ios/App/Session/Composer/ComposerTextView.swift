import SwiftUI
import UIKit
import ZerosCore

/// A key of a real keyboard that means more to the field than a letter.
nonisolated enum ComposerKey { case send, up, down, choose, close }

/// The words of the message and the pills among them. As high as what is written, up to six lines; then it scrolls.
struct ComposerTextView: UIViewRepresentable {
    @Binding var text: ComposerText
    /// The cursor or the selection, counted in UTF-16 like the text. A place past the end is the end.
    @Binding var selection: NSRange
    /// Whether it has the keyboard.
    @Binding var isEditing: Bool
    var placeholder: String
    /// Takes all the height it is offered.
    var fillsHeight = false
    /// The one these words are for: a pill copied in another arrives as plain words.
    var workspace: String
    /// The list of @, / or # stands above, and the arrows, Return, Tab and Escape of a real keyboard are for it.
    var isListOpen = false
    /// What holding a pill offers. The number is the pill's place in the text.
    var pillMenu: (ComposerPill, Int) -> UIMenu?
    /// True when the key was used. Only a real keyboard's keys come here.
    var key: (ComposerKey) -> Bool
    /// Pictures and files from the pasteboard. Reading them has to begin during the call.
    var pastes: ([NSItemProvider]) -> Void
    /// Words too long for the field.
    var pastesLong: (String) -> Void
    /// The field is as high as it gets by itself, or no longer.
    var overflows: (Bool) -> Void
    /// You changed the words. Not when the app does.
    var typed: (ComposerText, ComposerText) -> Void = { _, _ in }
    var shouldBeginEditing: (UITextView) -> Bool = { _ in true }

    /// How far the words stand from the view's sides. It is inside the view, so that a tap beside the words counts and
    /// the selection's handles aren't cut off.
    static let margin: CGFloat = 16

    func makeUIView(context: Context) -> ComposerTextInput { context.coordinator.input }

    func updateUIView(_ input: ComposerTextInput, context: Context) { input.show(self) }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView input: ComposerTextInput, context: Context) -> CGSize? {
        let width = proposal.width ?? input.bounds.width, line = input.style.line
        // SwiftUI also asks for the narrowest and the widest.
        guard width > 2 * Self.margin, width < .infinity else { return CGSize(width: width, height: line) }
        let words = min(input.height(of: width), input.tallest)
        guard let offered = proposal.height else { return CGSize(width: width, height: words) }
        return CGSize(width: width, height: fillsHeight ? max(line, offered) : min(words, max(line, offered)))
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    @MainActor final class Coordinator: NSObject, UITextViewDelegate {
        let input: ComposerTextInput

        init(_ field: ComposerTextView) {
            input = ComposerTextInput(field)
            super.init()
            input.delegate = self
        }

        func textViewDidChange(_ textView: UITextView) { input.wordsChanged() }

        func textViewDidChangeSelection(_ textView: UITextView) { input.selectionChanged() }

        func textViewShouldBeginEditing(_ textView: UITextView) -> Bool { input.shouldBeginEditing() }

        func textViewDidBeginEditing(_ textView: UITextView) { input.editingChanged(true) }

        func textViewDidEndEditing(_ textView: UITextView) { input.editingChanged(false) }

        /// The first delete behind a pill selects it, the second takes it away.
        func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
            guard text.isEmpty, input.held.pillToSelect(deletingAt: input.selectedRange) == range else { return true }
            input.moveSelection(to: range)
            return false
        }

        /// Writing Tools rewrites the words around the pills.
        func textView(_ textView: UITextView,
                      writingToolsIgnoredRangesInEnclosingRange enclosingRange: NSRange) -> [NSValue] {
            input.pills.map { NSRange(location: $0.place, length: 1) }
                .filter { NSIntersectionRange($0, enclosingRange).length > 0 }
                .map(NSValue.init(range:))
        }
    }
}
