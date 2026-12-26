import SwiftUI

/// Whether your message is so long that the chat shows only its first lines.
nonisolated enum SessionFold {
    static let shownLines = 8
    /// What a line of the bubble holds, about.
    private static let line = 33
    /// Two lines more than the fold shows are not worth a button.
    private static let longest = 10

    static func folds(_ text: String) -> Bool {
        var lines = 0
        for paragraph in text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline) {
            lines += max(1, (paragraph.utf16.count + line - 1) / line)
            if lines > longest { return true }
        }
        return false
    }

    /// Enough of it for the lines in sight, so that a pasted file isn't laid out for eight lines.
    static func start(_ text: String) -> String { String(text.prefix(shownLines * line * 3)) }
}

/// The words of your message, folded when there are many.
struct SessionFoldedText: View {
    let text: String
    /// Who wrote it, when it wasn't you.
    var sender: String?
    @State private var open = false
    @ScaledMetric(relativeTo: .body) private var lineHeight: CGFloat = 23

    var body: some View {
        if SessionFold.folds(text) {
            VStack(alignment: .leading, spacing: 0) {
                if open { words(text) } else { folded }
                button
            }
        } else {
            words(text)
        }
    }

    private func words(_ text: String) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(verbatim: text).font(.body).lineSpacing(2.7).foregroundStyle(ZerosColor.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
        // A new element says who wrote it. On the text itself, a label longer than what it shows reads as clipped.
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(sender.map { Text("\($0) said: \(text)") } ?? Text("You said: \(text)"))
        .accessibilityIdentifier("message-text")
    }

    private var folded: some View {
        let height = lineHeight * CGFloat(SessionFold.shownLines)
        return words(SessionFold.start(text))
            .frame(height: height, alignment: .top)
            .clipped()
            .mask {
                LinearGradient(stops: [.init(color: .black, location: 0.6), .init(color: .clear, location: 1)],
                               startPoint: .top, endPoint: .bottom)
            }
    }

    private var button: some View {
        Button { withAnimation(.snappy(duration: 0.25)) { open.toggle() } } label: {
            (open ? Text("Show less") : Text("Show more")).boardFont(15, weight: .medium).foregroundStyle(ZerosColor.secondary)
                .frame(minHeight: 20)
                .padding(.top, 8)
                // A full-size target that doesn't make the bubble higher.
                .padding(.vertical, 8).padding(.trailing, 24).contentShape(.rect)
                .padding(.vertical, -8)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("message-fold")
    }
}
