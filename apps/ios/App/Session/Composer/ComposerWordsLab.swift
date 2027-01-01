#if DEBUG
import SwiftUI
import UIKit
import ZerosCore

/// The field's words, as in the drawings: `-composer-lab words-60`; the button at the top right goes on to the next.
/// `words-try` starts empty, has what a test needs beside the field, and says what it asked for.
struct ComposerWordsLab: View {
    @State private var name: String
    @State private var text: ComposerText
    @State private var selection: NSRange
    @State private var isEditing = true
    @State private var isOver = false
    @State private var isFull: Bool
    @State private var isListOpen = false
    @State private var heard: [String] = []

    init(name: String) {
        _name = State(initialValue: name)
        let sample = Self.sample(name)
        _text = State(initialValue: sample.text)
        _selection = State(initialValue: sample.selection)
        _isFull = State(initialValue: name == "words-5")
    }

    var body: some View {
        ComposerLabPage {
            VStack(alignment: .leading, spacing: 8) {
                if name == "words-try" { tools }
                card.padding(.horizontal, ComposerSize.openMargin).padding(.bottom, ComposerSize.keyboardGap)
            }
            .toolbar { Button("Next", image: ImageResource(name: "lucide-ellipsis", bundle: .main), action: next).accessibilityIdentifier("lab-next") }
        }
    }

    private func next() {
        guard let index = Self.drawn.firstIndex(of: name) else { return }
        name = Self.drawn[(index + 1) % Self.drawn.count]
        (text, selection) = Self.sample(name)
        isFull = name == "words-5"
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: 0) {
            words.padding(.trailing, isOver ? 34 : 0).padding(.top, ComposerSize.wordsTop)
            HStack(spacing: ComposerSize.buttonGap) {
                Button { } label: { ComposerPlus() }
                    .buttonStyle(.plain).composerTouch(ComposerSize.fieldButton).accessibilityLabel("Add")
                Text("Opus 5.6").font(.subheadline).foregroundStyle(ZerosColor.secondary)
                    .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                Spacer()
                ComposerRoundButton(image: "lucide-mic", label: "Dictate", side: ComposerSize.fieldButton, filled: false) {}
                ComposerRoundButton(image: "lucide-arrow-up", label: "Send", side: ComposerSize.fieldButton) {}
            }
            .composerButtonBar()
        }
        .overlay(alignment: .topTrailing) {
            if isOver {
                ComposerRoundButton(image: isFull ? "lucide-minimize-2" : "lucide-maximize-2", label: "Make bigger",
                                    side: 32) { isFull.toggle() }
                    .padding(10)
            }
        }
        .modifier(ComposerGlass(open: true))
        .contentShape(.accessibility, .rect)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("words-card")
    }

    private var words: some View {
        ComposerTextView(text: $text, selection: $selection, isEditing: $isEditing,
                         placeholder: name == "words-6" ? "Plan, ask, build…" : "Send follow up", fillsHeight: isFull,
                         workspace: "lab", isListOpen: isListOpen, pillMenu: menu,
                         key: { hear("key \($0)") }, pastes: { hear("pastes \($0.count)") },
                         pastesLong: { hear("long \($0.count)") }, overflows: { isOver = $0 })
    }

    @discardableResult private func hear(_ event: String) -> Bool {
        heard.append(event)
        return true
    }

    private func menu(_ pill: ComposerPill, _ place: Int) -> UIMenu? {
        let open = UIAction(title: "Open", image: UIImage(named: "lucide-eye")) { _ in hear("open \(pill.label)") }
        let copy = UIAction(title: "Copy path", image: UIImage(named: "lucide-copy")) { _ in
            UIPasteboard.general.string = pill.copied
        }
        let remove = UIAction(title: "Remove", image: UIImage(named: "lucide-trash-2"), attributes: .destructive) { _ in
            take(text.replacing(text.rangeToRemove(pillAt: place), with: ComposerText()))
        }
        return UIMenu(children: [open, copy, UIMenu(options: .displayInline, children: [remove])])
    }

    private func take(_ edit: ComposerText.Edit) {
        text = edit.text
        selection = NSRange(location: edit.cursor, length: 0)
    }

    private var tools: some View {
        VStack(alignment: .leading) {
            Text(heard.joined(separator: "\n")).accessibilityIdentifier("lab-heard")
            Text(text.sent).accessibilityIdentifier("lab-sent")
            HStack {
                tool("Pill") {
                    guard let mention = text.mention(at: selection.location) else { return }
                    take(text.replacing(mention.range, with: Self.file))
                }
                tool("List") { isListOpen.toggle() }
                tool("Picture") {
                    UIPasteboard.general.image = UIGraphicsImageRenderer(size: CGSize(width: 40, height: 30)).image {
                        UIColor.systemOrange.setFill()
                        $0.fill(CGRect(x: 0, y: 0, width: 40, height: 30))
                    }
                }
                tool("Long") { UIPasteboard.general.string = String(repeating: "line ", count: 700) }
                tool("Clear") { text = ComposerText() }
                tool("Keyboard") { isEditing.toggle() }
            }
        }
        .font(.caption2).foregroundStyle(ZerosColor.secondary).padding(.horizontal, 14)
    }

    private func tool(_ title: String, action: @escaping () -> Void) -> some View {
        Button(title, action: action).accessibilityIdentifier("lab-" + title.lowercased())
    }

    // MARK: The drawings' sentences

    private static let drawn = [2, 3, 4, 5, 6, 12, 13, 14, 52, 56, 60, 61, 62, 63, 64].map { "words-\($0)" }

    private static let file = ComposerPill(kind: .file, value: "apps/ios/App/Design/ActivityLead.swift")
    private static let folder = ComposerPill(kind: .folder, value: "apps/ios/App/Design")
    nonisolated static let long = "Go through every place where something loads and use the same loader. Start with "
        + "Home, then Search, then the chat. Take the timing from the Mac and don’t round it. In the chat the running "
        + "step gets it too, but the finished steps keep their icon. Then take the lists of files and pull requests, "
        + "and the sheet with the steps"

    static func sample(_ name: String) -> (text: ComposerText, selection: NSRange) {
        let text = ComposerText(parts(name))
        let end = NSRange(location: text.string.utf16.count, length: 0)
        return switch name {
        case "words-12": (text, (text.string as NSString).range(of: "working rows"))
        case "words-61": (text, NSRange(location: end.location - 1, length: 1))
        case "words-64": (text, NSRange(location: 0, length: end.location))
        default: (text, end)
        }
    }

    private static func parts(_ name: String) -> [ComposerText.Part] {
        switch name {
        case "words-3": [.words("use the run stream for working rows, and match")]
        case "words-4", "words-5": [.words(long)]
        case "words-12", "words-13": [.words("use the run stream for working rows, and match the timing")]
        case "words-14": [.words("use the run stream for working rows")]
        case "words-52": [.words("change "), .pill(file), .words(" and @puz")]
        case "words-56": [.words("move the loaders to "), .pill(folder), .words(" and leave the rest")]
        case "words-60": [.pill(ComposerPill(kind: .skill, value: "zeros-ui")), .words(" change "), .pill(file),
                          .words(" and everything in "), .pill(folder), .words(" as in "),
                          .pill(ComposerPill(kind: .pullRequest, value: "1598")), .words(", then run "),
                          .pill(ComposerPill(kind: .command, value: "review"))]
        case "words-61": [.words("change "), .pill(file)]
        case "words-62", "words-64": [.words("change "), .pill(file), .words(" and match the timing")]
        case "words-63": [.words("look at "),
                          .pill(ComposerPill(kind: .file, value: "ComposerAttachmentUploadAndRetryTests.swift")),
                          .words(" first")]
        default: []
        }
    }
}
#endif
