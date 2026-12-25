import SwiftUI

/// The two places of the root screen, as its bottom bar names them.
enum HomePlace: CaseIterable {
    case home, search

    var title: LocalizedStringKey { self == .home ? "Home" : "Search" }
    var image: String { self == .home ? "menu-home" : "menu-search" }
}

/// The root screen's bottom bar, as on the board: Home and Search as icons without words, each on its own, and Apple's
/// glass only behind the one you are in. Apple's own tab bar always puts its places on one shared glass, so it is hidden
/// and this stands in for it. VoiceOver says the words, and at the accessibility text sizes holding an icon shows it large
/// with its word.
struct PlaceBar: View {
    let place: HomePlace
    /// The place this bar belongs to.
    let here: HomePlace
    /// How much of what stands over the bar the canvas covers too, so that no row shows through its glass.
    var covers: CGFloat = 0
    /// Also for the place you are in.
    let pick: (HomePlace) -> Void
    /// Where the glass stands. Each place has its own bar, on which it slides over from the place you left.
    @State private var chosen = HomePlace.home
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 20) {
            ForEach(HomePlace.allCases, id: \.self) { item in
                let chosen = item == chosen
                Button { pick(item) } label: {
                    Image(chosen ? item.image + "-filled" : item.image).resizable().frame(width: 22, height: 22)
                        .foregroundStyle(chosen ? ZerosColor.ink : ZerosColor.secondary)
                        .frame(width: 66, height: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(item.title)
                .accessibilityAddTraits(chosen ? .isSelected : [])
                .accessibilityIdentifier(item.image)
                .accessibilityShowsLargeContentViewer { Label(item.title, image: item.image) }
            }
        }
        .background {
            Color.clear.frame(width: 52, height: 36)
                .glassEffect(.regular.tint(ZerosColor.ink.opacity(0.12)), in: .capsule)
                .padding(.horizontal, 7)
                .frame(maxWidth: .infinity, alignment: chosen == .home ? .leading : .trailing)
        }
        .frame(maxWidth: .infinity)
        .background {
            // The icon without glass stands on the canvas, not on the rows that run under the bar.
            VStack(spacing: 0) {
                LinearGradient(colors: [ZerosColor.canvas.opacity(0), ZerosColor.canvas], startPoint: .top, endPoint: .bottom)
                    .frame(height: Self.fade)
                ZerosColor.canvas.frame(height: covers)
                ZerosColor.canvas
            }
            // Past the screen's edges: with the iPhone on its side the safe area leaves the sides open.
            .padding(EdgeInsets(top: -Self.fade - covers, leading: -80, bottom: -80, trailing: -80))
            .allowsHitTesting(false)
        }
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isTabBar)
        .onChange(of: place, initial: true) {
            // Only the bar you see slides. Moved while its place goes away, the glass doesn't slide the next time.
            withAnimation(reduceMotion || place != here ? nil : .snappy(duration: 0.25)) { chosen = place }
        }
    }

    /// Over how much of the way down the rows fade.
    private static let fade: CGFloat = 46
}
