import SwiftUI
import UIKit

/// How the Zeros mark starts the app: its rows weave once, in turn to the right and to the left, four tiles each and one
/// tile at a time, until the mark stands as it did. In seconds.
nonisolated enum MarkMotion {
    /// The mark's tiles, row by row in a square of four by four.
    static let rows: [[Int]] = [[0, 2, 3], [2], [1], [0, 1, 3]]
    static let side: CGFloat = 96
    /// Each row starts a beat after the one above it. A step is a glide and a rest.
    static let beat = 0.052, step = 0.132, glide = 0.104
    static let row = step * Double(rows.count - 1) + glide
    static let length = beat * Double(rows.count - 1) + row

    /// Where a row stands, in tiles from its place, at each of `times`, which are shares of `row`.
    static func places(row: Int) -> [Int] {
        let way = row.isMultiple(of: 2) ? 1 : -1
        return (0..<rows.count).flatMap { [$0 * way, ($0 + 1) * way] }
    }

    static let times: [Double] = (0..<rows.count).flatMap { turn -> [Double] in
        let from = Double(turn) * step
        return [from / row, (from + glide) / row]
    }
}

/// The Zeros mark in white, 96 points as on the launch screen. Each change of `weaves` moves it once.
struct ZerosMark: View {
    var weaves = 0

    var body: some View {
        MarkLayers(weaves: weaves)
            .frame(width: MarkMotion.side, height: MarkMotion.side)
            .accessibilityElement()
            .accessibilityLabel("Zeros")
            .accessibilityAddTraits(.isImage)
    }
}

/// Core Animation moves the rows, so they stay smooth while the app builds Home behind them.
private struct MarkLayers: UIViewRepresentable {
    let weaves: Int

    func makeUIView(context: Context) -> MarkView { MarkView(weaves: weaves) }

    func updateUIView(_ view: MarkView, context: Context) {
        guard view.weaves != weaves else { return }
        view.weaves = weaves
        view.weave()
    }
}

private final class MarkView: UIView {
    var weaves: Int
    private let tile = MarkMotion.side / 4
    private var rows: [CAShapeLayer] = []

    init(weaves: Int) {
        self.weaves = weaves
        super.init(frame: CGRect(x: 0, y: 0, width: MarkMotion.side, height: MarkMotion.side))
        isUserInteractionEnabled = false
        let paint = CAGradientLayer(), mask = CALayer()
        paint.frame = bounds
        paint.colors = [UIColor.white.cgColor, UIColor(white: 232 / 255, alpha: 1).cgColor]
        paint.startPoint = .zero
        paint.endPoint = CGPoint(x: 1, y: 1)
        for (row, columns) in MarkMotion.rows.enumerated() {
            let line = CAShapeLayer(), path = CGMutablePath()
            // What leaves on one side comes back in on the other.
            for column in columns.flatMap({ [$0 - 4, $0, $0 + 4] }) {
                path.addRect(CGRect(x: CGFloat(column) * tile, y: CGFloat(row) * tile, width: tile, height: tile))
            }
            line.path = path
            mask.addSublayer(line)
            rows.append(line)
        }
        paint.mask = mask
        layer.addSublayer(paint)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    func weave() {
        let start = CACurrentMediaTime()
        for (row, line) in rows.enumerated() {
            let motion = CAKeyframeAnimation(keyPath: "transform.translation.x")
            motion.values = MarkMotion.places(row: row).map { Double($0) * tile }
            motion.keyTimes = MarkMotion.times.map { NSNumber(value: $0) }
            motion.timingFunctions = Array(repeating: CAMediaTimingFunction(controlPoints: 0.55, 0, 0.25, 1),
                                           count: MarkMotion.times.count - 1)
            motion.duration = MarkMotion.row
            motion.beginTime = start + Double(row) * MarkMotion.beat
            line.add(motion, forKey: "weave")
        }
    }
}

/// The app's first second. The launch screen's mark weaves once, then goes softly from what the app opens on; where that
/// shows the same mark it stays, and only the rest comes in. While the app has nothing to show yet it weaves again now
/// and then. A tap ends it, and with Reduce Motion the mark holds still.
struct StartScreen: View {
    /// Tests of anything else begin on the app itself.
    static var plays: Bool {
        #if DEBUG
        ProcessInfo.processInfo.arguments.contains("-start-animation")
        #else
        true
        #endif
    }
    let ready: () -> Bool
    let done: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var weaves = 0
    @State private var skipped = false

    var body: some View {
        ZStack {
            ZerosColor.canvas
            ZerosMark(weaves: weaves)
        }
        .ignoresSafeArea()
        .contentShape(.rect)
        .onTapGesture { skipped = true }
        .task {
            // iOS fades the launch screen's still mark out over this one: the rows wait until it is gone.
            await pass(0.3) { skipped && ready() }
            while !Task.isCancelled {
                if !reduceMotion, !skipped {
                    weaves += 1
                    await pass(MarkMotion.length + 0.1) { skipped && ready() }
                }
                if ready() { break }
                await pass(0.45, until: ready)
            }
            done()
        }
    }

    private func pass(_ seconds: Double, until early: () -> Bool) async {
        let end = ContinuousClock.now + .seconds(seconds)
        while ContinuousClock.now < end, !early(), !Task.isCancelled { try? await Task.sleep(for: .milliseconds(16)) }
    }
}
