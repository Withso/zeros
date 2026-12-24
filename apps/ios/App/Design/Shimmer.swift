import SwiftUI

/// Words with a light passing over them while something runs. It moves only on screen, in the foreground, and without
/// Reduce Motion or Low Power; otherwise the words keep one colour.
struct Shimmer: ViewModifier {
    let base: Color
    let still: Color
    let seconds: Double
    /// Where the light's middle starts and ends, and how far the gradient reaches to each side, in widths of the words.
    let path: ClosedRange<Double>
    let reach: Double

    /// The Chat board's running step.
    static let step = Shimmer(base: ZerosColor.secondary, still: ZerosColor.ink, seconds: 2.2, path: -0.3...1.3, reach: 1)
    /// The Mac sidebar's "Working" (`zeros-shimmer`).
    static let row = Shimmer(base: ZerosColor.quiet, still: ZerosColor.quiet, seconds: 2, path: -0.55...1.55, reach: 1.25)

    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.scenePhase) private var phase
    @State private var visible = false
    @State private var lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled

    private var moving: Bool {
        MotionGate.allows(visible: visible, surface: true, foreground: phase == .active, reduced: reduced, lowPower: lowPower)
    }

    func body(content: Content) -> some View {
        Group {
            if moving {
                TimelineView(.animation(minimumInterval: 1 / 30)) { context in
                    let progress = context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: seconds) / seconds
                    let center = path.lowerBound + (path.upperBound - path.lowerBound) * progress
                    content.foregroundStyle(LinearGradient(
                        stops: [.init(color: base, location: 0.4), .init(color: ZerosColor.ink, location: 0.5),
                                .init(color: base, location: 0.6)],
                        startPoint: UnitPoint(x: center - reach, y: 0.5), endPoint: UnitPoint(x: center + reach, y: 0.5)))
                }
            } else {
                content.foregroundStyle(still)
            }
        }
        .onScrollVisibilityChange(threshold: 0.01) { visible = $0 }
        .onReceive(NotificationCenter.default.publisher(for: .NSProcessInfoPowerStateDidChange)) { _ in
            lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
        }
    }
}
