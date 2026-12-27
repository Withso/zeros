import Testing
import ZerosCore
@testable import Zeros

struct ComposerPillIconTests {
    private func icon(_ kind: ComposerPill.Kind, _ value: String) -> ComposerPillIcon {
        ComposerPillIcon(ComposerPill(kind: kind, value: value))
    }

    @Test func aFileHasTheLetterOfItsKind() {
        #expect(icon(.file, "App/ActivityLead.swift").face == .letter("S"))
        #expect(icon(.file, "src/View.TSX").face == .letter("T"))
        #expect(icon(.file, "package.json").tone == "yellow-text")
        #expect(icon(.file, "Makefile").face == .symbol("lucide-file-text"))
        #expect(icon(.file, ".swift/notes").face == .symbol("lucide-file-text"))
    }

    @Test func everythingElseHasASymbol() {
        #expect(icon(.folder, "src/a.ts").face == .symbol("lucide-folder"))
        #expect(icon(.pullRequest, "1598").tone == "green-text")
        #expect(icon(.skill, "zeros-ui").side == 14 && icon(.file, "a.md").side == 15)
    }
}
