import CoreGraphics
import Testing
@testable import Zeros

@Suite struct BalancedLinesTests {
    /// Words of these widths, 4 apart, on lines 20 high.
    private func height(_ words: [CGFloat], _ width: CGFloat) -> CGFloat {
        var lines = 1, used: CGFloat = 0
        for word in words {
            if used > 0, used + 4 + word > width { lines += 1; used = word } else { used += (used > 0 ? 4 : 0) + word }
        }
        return CGFloat(lines) * 20
    }

    private func balanced(_ words: [CGFloat], in width: CGFloat) -> CGFloat {
        BalancedLines.width(full: CGSize(width: width, height: height(words, width)), atLeast: words.max() ?? 0) { height(words, $0) }
    }

    @Test func twoLinesBecomeEquallyLong() {
        // Full, the first line takes eight words and leaves one.
        let words = [CGFloat](repeating: 30, count: 9)
        #expect(height(words, 290) == 40)
        // Five words and four: 5 × 30 + 4 × 4.
        #expect((166...167).contains(balanced(words, in: 290)))
        #expect(height(words, 166) == 40)
    }

    @Test func oneLineKeepsItsWidth() {
        #expect(balanced([40, 40], in: 84) == 84)
    }

    @Test func neverNarrowerThanTheLongestWord() {
        #expect(balanced([200, 20], in: 200) == 200)
        #expect(balanced([200, 20, 20], in: 210) == 200)
    }
}
