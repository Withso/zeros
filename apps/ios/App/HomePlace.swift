import SwiftUI

/// The two places of the root screen, as its bottom bar names them.
enum HomePlace: Hashable {
    case home, search

    var title: LocalizedStringKey { self == .home ? "Home" : "Search" }
    var image: String { self == .home ? "menu-home" : "menu-search" }
}
