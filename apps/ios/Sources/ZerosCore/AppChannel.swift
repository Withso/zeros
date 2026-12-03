public enum AppChannel: String, Sendable {
    case production = "build.zeros.ios"
    case alpha = "build.zeros.ios.alpha"

    public var displayName: String {
        switch self {
        case .production: return "Zeros"
        case .alpha: return "Zeros Alpha"
        }
    }
}
