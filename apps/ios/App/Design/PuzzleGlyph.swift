import QuartzCore
import SwiftUI

nonisolated enum LoaderStyle: Hashable { case agent, stream, glass }

@MainActor private final class PuzzleClock: NSObject {
    static let shared = PuzzleClock()
    private var link: CADisplayLink?
    private var subscribers: [ObjectIdentifier: PuzzlePaint] = [:]

    func attach(_ paint: PuzzlePaint) {
        subscribers[ObjectIdentifier(paint)] = paint
        guard link == nil else { return }
        let link = CADisplayLink(target: self, selector: #selector(frame(_:)))
        link.preferredFrameRateRange = .init(minimum: 30, maximum: 60, preferred: 60)
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    func detach(_ paint: PuzzlePaint) {
        subscribers.removeValue(forKey: ObjectIdentifier(paint))
        if subscribers.isEmpty {
            link?.invalidate()
            link = nil
        }
    }

    @objc private func frame(_ link: CADisplayLink) {
        for paint in subscribers.values { paint.tick(link.timestamp * 1000) }
    }
}

private struct Slide {
    let from, to: Int
    let start: Double
}

@MainActor private final class PuzzlePaint: ObservableObject {
    let board: PuzzleBoard
    let style: LoaderStyle
    private var running = false
    private var last: Double?
    private var slides: [Int: Slide] = [:]
    private(set) var time = 0.0
    /// The Mac's curve (`puzzle-square.tsx`).
    private static let glide = UnitCurve.bezier(startControlPoint: UnitPoint(x: 0.55, y: 0),
                                                endControlPoint: UnitPoint(x: 0.25, y: 1))
    init(seed: String, style: LoaderStyle) {
        self.style = style
        board = PuzzleBoard(seed: seed)
    }

    func update(running: Bool, permitted: Bool) {
        let next = running && permitted
        if next && !self.running {
            board.start(time)
            last = nil
            PuzzleClock.shared.attach(self)
        }
        self.running = next
        if !permitted {
            slides.removeAll()
            objectWillChange.send()
        }
        if !next && slides.isEmpty { PuzzleClock.shared.detach(self) }
    }

    func tick(_ instant: Double) {
        time += last.map { max(0, min(instant - $0, 50)) } ?? 0
        last = instant
        let wasMoving = !slides.isEmpty
        slides = slides.filter { time - $0.value.start < 240 }
        if running && style == .agent {
            for move in board.step(time) {
                slides[move.tile] = Slide(from: move.from, to: move.to, start: time)
            }
        }
        if wasMoving || !slides.isEmpty || style != .agent { objectWillChange.send() }
        if !running && slides.isEmpty { PuzzleClock.shared.detach(self) }
    }

    func position(_ tile: Int) -> CGPoint {
        func point(_ cell: Int) -> CGPoint { CGPoint(x: cell % 4, y: cell / 4) }
        guard let slide = slides[tile] else { return point(board.cells[tile]) }
        let ease = Self.glide.value(at: (time - slide.start) / 240)
        let a = point(slide.from)
        let b = point(slide.to)
        return .init(x: a.x + (b.x - a.x) * ease, y: a.y + (b.y - a.y) * ease)
    }
}

struct PuzzleGlyph: View {
    var seed: String
    var working: Bool
    var style: LoaderStyle = .agent
    var surfaceActive = true
    var size: CGFloat = 20
    /// One colour for every tile in place of the quiet greys, as the boards draw the Run stream in a row or a card.
    var tint: Color? = nil

    static func workspaceSeed(repositorySlug: String?, branch: String) -> String {
        "\(repositorySlug ?? "")/\(branch)"
    }

    var body: some View {
        TileCanvas(glyph: self).id(Identity(seed: seed, style: style))
    }
    private struct Identity: Hashable {
        let seed: String
        let style: LoaderStyle
    }
}

private struct TileCanvas: View {
    let glyph: PuzzleGlyph
    @StateObject private var paint: PuzzlePaint
    @Environment(\.displayScale) private var scale
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.scenePhase) private var phase
    @State private var visible = false
    @State private var lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
    init(glyph: PuzzleGlyph) {
        self.glyph = glyph
        _paint = StateObject(wrappedValue: PuzzlePaint(seed: glyph.seed, style: glyph.style))
    }
    private var permitted: Bool {
        MotionGate.allows(
            visible: visible, surface: glyph.surfaceActive, foreground: phase == .active,
            reduced: reduced, lowPower: lowPower)
    }

    var body: some View {
        Canvas { context, box in
            let pitch = max(2, (box.width * 0.75 / 4).rounded())
            let gap = max(1, (pitch * 0.24 * scale).rounded()) / scale
            let side = pitch - gap
            let inset = ((box.width - pitch * 4 + gap) / 2 * scale).rounded() / scale
            let color =
                glyph.tint
                ?? (glyph.working
                    ? (contrast == .increased ? ZerosColor.ink : ZerosColor.secondary)
                    : (contrast == .increased ? ZerosColor.secondary : ZerosColor.quiet))
            func draw(_ x: CGFloat, _ y: CGFloat, _ tone: Color) {
                let rect = CGRect(
                    x: inset + pitch * x, y: inset + pitch * y, width: side, height: side)
                let path = Path(
                    roundedRect: rect, cornerSize: CGSize(width: side * 0.2, height: side * 0.2),
                    style: .continuous)
                context.fill(path, with: .color(tone))
            }
            if glyph.style == .agent {
                // The Mac's square has no gaps or round corners. One path: filled one by one, two tiles that touch would
                // show a hairline between them.
                let edge = ((box.width - pitch * 4) / 2 * scale).rounded() / scale
                var tiles = Path()
                for tile in paint.board.cells.indices {
                    let place = paint.position(tile)
                    tiles.addRect(CGRect(x: edge + pitch * place.x, y: edge + pitch * place.y, width: pitch, height: pitch))
                }
                context.fill(tiles, with: .color(color))
            } else {
                context.clip(
                    to: Path(CGRect(x: inset, y: inset, width: 4 * pitch, height: 4 * pitch)))
                let glass = glyph.style == .glass
                let pattern =
                    glass
                    ? [0, 1, 3, 4, 6, 9, 11, 12, 14, 15] : [0, 1, 3, 5, 6, 8, 10, 11, 12, 13]
                let beat = glass ? 100.0 : 95.0
                for cell in pattern {
                    let row = cell / 4
                    let t = max(
                        0, (permitted && glyph.working ? paint.time : 0) - Double(row) * beat)
                    let fraction = min(
                        1, t.truncatingRemainder(dividingBy: 4 * beat) / (glass ? 150 : 140))
                    let dx =
                        (floor(t / (4 * beat)) + fraction * fraction * (3 - 2 * fraction))
                        * (glass && row % 2 == 1 ? -1 : 1)
                    let x = (Double(cell % 4) + dx).truncatingRemainder(dividingBy: 4)
                    for shift in [-4, 0, 4] {
                        draw(
                            x + Double(shift), Double(row),
                            glass
                                ? [
                                    ZerosColor.ink, ZerosColor.secondary, ZerosColor.secondary,
                                    ZerosColor.quiet,
                                ][
                                    row]
                                : color)
                    }
                }
            }
        }
        .frame(width: glyph.size, height: glyph.size)
        .accessibilityHidden(true)
        .onScrollVisibilityChange(threshold: 0.01) { visible = $0 }
        .onChange(of: permitted, initial: true) { _, allowed in
            paint.update(running: glyph.working, permitted: allowed)
        }
        .onChange(of: glyph.working) { _, working in
            paint.update(running: working, permitted: permitted)
        }
        .onReceive(NotificationCenter.default.publisher(for: .NSProcessInfoPowerStateDidChange)) {
            _ in
            lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
        }
        .onDisappear {
            visible = false
            paint.update(running: false, permitted: false)
        }
    }
}
