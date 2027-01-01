import SwiftUI
import ZerosCore

struct NewSessionField<Options: View, Add: View, Tiles: View>: View {
    @Binding var text: ComposerText
    @Binding var selection: NSRange
    @Binding var focused: Bool
    let busy: Bool
    let ready: Bool
    let dictate: () -> Void
    let send: () -> Void
    let paste: ([NSItemProvider]) -> Void
    let canHold: Bool
    let hold: () -> Void
    @ViewBuilder let options: () -> Options
    @ViewBuilder let add: () -> Add
    @ViewBuilder let tiles: () -> Tiles
    @Environment(\.accessibilityReduceTransparency) private var opaque
    @State private var overflows = false
    @State private var expanded = false

    var body: some View {
        VStack(spacing: 0) {
            tiles()
            editor.padding(.top, 14)
            HStack(spacing: 0) {
                add()
                options()
                Spacer(minLength: 0)
                if busy {
                    ProgressView().frame(width: 44, height: 44).accessibilityLabel("Creating workspace")
                } else {
                    Button(action: dictate) {
                        Image("lucide-mic").font(.system(size: 18)).foregroundStyle(ZerosColor.ink)
                            .frame(width: 44, height: 44).contentShape(.rect)
                    }
                    .accessibilityLabel("Dictate").accessibilityIdentifier("voice")
                    ZStack {
                        Button(action: send) {
                            ComposerAction(kind: .send, side: 32).dynamicTypeSize(.large)
                        }
                        .disabled(!ready)
                        .opacity(ready ? 1 : 0.4)
                        .accessibilityLabel("Send").accessibilityIdentifier("create-workspace")
                    }
                    .contentShape(.rect)
                    .contextMenu {
                        if canHold {
                            Button("Create without sending", systemImage: "clock", action: hold)
                        }
                    }
                }
            }
            .buttonStyle(.plain)
            .padding(.horizontal, 2).padding(.top, 16).padding(.bottom, 2)
            .layoutPriority(1)
        }
        .disabled(busy)
        .background(opaque ? ZerosColor.surface : Color.clear)
        .composerCard(corner: 32)
    }

    private var editor: some View {
        NewSessionEditor(text: $text, selection: $selection, focused: $focused, expanded: expanded,
                         ready: ready, send: send, paste: paste, overflows: { overflows = $0 })
        .padding(.leading, 2).padding(.trailing, overflows || expanded ? 34 : 2)
        .overlay(alignment: .topTrailing) {
            if overflows || expanded {
                Button { expanded.toggle() } label: {
                    Image(expanded ? "lucide-minimize-2" : "lucide-maximize-2")
                        .font(.system(size: 15)).foregroundStyle(ZerosColor.secondary)
                        .frame(width: 44, height: 44).contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(expanded ? Text("Collapse message") : Text("Expand message"))
                .accessibilityIdentifier("expand-new-message")
                .padding(.trailing, 6).offset(y: -10)
            }
        }
    }
}

/// Keep the new workspace field's own accessibility identity on the native text view.
struct NewSessionEditor: UIViewRepresentable {
    // These must be dynamic properties of the representable itself. A stored, nested
    // ComposerTextView could hand UIKit the previous render's selection as an outside edit.
    @Binding var text: ComposerText
    @Binding var selection: NSRange
    @Binding var focused: Bool
    let expanded: Bool
    let ready: Bool
    let send: () -> Void
    let paste: ([NSItemProvider]) -> Void
    let overflows: (Bool) -> Void
    var identifier = "workspace-draft"
    var placeholder = String(localized: "Plan, ask, build…")

    private var field: ComposerTextView {
        ComposerTextView(text: $text, selection: $selection, isEditing: $focused,
                         placeholder: placeholder, fillsHeight: expanded,
                         workspace: "", pillMenu: { _, _ in nil }, key: { key in
            guard key == .send, ready else { return false }
            send()
            return true
        }, pastes: paste, pastesLong: { pasted in
            let edit = text.replacing(selection, with: ComposerText(pasted))
            text = edit.text
            selection = NSRange(location: edit.cursor, length: 0)
        }, overflows: overflows)
    }

    func makeCoordinator() -> ComposerTextView.Coordinator { field.makeCoordinator() }
    func makeUIView(context: Context) -> ComposerTextInput {
        let input = context.coordinator.input
        input.accessibilityIdentifier = identifier
        #if DEBUG
        NewSessionTyping.shared?.input = input
        #endif
        return input
    }
    func updateUIView(_ input: ComposerTextInput, context: Context) { input.show(field) }
    func sizeThatFits(_ proposal: ProposedViewSize, uiView input: ComposerTextInput, context: Context) -> CGSize? {
        let width = proposal.width ?? input.bounds.width
        let line = input.style.line
        guard width > 2 * ComposerTextView.margin, width < .infinity else { return CGSize(width: width, height: line) }
        let words = input.height(of: width)
        let height = min(words, input.tallest)
        guard let offered = proposal.height, offered.isFinite else { return CGSize(width: width, height: height) }
        let room = max(line, offered)
        if expanded { return CGSize(width: width, height: room) }
        // At large text sizes the keyboard can leave less room than the six-line limit.
        // Keep whole lines visible and leave a line for expansion even then.
        let limit = min(input.tallest, max(line, room - line))
        let lines = max(1, (limit / line).rounded(.down))
        return CGSize(width: width, height: min(words, lines * line))
    }
}

struct NewSessionVoice: View {
    let voice: VoiceInput
    let draft: WorkspaceDraft
    let finish: () -> Void

    var body: some View {
        ComposerInlineDictation(voice: voice, text: draft.fieldText, selection: draft.selection,
                                tiles: draft.attachments.isEmpty ? nil : AttachmentStrip(store: draft, session: true),
                                cancel: voice.cancel, finish: finish)
    }
}
