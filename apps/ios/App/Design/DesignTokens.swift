import SwiftUI

enum ZerosType {
    static let screenTitle = Font.largeTitle.bold()
    static let rowTitle = Font.body
    static let body = Font.body
    static let meta = Font.subheadline
    static let caption = Font.caption
    static let code = Font.custom("GeistMono-Regular", size: 13, relativeTo: .footnote)
    static let branch = Font.custom("GeistMono-Light", size: 12, relativeTo: .caption)
    static let inlineCode = Font.custom("GeistMono-Regular", size: 15, relativeTo: .body)
    static let codeLabel = Font.custom("GeistMono-Regular", size: 12, relativeTo: .caption)
    /// A tool row's command, pattern or path, and its result.
    static let toolTarget = Font.custom("GeistMono-Regular", size: 13, relativeTo: .footnote)
}

struct ZerosMetrics: DynamicProperty {
    @ScaledMetric(relativeTo: .body) var detailGap = 4.0
    @ScaledMetric(relativeTo: .body) var itemGap = 8.0
    @ScaledMetric(relativeTo: .body) var glyphGap = 12.0
    @ScaledMetric(relativeTo: .body) var rowPadding = 14.0
    @ScaledMetric(relativeTo: .body) var margin = 16.0
    @ScaledMetric(relativeTo: .body) var glyph = 20.0
    @ScaledMetric(relativeTo: .body) var sectionGap = 28.0
    @ScaledMetric(relativeTo: .body) var barHeight = 58.0
}

enum ZerosColor {
    static let canvas = Color("bg1")
    static let surface = Color("bg2")
    static let ink = Color("fg1")
    static let secondary = Color("fg2")
    static let quiet = Color("fg3")
    // The light theme's diff-addition is a graphic accent, not small text.
    static let additionText = Color("green-text")
    static let deletionText = Color("red-text")
}
