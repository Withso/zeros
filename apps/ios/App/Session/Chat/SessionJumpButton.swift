import SwiftUI

struct SessionJumpButton: View {
    let isNews: Bool
    let jump: () -> Void
    @Environment(\.accessibilityReduceTransparency) private var opaque

    var body: some View {
        Button(action: jump) {
            Image("lucide-arrow-down").font(.title3).foregroundStyle(ZerosColor.ink)
                .frame(width: 40, height: 40)
                .background {
                    if opaque { Circle().fill(ZerosColor.surface) }
                    else { Color.clear.glassEffect(.board.interactive(), in: .circle) }
                }
                .overlay(alignment: .topTrailing) {
                    if isNews {
                        Circle().fill(ZerosColor.ink).frame(width: 6, height: 6)
                            .padding(2).background(ZerosColor.canvas, in: .circle)
                            .padding(2).accessibilityHidden(true)
                    }
                }
                .frame(width: 44, height: 44).contentShape(.rect)
        }
        .buttonStyle(.plain)
        .dynamicTypeSize(...DynamicTypeSize.large)
        .accessibilityLabel("Latest message")
        .accessibilityValue(isNews ? Text("New messages") : Text(verbatim: ""))
        .accessibilityIdentifier("jump-latest")
    }
}
