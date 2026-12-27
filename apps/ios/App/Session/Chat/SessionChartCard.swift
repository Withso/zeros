import Charts
import SwiftUI

/// A chart in the chat. A tap anywhere on it shows its numbers.
struct SessionChartCard: View {
    let chart: SessionChart
    @State private var isOpen = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if !chart.title.isEmpty || chart.unit != nil { name }
            if chart.kind == .pie || chart.kind == .donut {
                SessionPieChart(chart: chart)
            } else {
                SessionLineChart(chart: chart)
            }
            if chart.names.count > 1 { SessionChartNames(chart: chart) }
        }
        .padding(.horizontal, 16).padding(.top, 14).padding(.bottom, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color("bg3"), in: .rect(cornerRadius: 14, style: .continuous))
        .contentShape(.rect(cornerRadius: 14, style: .continuous))
        .onTapGesture { isOpen = true }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: chart.spoken))
        .accessibilityHint("Shows the numbers")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { isOpen = true }
        .accessibilityIdentifier("session-chart")
        .fullScreenCover(isPresented: $isOpen) {
            SessionTablePage(rows: chart.table, title: chart.title.isEmpty ? nil : chart.title)
        }
    }

    private var name: some View {
        let unit = chart.unit.map { Text(verbatim: $0).fontWeight(.regular).foregroundStyle(ZerosColor.quiet) } ?? Text(verbatim: "")
        return Text("\(Text(verbatim: chart.title).foregroundStyle(ZerosColor.ink))\(Text(verbatim: chart.title.isEmpty ? "" : "  "))\(unit)")
            .boardFont(15, weight: .semibold)
    }
}

enum SessionChartColor {
    /// One line is the ink itself. Several take these in their order, so neighbours are easy to tell apart.
    static func of(_ index: Int, in chart: SessionChart) -> Color {
        chart.names.count == 1 ? ZerosColor.ink : all[index % all.count]
    }

    private static let all = [Color("accent"), Color("orange-text"), ZerosColor.ink, Color("violet-text"), Color("green-text"),
                              Color("yellow-text"), Color("red-text"), ZerosColor.quiet]
}

/// Lines, areas, bars or points over hairlines at round numbers.
private struct SessionLineChart: View {
    let chart: SessionChart
    @ScaledMetric(relativeTo: .caption) private var height = 150.0
    /// Where the lines stand. The numbers beside them take as much as they need, so it is measured.
    @State private var plot = CGSize(width: 300, height: 150)
    @State private var width: CGFloat = 0

    private var isBars: Bool { chart.kind == .bar || chart.kind == .stacked }
    /// So that a dot at the edge isn't cut.
    private var edge: CGFloat { isBars ? 0 : 5 }

    var body: some View {
        let scale = chart.scale
        VStack(alignment: .leading, spacing: 6) {
            Chart { marks }
                .chartXScale(domain: chart.width, range: .plotDimension(padding: edge))
                .chartYScale(domain: scale.range, range: .plotDimension(padding: edge))
                .chartXAxis(.hidden)
                .chartYAxis {
                    AxisMarks(position: .leading, values: scale.lines.map(\.number)) { value in
                        AxisGridLine(stroke: StrokeStyle(lineWidth: 0.5)).foregroundStyle(ZerosColor.ink.opacity(0.14))
                        AxisValueLabel(horizontalSpacing: 10) {
                            Text(verbatim: scale.lines.indices.contains(value.index) ? scale.lines[value.index].words : "")
                                .boardFont(12, relativeTo: .caption).monospacedDigit().foregroundStyle(ZerosColor.quiet)
                        }
                    }
                }
                .chartLegend(.hidden)
                .chartPlotStyle { $0.onGeometryChange(for: CGSize.self) { $0.size } action: { plot = $0 } }
                .frame(height: height)
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
            SessionChartPlaces(places: chart.under.map(\.place), edge: edge) {
                ForEach(Array(chart.under.enumerated()), id: \.offset) { _, one in small(one.words) }
            }
            .padding(.leading, max(0, width - plot.width))
            // What the points are counted by from left to right. The names under bars and lines speak for themselves.
            if chart.kind == .scatter { small(chart.axis).frame(maxWidth: .infinity, alignment: .trailing) }
        }
    }

    private func small(_ words: String) -> some View {
        Text(verbatim: words).boardFont(12, relativeTo: .caption).monospacedDigit().foregroundStyle(ZerosColor.quiet).lineLimit(1)
    }

    @ChartContentBuilder private var marks: some ChartContent {
        if isBars {
            bars(chart.bars(in: plot))
        } else {
            ForEach(chart.series.indices, id: \.self) { index in
                line(chart.points(chart.series[index]), SessionChartColor.of(index, in: chart))
            }
        }
    }

    @ChartContentBuilder private func line(_ points: [SessionChart.Point], _ color: Color) -> some ChartContent {
        if chart.kind == .scatter {
            PointPlot(points, x: .value("Place", \.place), y: .value("Number", \.number))
                .symbolSize(CGSize(width: 8, height: 8))
                .foregroundStyle(color.opacity(0.85))
        } else {
            if chart.kind == .area {
                AreaPlot(points, x: .value("Place", \.place), yStart: .value("From", \.ground), yEnd: .value("Number", \.number),
                         series: .value("Piece", \.piece))
                    .foregroundStyle(color.opacity(0.12))
            }
            LinePlot(points, x: .value("Place", \.place), y: .value("Number", \.number), series: .value("Piece", \.piece))
                .lineStyle(StrokeStyle(lineWidth: points.count > 400 ? 1 : 2, lineCap: .round, lineJoin: .round))
                .foregroundStyle(color)
            PointPlot(dots(points), x: .value("Place", \.place), y: .value("Number", \.number))
                .symbolSize(CGSize(width: 8, height: 8))
                .foregroundStyle(color)
        }
    }

    /// Where a line has no neighbour, and at the end of the only one.
    private func dots(_ points: [SessionChart.Point]) -> [SessionChart.Point] {
        let alone = SessionChart.alone(points)
        guard chart.series.count == 1, let last = points.last, last != alone.last else { return alone }
        return alone + [last]
    }

    @ChartContentBuilder private func bars(_ bars: [SessionChart.Bar]) -> some ChartContent {
        // So many that a round end can't be seen, and one mark for each would take long.
        if bars.count > 200 {
            ForEach(chart.series.indices, id: \.self) { index in
                RectanglePlot(bars.filter { $0.series == index }, xStart: .value("From", \.from), xEnd: .value("To", \.to),
                              yStart: .value("Low", \.low), yEnd: .value("High", \.high))
                    .foregroundStyle(SessionChartColor.of(index, in: chart))
            }
        } else {
            ForEach(bars) { bar in
                RectangleMark(xStart: .value("From", bar.from), xEnd: .value("To", bar.to),
                              yStart: .value("Low", bar.low), yEnd: .value("High", bar.high))
                    .foregroundStyle(SessionChartColor.of(bar.series, in: chart))
                    .clipShape(shape(bar))
            }
        }
    }

    private func shape(_ bar: SessionChart.Bar) -> UnevenRoundedRectangle {
        let radius = min(4, (bar.to - bar.from) * plot.width / CGFloat(max(1, chart.labels.count)) / 2)
        let top = bar.end == .top ? radius : 0, bottom = bar.end == .bottom ? radius : 0
        return UnevenRoundedRectangle(topLeadingRadius: top, bottomLeadingRadius: bottom, bottomTrailingRadius: bottom, topTrailingRadius: top)
    }
}

private extension SessionChart.Point {
    /// An area begins at zero.
    nonisolated var ground: Double { 0 }
}

private struct SessionPieChart: View {
    let chart: SessionChart
    @ScaledMetric(relativeTo: .caption) private var side = 176.0

    var body: some View {
        let numbers = chart.series.first?.numbers ?? []
        Chart(numbers.indices, id: \.self) { index in
            SectorMark(angle: .value("Number", numbers[index] ?? 0), innerRadius: .ratio(chart.kind == .donut ? 0.64 : 0), angularInset: 1)
                .cornerRadius(chart.kind == .donut ? 3 : 2)
                .foregroundStyle(SessionChartColor.of(index, in: chart))
        }
        .chartLegend(.hidden)
        .frame(width: side, height: side)
        .overlay { if chart.kind == .donut { whole } }
        .frame(maxWidth: .infinity)
    }

    private var whole: some View {
        VStack(spacing: 2) {
            Text(verbatim: SessionNumber.words(chart.total, unit: chart.unit))
                .boardFont(20, weight: .semibold, relativeTo: .title3).foregroundStyle(ZerosColor.ink)
            if let name = chart.series.first?.name {
                Text(verbatim: name).boardFont(12, relativeTo: .caption).foregroundStyle(ZerosColor.quiet)
            }
        }
        .lineLimit(1).minimumScaleFactor(0.6)
        .frame(maxWidth: side * 0.56)
    }
}

/// Which colour is which.
private struct SessionChartNames: View {
    let chart: SessionChart
    @ScaledMetric(relativeTo: .caption) private var dot = 8.0

    var body: some View {
        SessionFlow(across: 14, down: 4) {
            ForEach(Array(chart.names.enumerated()), id: \.offset) { index, name in
                HStack(spacing: 6) {
                    Circle().fill(SessionChartColor.of(index, in: chart)).frame(width: dot, height: dot)
                    Text(verbatim: name).boardFont(12, relativeTo: .caption).foregroundStyle(ZerosColor.secondary).lineLimit(1)
                }
            }
        }
    }
}
