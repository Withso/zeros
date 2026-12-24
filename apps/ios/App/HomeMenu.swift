import SwiftUI

/// The two places of the root screen, as its bottom menu names them.
enum HomePlace: CaseIterable {
    case home, search

    var title: LocalizedStringKey { self == .home ? "Home" : "Search" }
    var image: String { self == .home ? "menu-home" : "menu-search" }
    var id: String { image }
}

/// The bottom menu, as on the board: Home and Search as icons without words, the one you are in filled on a grey pill.
/// VoiceOver says the words, and at the accessibility text sizes holding an icon shows it large with its word.
struct HomeMenu: View {
    let place: HomePlace
    /// Also for the place you are in: Home then goes to its top, and Search opens the keyboard.
    let pick: (HomePlace) -> Void

    var body: some View {
        HStack(spacing: 20) {
            ForEach(HomePlace.allCases, id: \.self) { item in
                let chosen = item == place
                Button { pick(item) } label: {
                    Image(chosen ? item.image + "-filled" : item.image).resizable().frame(width: 22, height: 22)
                        .foregroundStyle(chosen ? ZerosColor.ink : ZerosColor.secondary)
                        .frame(width: 52, height: 36)
                        .background(chosen ? ZerosColor.ink.opacity(0.107) : .clear, in: .capsule)
                        .frame(width: 66, height: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(item.title)
                .accessibilityAddTraits(chosen ? .isSelected : [])
                .accessibilityIdentifier(item.id)
                .accessibilityShowsLargeContentViewer { Label(item.title, image: item.image) }
            }
        }
        .frame(maxWidth: .infinity)
        // 24pt from the screen's edge on the board, a point below the other bottom bars.
        .padding(.bottom, -1)
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isTabBar)
    }
}

extension View {
    /// One of the root screen's places. The one you left keeps its scroll position and what you typed, out of reach.
    func homePlace(shown: Bool) -> some View { modifier(ShownPlace(shown: shown)) }
}

/// Whether the place a view belongs to is the one on screen.
nonisolated private struct PlaceShown: EnvironmentKey {
    static let defaultValue = true
}

extension EnvironmentValues {
    nonisolated var placeShown: Bool {
        get { self[PlaceShown.self] }
        set { self[PlaceShown.self] = newValue }
    }
}

private struct ShownPlace: ViewModifier {
    let shown: Bool
    @Environment(\.scenePhase) private var phase

    func body(content: Content) -> some View {
        content
            .opacity(shown ? 1 : 0)
            .allowsHitTesting(shown)
            .accessibilityHidden(!shown)
            // The moving marks stop for an app that isn't in front: for the place behind too, or they'd run unseen.
            .environment(\.scenePhase, shown ? phase : .inactive)
            .environment(\.placeShown, shown)
    }
}
