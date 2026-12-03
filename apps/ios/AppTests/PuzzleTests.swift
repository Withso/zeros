import SwiftUI
import UIKit
import XCTest

@testable import Zeros

final class PuzzleTests: XCTestCase {
    private struct Beat: Decodable, Equatable {
        let ms: Int
        let moves: [PuzzleMove]
    }
    private struct Vector: Decodable {
        let seed, handSeed: String
        let initial, final: [Int]
        let beats: [Beat]
    }

    @MainActor func testDesktopSeedAndTimedMoves() throws {
        let url = try XCTUnwrap(
            Bundle(for: Self.self).url(forResource: "PuzzleVectors", withExtension: "json"))
        for vector in try JSONDecoder().decode([Vector].self, from: Data(contentsOf: url)) {
            let board = PuzzleBoard(seed: vector.seed, handSeed: vector.handSeed)
            XCTAssertEqual(board.cells, vector.initial)
            board.start(0)
            let beats: [Beat] = stride(from: 0, through: 6000, by: 20).compactMap { ms in
                let moves = board.step(Double(ms))
                return moves.isEmpty ? nil : Beat(ms: ms, moves: moves)
            }
            XCTAssertEqual(beats, vector.beats, vector.seed)
            XCTAssertEqual(board.cells, vector.final)
            board.start(12000)
            XCTAssertTrue(board.step(12000).isEmpty)
            XCTAssertEqual(board.cells, vector.final)
        }
    }

    @MainActor func testMotionRequiresEveryGate() {
        for mask in 0..<32 {
            let f = (0..<5).map { mask & (1 << $0) != 0 }
            XCTAssertEqual(
                MotionGate.allows(
                    visible: f[0], surface: f[1], foreground: f[2], reduced: f[3], lowPower: f[4]),
                mask == 7)
        }
    }

    @MainActor func testSymbolsFontAndActivitySemantics() throws {
        for icon in DomainGlyph.allCases {
            XCTAssertTrue(
                try XCTUnwrap(UIImage(named: "z-" + icon.rawValue)).isSymbolImage, icon.rawValue)
            XCTAssertFalse(icon.label.isEmpty)
        }
        XCTAssertNotNil(UIFont(name: "GeistMono-Regular", size: 13))
        XCTAssertNotNil(UIFont(name: "GeistMono-Light", size: 12))
        XCTAssertEqual(PuzzleGlyph.workspaceSeed(repositorySlug: nil, branch: "fix"), "/fix")
        XCTAssertEqual(
            ActivityLead(subject: .workspace(seed: "a/b"), working: true, mark: .attention)
                .stateLabel,
            "Needs input")
        XCTAssertEqual(
            ActivityLead(subject: .session(id: "abc"), mark: .done).stateLabel, "Finished")
    }

    @MainActor func testBarSymbolInkMatchesTabBarSizeAndCenter() throws {
        // Measure ink, not the tap target. At 2x the Quiet List reference was
        // 30×30 pixels for Workspaces and 41×39 pixels for Compose.
        for (glyph, baseline) in [
            (DomainGlyph.workspaces, CGSize(width: 15, height: 15)),
            (.newAgent, CGSize(width: 20.5, height: 19.5)),
        ] {
            let view = BarSymbol(glyph: glyph).foregroundStyle(.black)
                .frame(width: 58, height: 58).background(.white)
                .environment(\.dynamicTypeSize, .large)
            let renderer = ImageRenderer(content: view)
            renderer.scale = 2
            let image = try XCTUnwrap(renderer.cgImage)
            let gray = try XCTUnwrap(
                CGContext(
                    data: nil, width: image.width, height: image.height,
                    bitsPerComponent: 8, bytesPerRow: image.width,
                    space: CGColorSpaceCreateDeviceGray(), bitmapInfo: 0))
            gray.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
            let pixels = try XCTUnwrap(gray.data).assumingMemoryBound(to: UInt8.self)
            var bounds = CGRect.null
            for y in 0..<image.height {
                for x in 0..<image.width where pixels[y * image.width + x] < 112 {
                    bounds = bounds.union(CGRect(x: x, y: y, width: 1, height: 1))
                }
            }
            XCTAssertFalse(bounds.isNull)
            XCTAssertGreaterThanOrEqual(bounds.width / 2, max(21, baseline.width), glyph.label)
            XCTAssertGreaterThanOrEqual(bounds.height / 2, max(21, baseline.height), glyph.label)
            XCTAssertLessThanOrEqual(max(bounds.width, bounds.height) / 2, 25, glyph.label)
            XCTAssertEqual(bounds.midX, CGFloat(image.width) / 2, accuracy: 3, glyph.label)
            XCTAssertEqual(bounds.midY, CGFloat(image.height) / 2, accuracy: 3, glyph.label)
        }
    }

    @MainActor func testCompiledTextAndCanvasAreOpaqueAndReadable() throws {
        for style: UIUserInterfaceStyle in [.light, .dark] {
            let traits = UITraitCollection(userInterfaceStyle: style)
            func luminance(_ token: String) throws -> CGFloat {
                let color = try XCTUnwrap(UIColor(named: token)).resolvedColor(with: traits)
                var r: CGFloat = 0
                var g: CGFloat = 0
                var b: CGFloat = 0
                var a: CGFloat = 0
                XCTAssertTrue(color.getRed(&r, green: &g, blue: &b, alpha: &a))
                XCTAssertEqual(a, 1, accuracy: 0.001, token)
                func linear(_ x: CGFloat) -> CGFloat {
                    x <= 0.04045 ? x / 12.92 : pow((x + 0.055) / 1.055, 2.4)
                }
                return linear(r) * 0.2126 + linear(g) * 0.7152 + linear(b) * 0.0722
            }
            let canvas = try luminance("bg1")
            for name in [
                "fg1", "fg2", "fg3", "green-text", "red-text", "orange-text", "violet-text",
            ] {
                let ink = try luminance(name)
                XCTAssertGreaterThanOrEqual(
                    (max(ink, canvas) + 0.05) / (min(ink, canvas) + 0.05), 4.5, name)
            }
        }
    }
}
