import SwiftUI
import UIKit
import ZerosCore

/// A row of Tools.
nonisolated struct ComposerTool: Identifiable, Equatable, Sendable {
    let id: String
    let name: String
    let state: SessionTool.State
    /// "Connected", "Needs you to sign in".
    let words: String
    var driverKey: String?
    var signInID: String? { id.hasPrefix("@env/") ? driverKey : id }
}

extension ComposerTool {
    init(_ tool: SessionTool) { self.init(id: tool.id, name: tool.name, state: tool.state, words: tool.state.word, driverKey: tool.signInID) }
}

/// The servers whose tools this chat's agent can use, and what is wrong with one that doesn't work.
struct ComposerToolsSheet: View {
    let tools: [ComposerTool]
    /// The workspace's own sentence about the list.
    var note: String?
    var sleeping: SessionModel?
    // Without one of these its switch or button isn't there.
    var toggle: ((ComposerTool, Bool) -> Void)?
    var signIn: ((ComposerTool) -> Void)?
    var tryAgain: ((ComposerTool) -> Void)?
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        ComposerMenuSheet(title: "Tools") {
            VStack(alignment: .leading, spacing: 12) {
                if let sleeping {
                    ComposerAsleepLine(model: sleeping)
                }
                if !tools.isEmpty {
                    VStack(spacing: 0) { ForEach(tools) { row($0) } }
                }
                if let note {
                    Text(verbatim: note).boardFont(14).foregroundStyle(ZerosColor.secondary)
                        .fixedSize(horizontal: false, vertical: true).padding(.horizontal, 6)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func row(_ tool: ComposerTool) -> some View {
        // The largest text leaves no room for a button beside the name.
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
            : AnyLayout(HStackLayout(spacing: 12))
        let simple = !typeSize.isAccessibilitySize && tool.state != .needsSignIn && tool.state != .failed
        let labels = simple ? AnyLayout(HStackLayout(spacing: 8)) : AnyLayout(VStackLayout(alignment: .leading, spacing: 0))
        return layout {
            labels {
                Text(verbatim: tool.name).font(.body).foregroundStyle(ZerosColor.ink)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(verbatim: tool.words).boardFont(14).foregroundStyle(tone(tool.state))
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("tool-\(tool.id)")
            control(tool)
        }
        .padding(.horizontal, 6).padding(.vertical, 5)
        .frame(minHeight: simple ? 44 : 54)
    }

    private func tone(_ state: SessionTool.State) -> Color {
        switch state {
        case .needsSignIn: Color("orange-text")
        case .failed: Color("red-text")
        case .connected, .connecting, .notVerified, .off: ZerosColor.secondary
        }
    }

    @ViewBuilder private func control(_ tool: ComposerTool) -> some View {
        switch tool.state {
        case .needsSignIn:
            if let signIn, tool.signInID != nil { button("Sign in", tool, action: signIn) }
        case .failed:
            if let tryAgain { button("Try again", tool, action: tryAgain) }
        case .connected, .connecting, .notVerified, .off:
            if let toggle {
                ToolSwitch(name: tool.name, isOn: tool.state != .off) { toggle(tool, $0) }
                    .fixedSize().frame(minHeight: ComposerSize.touch)
            }
        }
    }

    private func button(_ title: String.LocalizationValue, _ tool: ComposerTool,
                        action: @escaping (ComposerTool) -> Void) -> some View {
        let words = String(localized: title)
        return Button { action(tool) } label: {
            Text(verbatim: words).boardFont(15, weight: .medium).foregroundStyle(ZerosColor.ink)
                .fixedSize()
                .padding(.horizontal, 18)
                .frame(minHeight: 36)
                .glassEffect(.regular.interactive(), in: .capsule)
                .frame(minHeight: ComposerSize.touch)
                .contentShape([.interaction, .accessibility], .rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(words + ", " + tool.name)
        .accessibilityIdentifier("tool-button-\(tool.id)")
    }
}

/// Apple's switch, light with a dark knob when it is on. SwiftUI's knob is always white, which can't be seen there.
private struct ToolSwitch: UIViewRepresentable {
    let name: String
    let isOn: Bool
    let turn: (Bool) -> Void

    final class Turn { var turn: (Bool) -> Void = { _ in } }

    func makeCoordinator() -> Turn { Turn() }

    func makeUIView(context: Context) -> UISwitch {
        let coordinator = context.coordinator
        let view = UISwitch()
        view.onTintColor = UIColor(ZerosColor.ink)
        view.addAction(UIAction { action in
            if let view = action.sender as? UISwitch { coordinator.turn(view.isOn) }
        }, for: .valueChanged)
        return view
    }

    func updateUIView(_ view: UISwitch, context: Context) {
        context.coordinator.turn = turn
        if view.isOn != isOn { view.setOn(isOn, animated: !context.environment.accessibilityReduceMotion) }
        view.thumbTintColor = UIColor(isOn ? ZerosColor.canvas : ZerosColor.ink)
        view.accessibilityLabel = name
    }
}
