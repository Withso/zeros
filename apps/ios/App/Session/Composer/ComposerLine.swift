import SwiftUI
import ZerosCore

/// The one line above the field: what just went wrong, or what was left out, with at most one button. Whoever shows it
/// takes it away again, for one when you write.
struct ComposerLine: View {
    let text: String
    let action: Action?

    struct Action {
        let title: LocalizedStringKey
        let perform: () -> Void
    }

    init(_ text: String) {
        self.text = text
        action = nil
    }

    init(_ text: String, _ title: LocalizedStringKey, action: @escaping () -> Void) {
        self.text = text
        self.action = Action(title: title, perform: action)
    }

    var body: some View {
        HStack(spacing: 12) {
            Text(verbatim: text).boardFont(15).lineHeight(.multiple(factor: 20 / 15)).foregroundStyle(ZerosColor.ink)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, 5)
                .accessibilityIdentifier("composer-line")
            if let action { button(action) }
        }
        .padding(.leading, 16).padding(.trailing, action == nil ? 16 : 6).padding(.vertical, 6)
        .frame(minHeight: 44)
        .composerCard()
        // It comes by itself, away from where you are.
        .onAppear { AccessibilityNotification.Announcement(text).post() }
    }

    private func button(_ action: Action) -> some View {
        Button(action: action.perform) {
            Text(action.title).boardFont(15, weight: .semibold).foregroundStyle(ZerosColor.ink)
                .padding(.horizontal, 18)
                .frame(minHeight: 34)
                .background(ZerosColor.ink.opacity(0.10), in: .capsule)
                .padding(.vertical, 5)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        // The touch is higher than what you see, and the line counts what you see.
        .padding(.vertical, -5)
        .accessibilityIdentifier("composer-line-action")
    }
}

extension ComposerLine {
    /// What it says when not all you added fits in one message, and `count` of it stayed out.
    static func leftOut(_ count: Int) -> String {
        let limit = AttachmentPolicy.maxCount
        return count == 1 ? String(localized: "\(limit) files fit in one message. 1 was left out.")
            : String(localized: "\(limit) files fit in one message. \(count) were left out.")
    }
}

/// The line for something iOS doesn't let Zeros use. iOS asks only once, so the button opens Zeros's page in Settings.
struct ComposerSettingsLine: View {
    let text: String
    @Environment(\.openURL) private var openURL

    var body: some View {
        ComposerLine(text, "Settings") {
            if let settings = URL(string: UIApplication.openSettingsURLString) { openURL(settings) }
        }
    }
}
