import SwiftUI
import Testing
import UIKit
import ZerosCore
@testable import Zeros

/// A probe, never merged: does a locked message field keep the keyboard?
@MainActor struct TypingProbeTests {
    @Observable final class State {
        var text = ComposerText("Keep")
        var selection = NSRange(location: 4, length: 0)
        var focused = true
        var locked = false
    }

    private struct Page: View {
        @Bindable var state: State
        let disables: Bool

        var body: some View {
            let editor = NewSessionEditor(text: $state.text, selection: $state.selection, focused: $state.focused, expanded: false,
                                          ready: false, send: {}, paste: { _ in }, overflows: { _ in })
            if disables { editor.disabled(state.locked) } else { editor.allowsHitTesting(!state.locked) }
        }
    }

    private func input(_ view: UIView) -> UITextView? {
        view as? UITextView ?? view.subviews.lazy.compactMap { input($0) }.first
    }

    @Test(arguments: [true, false]) func probe(_ disables: Bool) async throws {
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene), state = State()
        window.rootViewController = UIHostingController(rootView: Page(state: state, disables: disables))
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        try await Task.sleep(for: .seconds(1))
        let field = try #require(input(window))
        field.becomeFirstResponder()
        try await Task.sleep(for: .seconds(1))
        let before = field.isFirstResponder
        state.locked = true
        try await Task.sleep(for: .milliseconds(300))
        let during = field.isFirstResponder, touches = field.isUserInteractionEnabled, edits = field.isEditable
        field.insertText("x")
        try await Task.sleep(for: .milliseconds(200))
        let typed = state.text.string
        state.locked = false
        try await Task.sleep(for: .milliseconds(300))
        Issue.record("PROBE disables \(disables): keyboard before \(before), locked \(during), touches \(touches), editable \(edits), typed '\(typed)', after \(field.isFirstResponder)")
    }
}
