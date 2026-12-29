import Foundation

/// The way between these words and a text view, which holds a pill as the same mark with a picture on it.
extension ComposerText {
    /// What a text view holds. `pill` is asked for the one at a place, counted in UTF-16 units. A mark without one is
    /// something the system put there for a moment, such as the placeholder of its dictation, and stands for nothing.
    public init(_ string: String, pillAt pill: (Int) -> ComposerPill?) {
        var words = String.UnicodeScalarView()
        var pills: [ComposerPill] = []
        var place = 0
        for scalar in string.unicodeScalars {
            defer { place += UTF16.width(scalar) }
            if scalar == Self.markScalar {
                guard let pill = pill(place) else { continue }
                pills.append(pill)
            }
            words.append(scalar)
        }
        self.init(String(words), pills: pills)
    }

    /// The one piece in which another text differs, and what stands there instead; nil when nothing differs. A text
    /// view that replaces only this keeps the rest as it is, and undo takes back no more than what changed.
    public func change(to new: ComposerText) -> (range: NSRange, text: ComposerText)? {
        guard new != self else { return nil }
        let old = Array(string.unicodeScalars), now = Array(new.string.unicodeScalars)
        let shorter = min(old.count, now.count)
        var head = 0, headPills = 0
        while head < shorter, old[head] == now[head] {
            if old[head] == Self.markScalar {
                guard pills[headPills] == new.pills[headPills] else { break }
                headPills += 1
            }
            head += 1
        }
        var tail = 0, tailPills = 0
        while tail < shorter - head, old[old.count - 1 - tail] == now[now.count - 1 - tail] {
            if old[old.count - 1 - tail] == Self.markScalar {
                guard pills[pills.count - 1 - tailPills] == new.pills[new.pills.count - 1 - tailPills] else { break }
                tailPills += 1
            }
            tail += 1
        }
        func units(_ scalars: ArraySlice<Unicode.Scalar>) -> Int { scalars.reduce(0) { $0 + UTF16.width($1) } }
        let range = NSRange(location: units(old[..<head]), length: units(old[head..<(old.count - tail)]))
        var piece = String.UnicodeScalarView()
        piece.append(contentsOf: now[head..<(now.count - tail)])
        return (range, ComposerText(String(piece), pills: Array(new.pills[headPills..<(new.pills.count - tailPills)])))
    }

    /// The words with each pill's name in its place, as VoiceOver reads them.
    public var spoken: String {
        parts.map { part in
            switch part {
            case .words(let words): words
            case .pill(let pill): pill.label
            }
        }.joined()
    }
}
