import SwiftUI
import UIKit
import UniformTypeIdentifiers
import ZerosCore

/// The text view of the field. In UIKit, because SwiftUI's own fields can't hold a pill.
final class ComposerTextInput: UITextView {
    private(set) var style: ComposerTextStyle
    private var field: ComposerTextView
    /// The words and the selection that this view and SwiftUI last had in common. SwiftUI hands over all it has with
    /// every update, and only what differs from these came from outside. Anything else would write what you just typed
    /// over again and lose an Asian keyboard's unfinished word.
    private var agreed = (text: ComposerText(), selection: NSRange(location: 0, length: 0))
    /// The app changes the words, not you. SwiftUI knows, or is told once it is done.
    private var isPlacing = false
    private var measured: (width: CGFloat, height: CGFloat)?
    private var isOver = false
    /// How high it was when it was last laid out.
    private var lastHeight: CGFloat = 0

    private let hint = UILabel()
    private let touch = ComposerPillTouch()
    /// The selected pill, light, over the one among the words.
    private let light = UIImageView()

    init(_ field: ComposerTextView) {
        self.field = field
        style = ComposerTextStyle(.current)
        super.init(frame: .zero, textContainer: nil)
        backgroundColor = .clear
        tintColor = Self.tint
        let margin = ComposerTextView.margin
        textContainerInset = UIEdgeInsets(top: 0, left: margin, bottom: 0, right: margin)
        textContainer.lineFragmentPadding = 0
        // The field stands clear of the bars by itself.
        contentInsetAdjustmentBehavior = .never
        // Else a pasted picture would land among the words.
        allowsEditingTextAttributes = false
        allowedWritingToolsResultOptions = .plainText
        // UIKit puts the keyboard's grey guess at the next word among those you wrote, so it would be sent with them.
        inlinePredictionType = .no
        accessibilityIdentifier = "composer-text"
        hint.numberOfLines = 0
        hint.isAccessibilityElement = false
        light.isHidden = true
        light.layer.zPosition = 1
        for view in [hint, light, touch] { addSubview(view) }
        restyle()
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self, UITraitLegibilityWeight.self,
                                 UITraitUserInterfaceStyle.self]) { (input: ComposerTextInput, _) in input.restyle() }
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    private static let tint = UIColor(Color("accent"))

    // MARK: Between SwiftUI and the text view

    /// Takes over what changed outside: a pill from the list, dictated words, an emptied field.
    func show(_ field: ComposerTextView) {
        self.field = field
        isPlacing = true
        defer { isPlacing = false }
        if hint.text != field.placeholder { showHint() }
        accessibilityLabel = field.placeholder
        var moves = field.selection != agreed.selection
        if field.text != agreed.text {
            if field.text == ComposerText() {
                text = ""
            } else if let change = held.change(to: field.text) {
                replace(change.range, with: change.text)
            }
            // Undo neither brings back a sent message nor takes away a draft that was here before you came.
            if textStorage.length == 0 || window == nil { undoManager?.removeAllActions() }
            wordsChanged()
            moves = true
        }
        if field.isEditing, !isFirstResponder, window != nil { moves = becomeFirstResponder() || moves }
        if moves {
            let start = min(field.selection.location, textStorage.length)
            let length = min(field.selection.length, textStorage.length - start)
            moveSelection(to: NSRange(location: start, length: length))
            scrollRangeToVisible(selectedRange)
        }
        agreed = (field.text, field.selection)
        // Closing the keyboard may still correct the last word, and SwiftUI can't hear of it during its own update.
        if !field.isEditing, isFirstResponder {
            Task { if !self.field.isEditing { resignFirstResponder() } }
        }
    }

    /// Tells SwiftUI what you did. The words go first, because the selection is counted in them.
    private func report() {
        guard !isPlacing else { return }
        let text = held, selection = selectedRange
        if text != agreed.text {
            let previous = agreed.text
            agreed.text = text
            field.text = text
            field.typed(previous, text)
        }
        if selection != agreed.selection {
            agreed.selection = selection
            field.selection = selection
        }
    }

    func wordsChanged() {
        measured = nil
        hint.isHidden = textStorage.length > 0
        setNeedsLayout()
        report()
        // UIKit selects what came back right after it.
        if undoManager?.isUndoing == true { Task { undone() } }
    }

    func moveSelection(to range: NSRange) {
        selectedRange = range
        selectionChanged()
    }

    func selectionChanged() {
        // Behind a pill UIKit would go on with the pill's.
        if markedTextRange == nil { typingAttributes = style.words }
        setNeedsLayout()
        report()
    }

    func shouldBeginEditing() -> Bool { field.shouldBeginEditing(self) }

    func editingChanged(_ isEditing: Bool) {
        if field.isEditing != isEditing { field.isEditing = isEditing }
        setNeedsLayout()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        guard window != nil else { return }
        // Before, there was no keyboard to open and no screen to take half of.
        show(field)
        invalidateIntrinsicContentSize()
    }

    /// A space beside a deleted pill may have gone along, and undo selects both. Selected is the pill.
    private func undone() {
        guard isFirstResponder, selectedRange.length == 2 else { return }
        let places = [selectedRange.location, selectedRange.location + 1]
        guard let place = places.first(where: { pill(at: $0) != nil }),
              let other = places.first(where: { pill(at: $0) == nil }),
              (textStorage.string as NSString).character(at: other) == 0x20 else { return }
        moveSelection(to: NSRange(location: place, length: 1))
    }

    // MARK: The words and pills

    var held: ComposerText { ComposerText(textStorage.string) { pill(at: $0)?.pill } }

    var pills: [(place: Int, attachment: ComposerPillAttachment)] {
        var pills: [(Int, ComposerPillAttachment)] = []
        textStorage.enumerateAttribute(.attachment, in: whole) { value, range, _ in
            if let pill = value as? ComposerPillAttachment { pills.append((range.location, pill)) }
        }
        return pills
    }

    private var whole: NSRange { NSRange(location: 0, length: textStorage.length) }

    private func pill(at place: Int) -> ComposerPillAttachment? {
        guard place < textStorage.length else { return nil }
        return textStorage.attribute(.attachment, at: place, effectiveRange: nil) as? ComposerPillAttachment
    }

    private var selectedPill: ComposerPillAttachment? {
        selectedRange.length == 1 ? pill(at: selectedRange.location) : nil
    }

    private func attributes(of pill: ComposerPill) -> [NSAttributedString.Key: Any] {
        let attachment = ComposerPillAttachment(pill, style: style)
        attachment.accessibilityLabel = pill.label
        return style.words.merging([.attachment: attachment]) { $1 }
    }

    /// In UIKit's own way of typing, so that undo takes it back. That way takes only letters; the pills' marks get
    /// their pills right after.
    private func replace(_ range: NSRange, with new: ComposerText) {
        unmarkText()
        guard let start = position(from: beginningOfDocument, offset: range.location),
              let end = position(from: start, offset: range.length),
              let place = textRange(from: start, to: end) else { return }
        replace(place, withText: new.string)
        var mark = range.location
        for part in new.parts {
            switch part {
            case .words(let words): mark += words.utf16.count
            case .pill(let pill):
                textStorage.addAttributes(attributes(of: pill), range: NSRange(location: mark, length: 1))
                mark += 1
            }
        }
    }

    /// Puts words where the cursor is, or in place of a range, as if you had typed them.
    private func insert(_ new: ComposerText, over range: NSRange? = nil) {
        let range = range ?? selectedRange
        isPlacing = true
        replace(range, with: new)
        selectedRange = NSRange(location: range.location + new.string.utf16.count, length: 0)
        isPlacing = false
        wordsChanged()
        scrollRangeToVisible(selectedRange)
    }

    /// UIKit would take the space before a selected pill along, also from the end, where the next word needs it.
    override func deleteBackward() {
        guard selectedPill != nil else { return super.deleteBackward() }
        insert(ComposerText(), over: held.rangeToRemove(pillAt: selectedRange.location))
    }

    private func restyle() {
        style = ComposerTextStyle(traitCollection)
        let pills = pills
        textStorage.setAttributes(style.words, range: whole)
        for (place, old) in pills {
            textStorage.setAttributes(attributes(of: old.pill), range: NSRange(location: place, length: 1))
        }
        typingAttributes = style.words
        showHint()
        invalidateIntrinsicContentSize()
    }

    private func showHint() {
        hint.attributedText = NSAttributedString(string: field.placeholder, attributes: style.hint)
        measured = nil
        setNeedsLayout()
    }

    /// A pill is read by its name.
    override var accessibilityValue: String? {
        get { held.spoken }
        set {}
    }

    // MARK: Its height

    /// How high the words are at a width, without scrolling. In whole lines, since UIKit measures an empty line lower.
    func height(of width: CGFloat) -> CGFloat {
        if let measured, measured.width == width { return measured.height }
        let space = CGSize(width: width, height: .greatestFiniteMagnitude)
        let hinted = CGSize(width: width - 2 * ComposerTextView.margin, height: space.height)
        let words = hint.isHidden ? sizeThatFits(space).height : hint.sizeThatFits(hinted).height
        let lines = max(1, (words / style.line).rounded()) * style.line
        // Another keyboard's letters may need more than their line, and every line has to be seen.
        let height = words > lines + 1 ? words.rounded(.up) : lines
        measured = (width, height)
        return height
    }

    /// Six lines. With the largest letters fewer: the whole field, with its edges and its row of buttons, takes at most
    /// half of the screen.
    var tallest: CGFloat {
        let rest = ComposerSize.wordsTop + ComposerSize.belowWords
        return min(CGFloat(ComposerSize.lines) * style.line, (window?.bounds.height ?? .infinity) / 2 - rest)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard bounds.width > 2 * ComposerTextView.margin else { return }
        let words = height(of: bounds.width)
        // While it still grows it doesn't scroll: UIKit would move the words up for the new line, and down again once
        // the field has grown.
        let scrolls = words > bounds.height + 0.5
        let isLower = bounds.height < lastHeight - 0.5
        lastHeight = bounds.height
        if scrolls != isScrollEnabled || isLower {
            isScrollEnabled = scrolls
            // UIKit keeps the first line it shows, and the cursor would be below the last one.
            if scrolls { showCursor(among: words) }
        }
        // The selection's handles stand out above the first line.
        clipsToBounds = scrolls
        hint.frame = CGRect(x: ComposerTextView.margin, y: 0, width: bounds.width - 2 * ComposerTextView.margin,
                            height: words)
        layOutSelectedPill()
        let isOver = words > tallest - 0.5
        if isOver != self.isOver {
            self.isOver = isOver
            // SwiftUI may be in the middle of its layout.
            Task { field.overflows(isOver) }
        }
    }

    /// Scrolls to the cursor's line, at once: UIKit's own way there takes a while, and shows other lines meanwhile.
    private func showCursor(among words: CGFloat) {
        guard let end = selectedTextRange?.end else { return }
        let cursor = caretRect(for: end)
        guard !cursor.isNull, !cursor.isInfinite else { return }
        // In whole lines, so that none is cut.
        let top = ((cursor.minY + 1) / style.line).rounded(.down) * style.line
        let bottom = ((cursor.maxY - 1) / style.line).rounded(.up) * style.line
        contentOffset.y = min(max(min(contentOffset.y, top), bottom - bounds.height), max(0, words - bounds.height))
    }

    /// The light pill says what is selected, so UIKit's blue ground and handles go.
    private func showSelection(_ shows: Bool) {
        for case let selection as UITextSelectionDisplayInteraction in interactions where selection.isActivated != shows {
            selection.isActivated = shows
            // On iOS 26.5 the handles stay away without this.
            if shows { selection.setNeedsSelectionUpdate() }
        }
    }

    private func layOutSelectedPill() {
        if isFirstResponder { showSelection(selectedPill == nil) }
        guard isFirstResponder, let pill = selectedPill, !pill.isLifted, let frame = frame(ofPillAt: selectedRange.location) else {
            light.isHidden = true
            return
        }
        light.image = pill.picture(width: frame.width, selected: true)
        light.frame = frame
        light.isHidden = false
    }

    /// Nil while it is scrolled out of sight.
    func frame(ofPillAt place: Int) -> CGRect? {
        guard let layout = textLayoutManager,
              let location = layout.location(layout.documentRange.location, offsetBy: place),
              let lines = layout.textLayoutFragment(for: location) else { return nil }
        let frame = lines.frameForTextAttachment(at: location)
        guard !frame.isEmpty else { return nil }
        return frame.offsetBy(dx: lines.layoutFragmentFrame.minX + textContainerInset.left,
                              dy: lines.layoutFragmentFrame.minY + textContainerInset.top)
    }

    // MARK: Touching a pill

    /// The pill under a finger. While words are selected a touch may be for their handles, so there is none.
    private func touchedPill(at point: CGPoint) -> (place: Int, frame: CGRect)? {
        guard selectedRange.length == 0 || selectedPill != nil else { return nil }
        for (place, _) in pills {
            if let frame = frame(ofPillAt: place), frame.contains(point) { return (place, frame) }
        }
        return nil
    }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        let hit = super.hitTest(point, with: event)
        guard hit != nil, let pill = touchedPill(at: point) else {
            return hit === touch ? self : hit
        }
        touch.place = pill.place
        touch.frame = pill.frame
        return touch
    }

    /// The text view's own taps and holds would put the cursor beside the pill.
    override func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
        if recognizer.view === self, recognizer !== panGestureRecognizer,
           touchedPill(at: recognizer.location(in: self)) != nil { return false }
        return super.gestureRecognizerShouldBegin(recognizer)
    }

    fileprivate func select(pillAt place: Int) {
        guard pill(at: place) != nil else { return }
        becomeFirstResponder()
        moveSelection(to: NSRange(location: place, length: 1))
    }

    fileprivate func menu(ofPillAt place: Int) -> UIMenu? {
        pill(at: place).flatMap { field.pillMenu($0.pill, place) }
    }

    /// The pill as it lifts off under your finger, on a ground of its own.
    fileprivate func preview(ofPillAt place: Int) -> UITargetedPreview? {
        guard window != nil, let pill = pill(at: place), let frame = frame(ofPillAt: place) else { return nil }
        let picture = UIImageView(image: pill.picture(width: frame.width))
        let look = UIPreviewParameters()
        look.backgroundColor = style.color("bg2")
        look.visiblePath = style.pillEdge(picture.bounds)
        return UITargetedPreview(view: picture, parameters: look, target: UIPreviewTarget(
            container: self, center: CGPoint(x: frame.midX, y: frame.midY)))
    }

    /// Its menu opened, or closed again. Drawn as before, the pill would stand there twice.
    fileprivate func lift(pillAt lifted: Int?) {
        for (place, pill) in pills where pill.isLifted != (place == lifted) {
            pill.isLifted = place == lifted
            textStorage.edited(.editedAttributes, range: NSRange(location: place, length: 1), changeInLength: 0)
        }
        setNeedsLayout()
    }

    // MARK: A real keyboard

    #if DEBUG
    // Only the opted-in fixture exposes routing events to XCTest. Never record characters or draft content.
    private var keyTrace: String? = {
        let arguments = ProcessInfo.processInfo.arguments
        return arguments.contains("-fixture-account") && arguments.contains("-fixture-return-probe") ? "keys" : nil
    }()

    override var accessibilityLabel: String? {
        get { keyTrace ?? super.accessibilityLabel }
        set { super.accessibilityLabel = newValue }
    }
    #endif

    /// The keys on the screen never come here, so there Return makes a new line. With a real keyboard Shift and Return
    /// does, as this names only Return alone.
    override var keyCommands: [UIKeyCommand]? {
        // These keys choose among the words an Asian keyboard offers.
        guard markedTextRange == nil else { return super.keyCommands }
        let list = [UIKeyCommand.inputUpArrow, UIKeyCommand.inputDownArrow, "\t", UIKeyCommand.inputEscape]
        // While picking, only the picker's plain Return should compete for this shortcut.
        let inherited = (super.keyCommands ?? []).filter {
            !(field.isListOpen && $0.input == "\r" && $0.modifierFlags.isEmpty)
        }
        return inherited + (["\r"] + (field.isListOpen ? list : [])).map { key in
            let command = UIKeyCommand(input: key, modifierFlags: [], action: #selector(pressed(_:)))
            command.wantsPriorityOverSystemBehavior = true
            return command
        }
    }

    /// A hardware press can arrive directly instead of as a shortcut. Don't pass a handled Return on to Send.
    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        if presses.count == 1, let key = presses.first?.key,
           chooseWithReturn(key.keyCode, modifiers: key.modifierFlags) { return }
        if field.isListOpen, presses.contains(where: { $0.key?.keyCode == .keyboardEscape }), field.key(.close) { return }
        super.pressesBegan(presses, with: event)
    }

    func chooseWithReturn(_ code: UIKeyboardHIDUsage, modifiers: UIKeyModifierFlags) -> Bool {
        guard code == .keyboardReturnOrEnter || code == .keyboardReturn else { return false }
        #if DEBUG
        keyTrace?.append(!modifiers.isEmpty ? " press-modified" : markedTextRange != nil ? " press-marked" :
                         field.isListOpen ? " press-choose" : " press-closed")
        #endif
        guard modifiers.isEmpty, markedTextRange == nil, field.isListOpen else { return false }
        return field.key(.choose)
    }

    @objc private func pressed(_ command: UIKeyCommand) {
        let key: ComposerKey = switch command.input {
        case UIKeyCommand.inputUpArrow: .up
        case UIKeyCommand.inputDownArrow: .down
        case UIKeyCommand.inputEscape: .close
        case "\t": .choose
        default: field.isListOpen ? .choose : .send
        }
        #if DEBUG
        if key == .up { keyTrace?.append(" up") }
        if command.input == "\r" { keyTrace?.append(key == .choose ? " command-choose" : " command-send") }
        #endif
        if !field.key(key), command.input == "\r" { insertText("\n") }
    }

    // MARK: Copying and pasting

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        // UIKit offers Paste only for words.
        if action == #selector(paste(_:)) { return UIPasteboard.general.numberOfItems > 0 }
        return super.canPerformAction(action, withSender: sender)
    }

    override func copy(_ sender: Any?) {
        let copied = held.copied(selectedRange, workspace: field.workspace)
        var item: [String: Any] = [UTType.utf8PlainText.identifier: copied.plain]
        item[ComposerText.clipType] = copied.clip
        UIPasteboard.general.setItems([item])
    }

    override func cut(_ sender: Any?) {
        copy(sender)
        insert(ComposerText())
    }

    /// A picture goes before the words that come with it, as on the Mac.
    override func paste(_ sender: Any?) {
        let board = UIPasteboard.general
        let clip = board.data(forPasteboardType: ComposerText.clipType)
        let pictures = clip == nil ? board.itemProviders.filter(\.isPicture) : []
        guard pictures.isEmpty, let words = board.string ?? board.url?.absoluteString else {
            return field.pastes(pictures.isEmpty ? board.itemProviders : pictures)
        }
        switch ComposerText.pasted(words, clip: clip, workspace: field.workspace) {
        case .words(let text): insert(text)
        case .file(let text): field.pastesLong(text)
        }
    }

    /// The whole chat takes what you drop. Here it would land in the words, and words dragged out of here would land in
    /// the chat.
    override func addInteraction(_ interaction: any UIInteraction) {
        guard !(interaction is UIDropInteraction), !(interaction is UIDragInteraction) else { return }
        super.addInteraction(interaction)
    }
}

private extension NSItemProvider {
    var isPicture: Bool {
        [UTType.image, .audiovisualContent].contains { hasItemConformingToTypeIdentifier($0.identifier) }
    }
}

/// Lies on the pill under your finger, and has the pill's tap and its menu. The menu's own gestures can be told from
/// those of the text view only on another view.
private final class ComposerPillTouch: UIView, UIContextMenuInteractionDelegate {
    var place = 0

    private var input: ComposerTextInput? { superview as? ComposerTextInput }

    init() {
        super.init(frame: .zero)
        addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(tapped)))
        addInteraction(UIContextMenuInteraction(delegate: self))
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    @objc private func tapped() { input?.select(pillAt: place) }

    func contextMenuInteraction(_ interaction: UIContextMenuInteraction,
                                configurationForMenuAtLocation location: CGPoint) -> UIContextMenuConfiguration? {
        guard let menu = input?.menu(ofPillAt: place) else { return nil }
        return UIContextMenuConfiguration(identifier: place as NSNumber, previewProvider: nil) { _ in menu }
    }

    func contextMenuInteraction(_ interaction: UIContextMenuInteraction, willDisplayMenuFor configuration: UIContextMenuConfiguration,
                                animator: (any UIContextMenuInteractionAnimating)?) {
        input?.lift(pillAt: place)
    }

    func contextMenuInteraction(_ interaction: UIContextMenuInteraction, willEndFor configuration: UIContextMenuConfiguration,
                                animator: (any UIContextMenuInteractionAnimating)?) {
        let input = input
        if let animator { animator.addCompletion { input?.lift(pillAt: nil) } } else { input?.lift(pillAt: nil) }
    }

    func contextMenuInteraction(_ interaction: UIContextMenuInteraction, configuration: UIContextMenuConfiguration,
                                highlightPreviewForItemWithIdentifier identifier: any NSCopying) -> UITargetedPreview? {
        (identifier as? NSNumber).flatMap { input?.preview(ofPillAt: $0.intValue) }
    }

    func contextMenuInteraction(_ interaction: UIContextMenuInteraction, configuration: UIContextMenuConfiguration,
                                dismissalPreviewForItemWithIdentifier identifier: any NSCopying) -> UITargetedPreview? {
        (identifier as? NSNumber).flatMap { input?.preview(ofPillAt: $0.intValue) }
    }
}
