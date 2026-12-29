import Testing
@testable import Zeros

/// What a command printed, in the colours of the frames.
struct SessionOutputColorsTests {
    private func parts(_ text: String) -> [String] {
        SessionOutputColors.parts(text).map { "\($0.tone):\($0.text)" }
    }

    @Test func aTickIsGreenAndItsCountGrey() {
        #expect(parts("✓ ZerosCoreTests   39 passed") == ["good:✓", "plain: ZerosCoreTests", "quiet:   39 passed"])
        #expect(parts("  ✓ opens the saved list") == ["good:  ✓", "plain: opens the saved list"])
        #expect(parts("✗ keeps 2 places") == ["bad:✗", "plain: keeps", "quiet: 2 places"])
    }

    @Test func whatGoesOnIsGrey() {
        #expect(parts("Building for iPhone 17…") == ["quiet:Building for iPhone 17…"])
        #expect(parts("  … shows a working row") == ["quiet:  … shows a working row"])
    }

    @Test func aWordOverLinesFurtherInIsGrey() {
        #expect(parts("LaunchTests\n  ✓ keeps the place") == ["quiet:LaunchTests", "plain:\n", "good:  ✓", "plain: keeps the place"])
        #expect(parts("LaunchTests\nDone") == ["plain:LaunchTests\nDone"])
    }

    @Test func aPlaceInAFileIsGreyAndItsWordsAreNot() {
        #expect(parts("ActivityLead.swift:58\nvalue never used: waiting") == ["quiet:ActivityLead.swift:58", "plain:\nvalue never used: waiting"])
        #expect(parts("src/row.ts:12:3: missing") == ["quiet:src/row.ts:12:3:", "plain: missing"])
        // A list of files is what you asked for, and an address or a time is no place.
        #expect(parts("ActivityLead.swift\nPuzzleGlyph.swift") == ["plain:ActivityLead.swift\nPuzzleGlyph.swift"])
        #expect(parts("localhost:3000 is open") == ["plain:localhost:3000 is open"])
        #expect(parts("12:30 done") == ["plain:12:30 done"])
    }

    @Test func countsAndTheExitCodeAreGrey() {
        #expect(parts("2 errors, 0 warnings") == ["quiet:2 errors, 0 warnings"])
        #expect(parts("3 files changed, 10 insertions(+)") == ["quiet:3 files changed, 10 insertions(+)"])
        #expect(parts("exit 1") == ["quiet:exit 1"])
        #expect(parts("exit with care") == ["plain:exit with care"])
    }

    @Test func nothingIsLost() {
        let text = "\n  a\n\n✓ b  2 passed \nexit 0\n"
        #expect(SessionOutputColors.parts(text).map(\.text).joined() == text)
        #expect(SessionOutputColors.parts("").isEmpty)
    }
}
