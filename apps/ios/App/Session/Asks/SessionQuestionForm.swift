import SwiftUI
import ZerosCore

extension LiveQuestion.Item {
    @MainActor var promptColor: Color {
        guard LiveAskDraft.isOptional(self) else { return ZerosColor.quietInRows }
        // The label also moves up a shade on the lighter glass.
        if #available(iOS 27, *) { return ZerosColor.secondary }
        return ZerosColor.quiet
    }

    @MainActor var cardPrompt: Text {
        Text(verbatim: SessionQuestionWords.placeholder(self)).foregroundStyle(promptColor)
    }
}

/// A connected tool's form: its fields as Apple's rows, a field for text and a menu for a choice.
struct SessionQuestionForm: View {
    let question: LiveQuestion
    let corner: Text?
    @Binding var draft: LiveAskDraft
    @Binding var secrets: [String: String]
    let maxHeight: CGFloat
    // Leave a whole line of input in view even when the keyboard and stacked actions take most of the card.
    @ScaledMetric(relativeTo: .callout) private var inputLine: CGFloat = 28
    @ScaledMetric(relativeTo: .callout) private var labelWidth: CGFloat = 56
    @FocusState private var focus: String?
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        SessionQuestionLayout(title: SessionQuestionWords.title(question.form), corner: corner,
                              maxHeight: max(maxHeight, inputLine)) {
            if let server = SessionQuestionWords.asker(question.form) {
                SessionCardNote(text: Text("Asked by \(server)"), size: 14)
            }
            SessionCardRows {
                if typeSize.isAccessibilitySize { stacked } else { table }
            }
        }
        .scrollDismissesKeyboard(.never)
    }

    private var table: some View {
        Grid(alignment: .topLeading, horizontalSpacing: 12, verticalSpacing: 0) {
            ForEach(question.items) { item in
                GridRow {
                    label(item).frame(minWidth: labelWidth, alignment: .leading)
                    field(item)
                }
            }
        }
    }

    /// At the largest text sizes the label stands over its field.
    private var stacked: some View {
        ForEach(question.items) { item in
            VStack(alignment: .leading, spacing: 0) {
                label(item)
                field(item)
            }
        }
    }

    private func label(_ item: LiveQuestion.Item) -> some View {
        Text(verbatim: item.field?.label ?? "").font(.callout).foregroundStyle(ZerosColor.quietInRows)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.vertical, 11).frame(minHeight: 44)
    }

    private func field(_ item: LiveQuestion.Item) -> some View {
        SessionFormField(item: item, draft: $draft, secret: Binding { secrets[item.id] ?? "" } set: { secrets[item.id] = $0 },
                         focus: $focus, next: next(after: item))
    }

    /// The text field the keyboard goes to from this one.
    private func next(after item: LiveQuestion.Item) -> String? {
        guard let index = question.items.firstIndex(where: { $0.id == item.id }) else { return nil }
        return question.items[(index + 1)...].first { $0.allowOther && !$0.secret }?.id
    }
}

private struct SessionFormField: View {
    let item: LiveQuestion.Item
    @Binding var draft: LiveAskDraft
    @Binding var secret: String
    var focus: FocusState<String?>.Binding
    let next: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !item.allowOther {
                SessionFormMenu(item: item, draft: $draft)
            } else if item.secret {
                SessionSecretField(label: label, placeholder: item.cardPrompt, text: $secret, submit: go)
            } else {
                text
            }
            if let about = item.field?.description, !about.isEmpty {
                Text(verbatim: about).boardFont(14).foregroundStyle(ZerosColor.quietInRows)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.bottom, 10)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var label: Text { Text(verbatim: item.field?.label ?? "") }

    private var text: some View {
        TextField(text: Binding { draft.words[item.id] ?? "" } set: { draft.write($0, for: item) },
                  prompt: item.cardPrompt) { label }
            .font(.callout).foregroundStyle(ZerosColor.ink)
            .focused(focus, equals: item.id)
            .submitLabel(next == nil ? .done : .next)
            .onSubmit(go)
            .frame(minHeight: 44)
            // All of the row is the field, not only its line of words.
            .contentShape(.rect)
            .onTapGesture { focus.wrappedValue = item.id }
            .accessibilityIdentifier("ask-field")
    }

    private func go() { focus.wrappedValue = next }
}

/// A form's choice in Apple's menu, with the two small arrows.
private struct SessionFormMenu: View {
    let item: LiveQuestion.Item
    @Binding var draft: LiveAskDraft

    private var picked: String? {
        let names = item.options.filter { draft.isPicked($0.id, of: item) }.map(\.label)
        return names.isEmpty ? nil : names.joined(separator: ", ")
    }

    private var value: Text {
        if let picked { return Text(verbatim: picked) }
        return LiveAskDraft.isOptional(item) ? Text("Optional") : Text("Choose")
    }

    var body: some View {
        Menu {
            ForEach(LiveAskDraft.choices(item)) { option in
                Toggle(isOn: Binding { draft.isPicked(option.id, of: item) } set: { _ in draft.toggle(option.id, of: item) }) {
                    Text(verbatim: option.label)
                }
            }
        } label: {
            HStack(spacing: 8) {
                value.font(.callout).foregroundStyle(picked == nil ? item.promptColor : ZerosColor.ink)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Image("lucide-chevrons-up-down").font(.subheadline).foregroundStyle(ZerosColor.secondary)
                    .accessibilityHidden(true)
            }
            .padding(.vertical, 11).frame(minHeight: 44).contentShape(.rect)
        }
        .buttonStyle(.plain)
        .menuOrder(.fixed)
        // Several can be picked, one after the other.
        .menuActionDismissBehavior(item.multiSelect ? .disabled : .automatic)
        .accessibilityLabel(Text(verbatim: item.field?.label ?? ""))
        .accessibilityValue(value)
        .accessibilityIdentifier("ask-menu")
    }
}
