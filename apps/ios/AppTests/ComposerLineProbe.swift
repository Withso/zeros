import SwiftUI
import Testing
import UIKit
import ZerosCore

@testable import Zeros

/// Temporary: says how high TextKit makes a line with a pill, for the ways to place words and pill. Fails on purpose.
@MainActor struct ComposerLineProbe {
    private final class Box: NSTextAttachment {
        var y: CGFloat = 0, height: CGFloat = 24
        override func attachmentBounds(for attributes: [NSAttributedString.Key: Any], location: any NSTextLocation,
                                       textContainer: NSTextContainer?, proposedLineFragment: CGRect,
                                       position: CGPoint) -> CGRect { CGRect(x: 0, y: y, width: 60, height: height) }
    }

    @Test func says() {
        let font = UIFont.preferredFont(forTextStyle: .body), raise = (24 - font.lineHeight) / 2
        var said = "font \(font.ascender) \(font.descender) \(font.lineHeight)"
        for words in [0, raise] {
            for pill in [0, raise, 2 * raise] {
                for (y, height) in [(font.descender, 24.0), (font.descender - raise, 24), (font.descender - raise, 24 - raise),
                                    (font.descender, 24 - raise), (font.descender + raise, 24 - raise)] {
                    said += "\nwords \(words) pill \(pill) y \(y) h \(height): "
                        + lines(font, words: words, pill: pill, y: y, height: height)
                }
            }
        }
        Issue.record("\(said)")
    }

    private func lines(_ font: UIFont, words: CGFloat, pill: CGFloat, y: CGFloat, height: CGFloat) -> String {
        let view = UITextView(frame: CGRect(x: 0, y: 0, width: 370, height: 400))
        view.textContainerInset = .zero
        let paragraph = NSMutableParagraphStyle()
        paragraph.minimumLineHeight = 24
        paragraph.maximumLineHeight = 24
        let look: [NSAttributedString.Key: Any] = [.font: font, .paragraphStyle: paragraph, .baselineOffset: words]
        let text = NSMutableAttributedString(string: "one\none ", attributes: look)
        let box = Box(data: nil, ofType: nil)
        (box.y, box.height) = (y, height)
        text.append(NSAttributedString(string: "\u{FFFC}",
                                       attributes: look.merging([.attachment: box, .baselineOffset: pill]) { $1 }))
        text.append(NSAttributedString(string: " one\nthree", attributes: look))
        view.attributedText = text
        guard let layout = view.textLayoutManager else { return "no layout" }
        var said = ""
        layout.enumerateTextLayoutFragments(from: layout.documentRange.location, options: .ensuresLayout) { fragment in
            let frame = fragment.layoutFragmentFrame
            for line in fragment.textLineFragments {
                let top = frame.minY + line.typographicBounds.minY
                said += "[\(round(top)) + \(round(line.typographicBounds.height)), base \(round(top + line.glyphOrigin.y))] "
            }
            if let place = layout.location(layout.documentRange.location, offsetBy: 8) {
                let box = fragment.frameForTextAttachment(at: place)
                if !box.isEmpty { said += "pill \(round(frame.minY + box.minY)) + \(round(box.height)) " }
            }
            return true
        }
        return said + "fits \(round(view.sizeThatFits(CGSize(width: 370, height: 9999)).height))"
    }

    private func round(_ number: CGFloat) -> CGFloat { (number * 100).rounded() / 100 }
}
