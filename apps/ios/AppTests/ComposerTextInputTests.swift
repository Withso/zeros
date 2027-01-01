import SwiftUI
import Testing
import UIKit
import ZerosCore
@testable import Zeros

/// The field's text view on a real window, with a stand-in for SwiftUI behind it.
@MainActor
struct ComposerTextInputTests {
    private let mark = "\u{FFFC}"
    private let file = ComposerPill(kind: .file, value: "App/ActivityLead.swift")
    private let folder = ComposerPill(kind: .folder, value: "App/Design")

    /// What the assembly holds, and the text view as SwiftUI would drive it.
    @MainActor private final class Page {
        var text = ComposerText() { didSet { writes += 1 } }
        var selection = NSRange(location: .max, length: 0)
        var isEditing = true
        var isListOpen = false
        var writes = 0
        var keys: [ComposerKey] = []
        var pasted: [NSItemProvider] = []
        var long: String?
        var isOver = false
        let coordinator: ComposerTextView.Coordinator
        private let window: UIWindow

        var input: ComposerTextInput { coordinator.input }

        init(_ text: ComposerText = ComposerText(), width: CGFloat = 370) throws {
            self.text = text
            let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
            window = UIWindow(windowScene: scene)
            // Its own bindings need the page, so it starts with those of nothing.
            coordinator = ComposerTextView.Coordinator(ComposerTextView(
                text: .constant(ComposerText()), selection: .constant(NSRange()), isEditing: .constant(false),
                placeholder: "", workspace: "", pillMenu: { _, _ in nil }, key: { _ in true }, pastes: { _ in },
                pastesLong: { _ in }, overflows: { _ in }))
            update()
            window.makeKeyAndVisible()
            window.addSubview(input)
            layOut(width: width)
        }

        func update() {
            input.show(ComposerTextView(
                text: Binding { self.text } set: { self.text = $0 },
                selection: Binding { self.selection } set: { self.selection = $0 },
                isEditing: Binding { self.isEditing } set: { self.isEditing = $0 },
                placeholder: "Send follow up", workspace: "one", isListOpen: isListOpen,
                pillMenu: { pill, _ in UIMenu(title: pill.label) },
                key: { self.keys.append($0); return true }, pastes: { self.pasted = $0 },
                pastesLong: { self.long = $0 }, overflows: { self.isOver = $0 }))
        }

        func layOut(width: CGFloat = 370) {
            let height = min(input.height(of: width), input.tallest)
            input.frame = CGRect(x: 0, y: 100, width: width, height: height)
            input.layoutIfNeeded()
        }

        /// The delete key asks this before it takes anything away.
        func deletes(_ range: NSRange) -> Bool {
            coordinator.textView(input, shouldChangeTextIn: range, replacementText: "")
        }
    }

    private func attribute(_ key: NSAttributedString.Key, of page: Page, at place: Int) -> Any? {
        page.input.textStorage.attribute(key, at: place, effectiveRange: nil)
    }

    // MARK: Between SwiftUI and the text view

    @Test func whatYouTypeArrivesOnce() throws {
        let page = try Page()
        page.input.insertText("hi")
        #expect(page.text == ComposerText("hi"))
        #expect(page.selection == NSRange(location: 2, length: 0))
        #expect(page.isEditing && page.input.isFirstResponder)
        let writes = page.writes
        page.update()
        #expect(page.writes == writes)
    }

    @Test func anUnfinishedWordOutlivesAnUpdate() throws {
        let page = try Page(ComposerText("change \(mark) ", pills: [file]))
        page.input.setMarkedText("に", selectedRange: NSRange(location: 1, length: 0))
        #expect(page.text == ComposerText("change \(mark) に", pills: [file]))
        page.update()
        #expect(page.input.markedTextRange != nil)
        // Return and the arrows are the Asian keyboard's now.
        #expect(page.input.keyCommands?.contains { $0.input == "\r" } != true)
    }

    @Test func theCursorStaysWhereYouPutIt() throws {
        let page = try Page(ComposerText("one two"))
        page.input.selectedRange = NSRange(location: 3, length: 0)
        page.update()
        #expect(page.input.selectedRange == NSRange(location: 3, length: 0))
        #expect(page.selection == NSRange(location: 3, length: 0))
    }

    @Test func aPillFromTheListTakesTheMentionsPlaceAndUndoTakesItBack() async throws {
        let page = try Page(ComposerText("look at "))
        page.input.insertText("@act")
        // Undo takes back all that happened in one turn of the main loop.
        try await Task.sleep(for: .milliseconds(50))
        let mention = try #require(page.text.mention(at: page.selection.location))
        let edit = page.text.replacing(mention.range, with: file)
        (page.text, page.selection) = (edit.text, NSRange(location: edit.cursor, length: 0))
        page.update()
        #expect(page.input.held == ComposerText("look at \(mark) ", pills: [file]))
        #expect(page.input.selectedRange == NSRange(location: 10, length: 0))

        try await Task.sleep(for: .milliseconds(50))
        let undo = try #require(page.input.undoManager)
        undo.undo()
        #expect(page.text == ComposerText("look at @act"))
        undo.redo()
        #expect(page.text == ComposerText("look at \(mark) ", pills: [file]))
    }

    @Test func aDraftIsNoStepToUndo() throws {
        let page = try Page(ComposerText("change \(mark)", pills: [file]))
        #expect(page.input.undoManager?.canUndo != true)
        #expect(page.input.held == ComposerText("change \(mark)", pills: [file]))
        #expect(page.input.selectedRange == NSRange(location: 8, length: 0))
    }

    @Test func aSentMessageLeavesAnEmptyField() throws {
        let page = try Page(ComposerText("change \(mark)", pills: [file]))
        page.text = ComposerText()
        page.update()
        #expect(page.input.textStorage.length == 0 && page.input.undoManager?.canUndo != true)
        page.input.insertText("next")
        #expect(attribute(.font, of: page, at: 0) as? UIFont == page.input.style.font)
        #expect(page.text == ComposerText("next"))
    }

    // MARK: Pills

    @Test func deleteSelectsAPillAndTheNextOneTakesIt() throws {
        let page = try Page(ComposerText("change \(mark)", pills: [file]))
        let pill = NSRange(location: 7, length: 1)
        #expect(!page.deletes(pill))
        #expect(page.input.selectedRange == pill && page.selection == pill)
        #expect(page.deletes(pill))
        page.input.deleteBackward()
        #expect(page.text == ComposerText("change ") && page.selection == NSRange(location: 7, length: 0))

        try #require(page.input.undoManager).undo()
        #expect(page.text == ComposerText("change \(mark)", pills: [file]))
    }

    @Test func aDeletedPillLeavesOneSpace() throws {
        let page = try Page(ComposerText("change \(mark) now", pills: [file]))
        page.input.selectedRange = NSRange(location: 7, length: 1)
        page.input.deleteBackward()
        #expect(page.text == ComposerText("change now") && page.selection == NSRange(location: 7, length: 0))

        try #require(page.input.undoManager).undo()
        #expect(page.text == ComposerText("change \(mark) now", pills: [file]))
    }

    @Test func wordsBehindAPillHaveNothingOfIt() throws {
        let page = try Page(ComposerText(mark, pills: [file]))
        page.input.insertText("x")
        #expect(attribute(.attachment, of: page, at: 1) == nil)
        #expect(attribute(.baselineOffset, of: page, at: 1) as? CGFloat
            == page.input.style.words[.baselineOffset] as? CGFloat)
    }

    /// The top of each line and where its letters stand.
    private func lines(_ text: ComposerText) throws -> [(top: CGFloat, baseline: CGFloat)] {
        let page = try Page(text)
        let layout = try #require(page.input.textLayoutManager)
        var lines: [(CGFloat, CGFloat)] = []
        layout.enumerateTextLayoutFragments(from: layout.documentRange.location, options: .ensuresLayout) { fragment in
            for line in fragment.textLineFragments {
                let top = fragment.layoutFragmentFrame.minY + line.typographicBounds.minY
                lines.append((top, top + line.glyphOrigin.y))
            }
            return true
        }
        return lines
    }

    @Test func aPillMovesNoLine() throws {
        let plain = try lines(ComposerText("one\ntwo\nthree"))
        let pills = try lines(ComposerText("one \(mark)\n\(mark)\nthree", pills: [file, folder]))
        #expect(plain.count == 3 && pills.count == 3)
        for (plain, pill) in zip(plain, pills) {
            #expect(abs(plain.top - pill.top) < 0.5 && abs(plain.baseline - pill.baseline) < 0.5)
        }
    }

    @Test func theCursorIsAsHighBesideAPill() throws {
        func cursor(_ text: ComposerText, at place: Int) throws -> CGRect {
            let input = try Page(text).input
            return input.caretRect(for: try #require(input.position(from: input.beginningOfDocument, offset: place)))
        }
        let usual = try cursor(ComposerText("change it"), at: 7)
        for (text, place) in [(ComposerText("change \(mark)", pills: [file]), 8), (ComposerText("\(mark) it", pills: [file]), 0),
                              (ComposerText("\(mark)\(mark)", pills: [file, folder]), 1)] {
            let beside = try cursor(text, at: place)
            #expect(abs(beside.minY - usual.minY) < 1.5 && abs(beside.height - usual.height) < 1.5, "\(beside), \(usual)")
        }
    }

    @Test func aPillIsFoundWhereItStands() throws {
        let page = try Page(ComposerText("one\ntwo\n\(mark)", pills: [file]))
        let pill = try #require(page.input.frame(ofPillAt: 8)), line = page.input.style.line
        #expect(abs(pill.minX - 16) < 0.5 && abs(pill.minY - 2 * line) < 0.5)
        #expect(abs(pill.width - page.input.style.width(of: file)) < 0.5)
    }

    @Test func aLongNameStaysWithinTheLine() throws {
        let long = ComposerPill(kind: .file, value: String(repeating: "Composer", count: 9) + "Tests.swift")
        let page = try Page(ComposerText("look at \(mark) first", pills: [long]))
        let pill = try #require(page.input.frame(ofPillAt: 8))
        #expect(pill.minX >= 15.5 && pill.maxX <= 354.5)
        #expect(page.input.style.shortened("ComposerAttachmentUploadAndRetryTests.swift", to: 230).hasSuffix("…Tests.swift"))
        #expect(page.input.style.shortened("Tests.swift", to: 230) == "Tests.swift")
        #expect(pill.height == page.input.style.line)
    }

    @Test func aLongFileNameEndsBetweenWords() throws {
        let long = ComposerPill(kind: .file, value: "ComposerAttachmentUploadAndRetryTests.swift")
        let cut = ComposerPill(kind: .file, value: "ComposerAttachment…Tests.swift")
        let page = try Page(ComposerText("look at \(mark) first", pills: [long]), width: 370)
        let pill = try #require(page.input.frame(ofPillAt: 8))
        let style = page.input.style
        #expect(abs(pill.width - style.width(of: cut)) < 1, "\(pill.width) instead of \(style.width(of: cut))")
        #expect(style.shortened(long.label, to: pill.width - 34) == cut.label)
        #expect(page.input.held.pills == [long])
        page.layOut(width: 640)
        let wide = try #require(page.input.frame(ofPillAt: 8))
        #expect(abs(wide.width - style.width(of: long)) < 1)
        page.layOut(width: 370)
        #expect(page.input.frame(ofPillAt: 8)?.width == pill.width)
    }

    @Test func aPartialWordDoesNotFillTheSpaceBeforeTheEllipsis() {
        let categories: [UIContentSizeCategory] = [.extraSmall, .small, .medium, .large, .extraLarge, .extraExtraLarge,
            .extraExtraExtraLarge, .accessibilityMedium, .accessibilityLarge, .accessibilityExtraLarge,
            .accessibilityExtraExtraLarge, .accessibilityExtraExtraExtraLarge]
        let name = "ComposerAttachmentUploadAndRetryTests.swift"
        for size in categories {
            let style = ComposerTextStyle(UITraitCollection(preferredContentSizeCategory: size))
            func width(_ label: String, limit: CGFloat = .infinity) -> CGFloat {
                style.width(of: ComposerPill(kind: .file, value: label), limit: limit)
            }
            let around = 34 * style.line / 24
            let partial = width("ComposerAttachmentUp…Tests.swift")
            let whole = "ComposerAttachmentUpload…Tests.swift"
            #expect(style.shortened(name, to: partial - around) == "ComposerAttachment…Tests.swift", "\(size.rawValue)")
            #expect(width(name, limit: partial) == width("ComposerAttachment…Tests.swift"))
            #expect(style.shortened(name, to: width(whole) - around) == whole)
            #expect(style.shortened(name, to: width(name) - around) == name)
            #expect(width(name, limit: 277) <= 277)
        }
    }

    // MARK: Its height

    @Test func itGrowsToSixLinesAndThenScrolls() throws {
        let page = try Page()
        let line = page.input.style.line
        #expect(page.input.frame.height == line)
        page.input.insertText("1\n2\n3\n4\n5\n6")
        page.layOut()
        #expect(page.input.frame.height == 6 * line && !page.input.isScrollEnabled)
        page.input.insertText("\n7")
        page.layOut()
        #expect(page.input.frame.height == 6 * line && page.input.isScrollEnabled)
    }

    @Test(arguments: [0, 38]) func theCursorsLineStaysInSightWhenItGetsLower(cursor: Int) async throws {
        let page = try Page(ComposerText((1...16).map(String.init).joined(separator: "\n")))
        let input = page.input, line = input.style.line
        page.selection.location = cursor
        page.update()
        // As high as all of them, and as high as most of them.
        for lines in [20, 13] {
            input.frame.size.height = CGFloat(lines) * line
            input.layoutIfNeeded()
            page.layOut()
            #expect(input.frame.height == 6 * line)
            // At once, and it stays there.
            for pause in [0, 400] {
                try await Task.sleep(for: .milliseconds(pause))
                let place = input.caretRect(for: try #require(input.selectedTextRange).end)
                #expect(place.minY > input.bounds.minY - 2 && place.maxY < input.bounds.maxY + 2,
                        "\(lines) lines, after \(pause): \(place) in \(input.bounds)")
            }
        }
    }

    @Test func moreThanSixLinesAreTold() async throws {
        let page = try Page(ComposerText(String(repeating: "a\n", count: 7)))
        for _ in 0..<100 where !page.isOver { try await Task.sleep(for: .milliseconds(10)) }
        #expect(page.isOver)
    }

    // MARK: Keys, copying and dropping

    @Test func aRealKeyboardsKeys() throws {
        let page = try Page()
        func keys() -> Set<String> { Set((page.input.keyCommands ?? []).compactMap(\.input)) }
        #expect(keys().contains("\r") && !keys().contains(UIKeyCommand.inputUpArrow))
        page.isListOpen = true
        page.update()
        #expect(keys().isSuperset(of: ["\r", "\t", UIKeyCommand.inputUpArrow, UIKeyCommand.inputEscape]))
    }

    @Test func onlyPlainHardwareReturnChoosesInAnOpenList() throws {
        let page = try Page(ComposerText("/fast"))
        let input = page.input
        #expect(!input.chooseWithReturn(.keyboardReturnOrEnter, modifiers: []))
        page.isListOpen = true
        page.update()
        #expect(!input.chooseWithReturn(.keyboardReturnOrEnter, modifiers: .shift))
        #expect(!input.chooseWithReturn(.keyboardReturnOrEnter, modifiers: .command))
        #expect(!input.chooseWithReturn(.keyboardTab, modifiers: []))
        #expect(page.keys.isEmpty)
        #expect(input.chooseWithReturn(.keyboardReturnOrEnter, modifiers: []))
        #expect(page.keys == [.choose])
        input.insertText("\n")
        #expect(page.text == ComposerText("/fast\n"))
        input.setMarkedText("に", selectedRange: NSRange(location: 1, length: 0))
        #expect(input.markedTextRange != nil)
        #expect(!input.chooseWithReturn(.keyboardReturnOrEnter, modifiers: []))
        #expect(page.keys == [.choose])
    }

    @Test func pillsComeAlongIntoAnotherChat() throws {
        let page = try Page(ComposerText("change \(mark) now", pills: [file]))
        page.input.selectedRange = NSRange(location: 0, length: 12)
        page.input.copy(nil)
        #expect(UIPasteboard.general.string == "change App/ActivityLead.swift now")

        let other = try Page(ComposerText("and "))
        let takesWords = other.input.canPerformAction(
            #selector(UIResponderStandardEditActions.paste(_:)), withSender: nil)
        #expect(takesWords)
        other.input.paste(nil)
        #expect(other.text == ComposerText("and change \(mark) now", pills: [file]))
        #expect(other.selection == NSRange(location: 16, length: 0))
    }

    @Test func aPictureAndALongTextGoElsewhere() throws {
        let page = try Page()
        UIPasteboard.general.image = UIGraphicsImageRenderer(size: CGSize(width: 4, height: 4)).image {
            $0.fill(CGRect(x: 0, y: 0, width: 4, height: 4))
        }
        let takesPictures = page.input.canPerformAction(
            #selector(UIResponderStandardEditActions.paste(_:)), withSender: nil)
        #expect(takesPictures)
        page.input.paste(nil)
        #expect(page.pasted.count == 1)

        UIPasteboard.general.string = String(repeating: "a", count: 3001)
        page.input.paste(nil)
        #expect(page.long?.count == 3001)
        #expect(page.text == ComposerText() && page.input.textStorage.length == 0)
    }

    @Test func itTakesNoPartInDropping() throws {
        let page = try Page()
        #expect(!page.input.interactions.contains { $0 is UIDropInteraction || $0 is UIDragInteraction })
        #expect(!page.input.allowsEditingTextAttributes)
    }
}
