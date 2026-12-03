import SwiftUI

enum ZerosTab: CaseIterable { case workspaces, search }
enum NewAgentContext {
    case home, workspace
    var actionLabel: String { self == .home ? "New workspace" : "New session" }
}

private struct BarGlass<S: InsettableShape>: ViewModifier {
    let shape: S
    @Environment(\.accessibilityReduceTransparency) private var opaque
    @Environment(\.colorSchemeContrast) private var contrast
    func body(content: Content) -> some View {
        if opaque {
            content.background(ZerosColor.surface, in: shape).overlay {
                shape.strokeBorder(
                    contrast == .increased ? ZerosColor.quiet : Color("border2"), lineWidth: 1)
            }
        } else {
            content.glassEffect(.regular.interactive(), in: shape)
        }
    }
}

struct BarSymbol: View {
    let glyph: DomainGlyph
    @ScaledMetric(relativeTo: .body) private var size = 24.0
    var body: some View {
        glyph.image.resizable().scaledToFit().frame(width: min(30, size), height: min(30, size))
    }
}

struct ZerosBottomBar: View {
    @Binding var tab: ZerosTab
    let context: NewAgentContext
    var compact = false
    let compose: (NewAgentContext) -> Void
    @Namespace private var glass
    @Environment(\.dynamicTypeSize) private var type
    private let metrics = ZerosMetrics()
    private var actionContext: NewAgentContext { tab == .search ? .home : context }
    private var composeSize: CGFloat { compact ? 44 : max(44, min(64, metrics.barHeight)) }

    var body: some View {
        GlassEffectContainer(spacing: metrics.itemGap) {
            HStack(spacing: metrics.glyphGap) {
                HStack(spacing: 0) {
                    ForEach(ZerosTab.allCases, id: \.self) { item in
                        let selected = item == tab
                        let label = item == .search ? "Search" : "Workspaces"
                        Button {
                            tab = item
                        } label: {
                            HStack(spacing: metrics.itemGap) {
                                if item == .search {
                                    Image(systemName: "magnifyingglass").font(.title2)
                                } else {
                                    BarSymbol(glyph: .workspaces)
                                }
                                if selected && !compact && !type.isAccessibilitySize {
                                    Text(label).font(ZerosType.meta).lineLimit(1)
                                }
                            }
                            .padding(.horizontal, metrics.itemGap)
                            .frame(minWidth: 44, minHeight: 44)
                            .background(selected ? Color("bg4") : .clear, in: Capsule())
                            .contentShape(Capsule())
                        }
                        .accessibilityLabel(label)
                        .accessibilityAddTraits(selected ? .isSelected : [])
                    }
                }
                .padding(4)
                .modifier(BarGlass(shape: Capsule()))
                .glassEffectID("tabs", in: glass)
                Spacer(minLength: 0)
                Button {
                    compose(actionContext)
                } label: {
                    BarSymbol(glyph: .newAgent)
                        .frame(width: composeSize, height: composeSize)
                        .contentShape(Circle())
                }
                .accessibilityLabel(actionContext.actionLabel)
                .modifier(BarGlass(shape: Circle()))
                .glassEffectID("compose", in: glass)
            }
        }
        .buttonStyle(.plain)
        .foregroundStyle(ZerosColor.ink)
    }
}
