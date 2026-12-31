import SwiftUI
import ZerosCore

struct NewSessionField<Options: View, Add: View, Tiles: View>: View {
    @Binding var words: String
    @Binding var selection: NSRange
    @Binding var focused: Bool
    let busy: Bool
    let ready: Bool
    let dictate: () -> Void
    let send: () -> Void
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
                    Button(action: send) {
                        ComposerAction(kind: .send, side: 32).dynamicTypeSize(.large)
                    }
                    .disabled(!ready)
                    .opacity(ready ? 1 : 0.4)
                    .accessibilityLabel("Send").accessibilityIdentifier("create-workspace")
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
        let text = Binding(get: { ComposerText(words) }, set: { words = $0.string })
        return NewSessionEditor(field: ComposerTextView(
            text: text, selection: $selection, isEditing: $focused, placeholder: String(localized: "Plan, ask, build…"),
            fillsHeight: expanded, workspace: "", pillMenu: { _, _ in nil },
            key: { key in
                guard key == .send, ready else { return false }
                send()
                return true
            }, pastes: { _ in }, pastesLong: { pasted in
                let edit = ComposerText(words).replacing(selection, with: ComposerText(pasted))
                words = edit.text.string
                selection = NSRange(location: edit.cursor, length: 0)
            }, overflows: { overflows = $0 }
        ))
        .padding(.leading, 2).padding(.trailing, overflows || expanded ? 34 : 2)
        .overlay(alignment: .topTrailing) {
            if overflows || expanded {
                Button { expanded.toggle() } label: {
                    Image(systemName: expanded ? "arrow.down.right.and.arrow.up.left" : "arrow.up.right.and.arrow.down.left")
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
private struct NewSessionEditor: UIViewRepresentable {
    let field: ComposerTextView

    func makeCoordinator() -> ComposerTextView.Coordinator { field.makeCoordinator() }
    func makeUIView(context: Context) -> ComposerTextInput {
        let input = context.coordinator.input
        input.accessibilityIdentifier = "workspace-draft"
        return input
    }
    func updateUIView(_ input: ComposerTextInput, context: Context) { input.show(field) }
    func sizeThatFits(_ proposal: ProposedViewSize, uiView input: ComposerTextInput, context: Context) -> CGSize? {
        let width = proposal.width ?? input.bounds.width
        let line = input.style.line
        guard width > 2 * ComposerTextView.margin, width < .infinity else { return CGSize(width: width, height: line) }
        let height = min(input.height(of: width), input.tallest)
        let room = max(line, proposal.height ?? height)
        return CGSize(width: width, height: field.fillsHeight ? room : min(height, room))
    }
}

struct NewSessionVoice: View {
    let voice: VoiceInput
    let keep: (String) -> Void

    var body: some View {
        VoiceBar(voice: voice, send: keep)
    }
}
