import SwiftUI

/// The Mac's loader for waiting (`run-stream.tsx`): ten tiles in a square of four by four, whose rows glide one tile to
/// the right in turn, from top to bottom, and come back in on the left. Not the mark of a working agent (`PuzzleGlyph`).
nonisolated enum RunStreamMotion {
    static let rows: [[Double]] = [[0, 1, 3], [1, 2], [0, 2, 3], [0, 1]]
    /// The next row starts every beat; a glide takes a little longer. In milliseconds.
    static let beat = 95.0, glide = 140.0
    private static let curve = UnitCurve.bezier(startControlPoint: UnitPoint(x: 0.55, y: 0),
                                                endControlPoint: UnitPoint(x: 0.25, y: 1))

    /// How many tiles a row has moved, by `time` milliseconds.
    static func shift(row: Int, at time: Double) -> Double {
        let own = max(0, time - Double(row) * beat), turn = beat * Double(rows.count)
        return (own / turn).rounded(.down) + curve.value(at: min(1, own.truncatingRemainder(dividingBy: turn) / glide))
    }
}

struct RunStream: View {
    /// Where its movement stands, in milliseconds, and since when it runs on from there by itself.
    let phase: Double
    let since: Date?
    var side: CGFloat = 20
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.scenePhase) private var scene

    var body: some View {
        let still = reduced || ProcessInfo.processInfo.isLowPowerModeEnabled
        TimelineView(.animation(minimumInterval: nil, paused: still || since == nil || scene != .active)) { context in
            let time = still ? 0 : phase + (since.map { max(0, context.date.timeIntervalSince($0)) } ?? 0) * 1000
            Canvas { canvas, size in
                let tile = size.width / 4
                canvas.clip(to: Path(CGRect(origin: .zero, size: size)))
                // One path: filled one by one, two tiles that touch would show a hairline between them.
                var tiles = Path()
                for (row, columns) in RunStreamMotion.rows.enumerated() {
                    let shift = RunStreamMotion.shift(row: row, at: time)
                    for column in columns {
                        let x = (column + shift).truncatingRemainder(dividingBy: 4)
                        for x in [x - 4, x] {
                            tiles.addRect(CGRect(x: x * tile, y: Double(row) * tile, width: tile, height: tile))
                        }
                    }
                }
                canvas.fill(tiles, with: .color(ZerosColor.secondary))
            }
        }
        .frame(width: side, height: side)
        .accessibilityHidden(true)
    }
}
