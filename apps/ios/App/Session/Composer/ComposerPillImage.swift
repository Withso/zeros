import SwiftUI
import UIKit
import ZerosCore

/// How the words and pills of the field look at one text size: letters of 17 on lines of 24 at the usual one. A pill is
/// as high as its line and grows with it.
nonisolated struct ComposerTextStyle: Sendable {
    let traits: UITraitCollection
    let font: UIFont
    let line: CGFloat

    init(_ traits: UITraitCollection) {
        self.traits = traits
        font = .preferredFont(forTextStyle: .body, compatibleWith: traits)
        line = UIFontMetrics(forTextStyle: .body).scaledValue(for: 24, compatibleWith: traits)
    }

    /// How far below its letters a line reaches: TextKit adds the font's leading there, also to a line of a set height.
    /// So the height is set to that much less, and the letters stand in the middle of the line. Letters raised to the
    /// middle by hand would lift the pills out of their line.
    var below: CGFloat { font.leading - font.descender }

    /// What every letter has.
    var words: [NSAttributedString.Key: Any] { words(line - font.leading) }

    /// The same for a label, which stands in the middle of its line by itself.
    var hint: [NSAttributedString.Key: Any] {
        words(line).merging([.foregroundColor: color("fg3"), .baselineOffset: (line - font.lineHeight) / 2]) { $1 }
    }

    private func words(_ height: CGFloat) -> [NSAttributedString.Key: Any] {
        let paragraph = NSMutableParagraphStyle()
        paragraph.minimumLineHeight = height
        paragraph.maximumLineHeight = height
        return [.font: font, .foregroundColor: color("fg1"), .paragraphStyle: paragraph]
    }

    func color(_ name: String) -> UIColor { UIColor(Color(name)).resolvedColor(with: traits) }
}

/// A pill among the words. TextKit draws it as a picture, in the same pass as the letters: a view of its own would be
/// made anew with every letter typed beside it, and flicker. So the selection, undo and an Asian keyboard's unfinished
/// words treat it as any letter.
nonisolated final class ComposerPillAttachment: NSTextAttachment {
    let pill: ComposerPill
    /// It stands under your finger with its menu, so its place among the words is empty.
    var isLifted = false
    private let style: ComposerTextStyle
    /// TextKit asks for the same bounds as you type. The pill and its text size are fixed for this attachment.
    private var measured: (limit: CGFloat, label: String, width: CGFloat)?

    init(_ pill: ComposerPill, style: ComposerTextStyle) {
        self.pill = pill
        self.style = style
        super.init(data: nil, ofType: nil)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    /// Exactly the line, from its top to its bottom. Anything more would move the words of the lines that have a pill.
    /// Never wider than most of the line, so a word still fits beside it.
    override func attachmentBounds(for attributes: [NSAttributedString.Key: Any], location: any NSTextLocation,
                                   textContainer: NSTextContainer?, proposedLineFragment: CGRect,
                                   position: CGPoint) -> CGRect {
        let limit = (proposedLineFragment.width * 0.82).rounded(.down)
        let size = measured.flatMap { $0.limit == limit ? $0 : nil } ?? style.measure(pill, limit: limit)
        measured = size
        return CGRect(x: 0, y: -style.below, width: max(style.line, size.width), height: style.line)
    }

    override func image(for bounds: CGRect, attributes: [NSAttributedString.Key: Any], location: any NSTextLocation,
                        textContainer: NSTextContainer?) -> UIImage? {
        isLifted ? UIImage() : picture(width: bounds.width)
    }

    func picture(width: CGFloat, selected: Bool = false) -> UIImage {
        let label = measured.flatMap { $0.width == width ? $0.label : nil } ?? style.measure(pill, limit: width).label
        return style.image(of: pill, label: label, width: width, selected: selected)
    }
}

nonisolated extension ComposerTextStyle {
    private var pillCorner: CGFloat { 8 * scale }

    /// Round corners of 8. Apple's own path with that corner makes a capsule of anything as low as a line.
    func pillEdge(_ ground: CGRect, inset: CGFloat = 0) -> UIBezierPath {
        let ground = ground.insetBy(dx: inset, dy: inset), corner = min(pillCorner - inset, ground.width / 2, ground.height / 2)
        return UIBezierPath(cgPath: CGPath(roundedRect: ground, cornerWidth: corner, cornerHeight: corner, transform: nil))
    }

    private var scale: CGFloat { line / 24 }
    private var pillFont: UIFont { .systemFont(ofSize: 15 * scale) }

    func width(of pill: ComposerPill, limit: CGFloat = .infinity) -> CGFloat {
        measure(pill, limit: limit).width
    }

    fileprivate func measure(_ pill: ComposerPill, limit: CGFloat) -> (limit: CGFloat, label: String, width: CGFloat) {
        let around = (6 + ComposerPillIcon(pill).side + 5 + 8) * scale
        let label = shortened(pill.label, to: limit - around)
        let name = (label as NSString).size(withAttributes: [.font: pillFont])
        return (limit, label, min(limit, around + name.width.rounded(.up)))
    }

    /// Light with dark words when it is selected. A name that doesn't fit loses its middle: the beginning and the kind
    /// of file stay.
    fileprivate func image(of pill: ComposerPill, label: String, width: CGFloat, selected: Bool) -> UIImage {
        let ground = CGRect(x: 0, y: 0, width: width, height: line)
        let ink = color("fg1"), dark = color("bg1")
        let format = UIGraphicsImageRendererFormat(for: traits)
        return UIGraphicsImageRenderer(size: ground.size, format: format).image { _ in
            (selected ? ink : ink.withAlphaComponent(0.10)).setFill()
            pillEdge(ground).fill()
            if !selected {
                ink.withAlphaComponent(0.18).setStroke()
                let edge = pillEdge(ground, inset: 0.25)
                edge.lineWidth = 0.5
                edge.stroke()
            }
            let icon = ComposerPillIcon(pill)
            let side = icon.side * scale
            let square = CGRect(x: 6 * scale, y: (line - side) / 2, width: side, height: side)
            draw(icon, in: square, over: selected ? dark : nil)

            // As low as the words beside it.
            let start = square.maxX + 5 * scale
            let top = line - below - pillFont.ascender
            let name = CGRect(x: start, y: top, width: width - 8 * scale - start,
                              height: pillFont.lineHeight.rounded(.up))
            let paragraph = NSMutableParagraphStyle()
            paragraph.lineBreakMode = .byTruncatingMiddle
            (label as NSString).draw(in: name, withAttributes: [
                .font: pillFont, .foregroundColor: selected ? dark : ink, .paragraphStyle: paragraph,
            ])
        }
    }

    /// A name that doesn't fit, cut before its last word: "ComposerAttachment…Tests.swift". One whose last word would
    /// take more than half stays whole, and is cut in its middle as it is drawn.
    func shortened(_ name: String, to width: CGFloat) -> String {
        func fits(_ name: String) -> Bool { (name as NSString).size(withAttributes: [.font: pillFont]).width <= width }
        func begins(_ letter: Character) -> Bool { letter.isUppercase || "-_/ ".contains(letter) }
        guard !fits(name) else { return name }
        let end = name.lastIndex(of: ".") ?? name.endIndex
        guard let start = name[..<end].lastIndex(where: begins),
              name.distance(from: start, to: name.endIndex) * 2 < name.count else { return name }
        let last = "…" + name[start...]
        var first = name[..<start]
        while !first.isEmpty, !fits(first + last) { first.removeLast() }
        // Keep a partial word if dropping it would cost at least half the visible prefix.
        if first.endIndex < start, !begins(name[first.endIndex]), let word = first.lastIndex(where: begins),
           first.distance(from: first.startIndex, to: word) * 2 > first.count { first = first[..<word] }
        return first.isEmpty ? name : first + last
    }

    /// `over`: the colour of a symbol on the light ground of a selected pill. A file's letter keeps its own.
    private func draw(_ icon: ComposerPillIcon, in square: CGRect, over dark: UIColor?) {
        let tone = color(icon.tone)
        switch icon.face {
        case .letter(let letter):
            tone.withAlphaComponent(0.13).setFill()
            UIBezierPath(roundedRect: square, cornerRadius: 4 * scale).fill()
            let words = NSAttributedString(string: letter, attributes: [
                .font: UIFont.systemFont(ofSize: 10 * scale, weight: .bold), .foregroundColor: tone,
            ])
            let size = words.size()
            words.draw(at: CGPoint(x: square.midX - size.width / 2, y: square.midY - size.height / 2))
        case .symbol(let name):
            // Our symbols are 1.06 times as large as their point size; semibold is the drawings' line of 1.8.
            let size = UIImage.SymbolConfiguration(pointSize: square.width / 1.06, weight: .semibold)
            guard let symbol = UIImage(named: name, in: nil, with: size)?
                .withTintColor(dark ?? tone, renderingMode: .alwaysOriginal) else { return }
            symbol.draw(at: CGPoint(x: square.midX - symbol.size.width / 2, y: square.midY - symbol.size.height / 2))
        }
    }
}

/// What stands before a pill's name: the letter of a kind of file, or a symbol.
nonisolated struct ComposerPillIcon: Equatable {
    enum Face: Equatable { case letter(String), symbol(String) }

    let face: Face
    /// The name of its colour.
    let tone: String

    var side: CGFloat { if case .letter = face { 15 } else { 14 } }

    init(_ pill: ComposerPill) {
        (face, tone) = switch pill.kind {
        case .file: Self.file(pill.label)
        case .folder: (.symbol("lucide-folder"), "fg2")
        case .command: (.symbol("lucide-square-terminal"), "fg2")
        case .skill: (.symbol("lucide-book"), "fg2")
        case .pullRequest: (.symbol("lucide-git-pull-request"), "green-text")
        }
    }

    private static func file(_ name: String) -> (Face, String) {
        switch (name as NSString).pathExtension.lowercased() {
        case "swift": (.letter("S"), "orange-text")
        case "ts", "tsx": (.letter("T"), "accent-text")
        case "json": (.letter("{}"), "yellow-text")
        case "md": (.letter("M"), "fg2")
        case "yml", "yaml": (.letter("Y"), "red-text")
        case "css": (.letter("#"), "violet-text")
        default: (.symbol("lucide-file-text"), "fg2")
        }
    }
}
