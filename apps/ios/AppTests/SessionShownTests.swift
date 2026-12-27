import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// The blocks an agent shows in short words: `### Title`, `- **Name** value`, `a | b`, `line Seconds`.
private func sketch(_ blocks: [SessionBlock]) -> [String] {
    blocks.flatMap { block -> [String] in
        switch block {
        case .text(let text): return [said(text)]
        case .heading(let level, let text): return [String(repeating: "#", count: level) + " " + said(text)]
        case .code(let code, let language): return ["\(language ?? "code"): " + code.replacingOccurrences(of: "\n", with: "⏎")]
        case .quote(let inner): return sketch(inner).map { "> " + $0 }
        case .table(let rows): return rows.map { $0.map { String($0.characters) }.joined(separator: " | ") }
        case .list(let items): return items.flatMap { item in sketch(item.blocks).map { "\(item.marker == "•" ? "-" : item.marker) \($0)" } }
        case .chart(let chart): return ["\(chart.kind) \(chart.title)"]
        case .page(let page): return ["page \(page.title)"]
        case .picture, .divider: return ["other"]
        }
    }
}

private func said(_ text: AttributedString) -> String {
    text.runs.map { run in
        let words = String(text[run.range].characters).replacingOccurrences(of: "\n", with: " / "), intent = run.inlinePresentationIntent ?? []
        return intent.contains(.stronglyEmphasized) ? "**\(words)**" : intent.contains(.emphasized) ? "*\(words)*" : words
    }.joined()
}

private let charts = "zeros-visualization-v1\n", pages = "zeros-html-artifact-v1\n"
private let line = """
    {"version":1,"title":"Start time","columns":["Build","Seconds"],"rows":[[998,1.9],[1007,0.8]],\
    "blocks":[{"kind":"chart","chart":"line","x":"Build","y":["Seconds"],"title":"Seconds by Build"}]}
    """
/// Builds, and how long the app took to start.
private let builds = """
    "columns":["Build","Seconds","Team"],"rows":[[998,1.9,"Web"],[999,null,"API"],[1000,1.5,"Web"],[1000,0.25,"API"]]
    """

private func words(_ text: String) -> CloudJSONValue { [["type": "content", "content": ["type": "text", "text": .string(text)]]] }

private func tool(_ name: String, _ text: String, status: String = "completed", id: String = "shown", _ more: SessionRowsScript.Fields = [:]) -> SessionRowsScript.Stored {
    .tool("mcp__zeros_workspace__" + name, "mcp", ["title": "T"], status: status, id: id, ["content": words(text)].merging(more) { $1 })
}

private func blocks(_ stored: SessionRowsScript.Stored) -> [SessionBlock]? { SessionRowsScript.rows([stored]).first.flatMap(SessionShown.blocks) }

private func shown(_ document: String, sign: String = charts, tool name: String = "visualize_present") -> [SessionBlock]? {
    blocks(tool(name, sign + document))
}

/// The only part of a document, without the title above it.
private func part(_ part: String, _ data: String = builds) -> [SessionBlock] {
    Array((shown(#"{"title":"T",\#(data),"blocks":[\#(part)]}"#) ?? []).dropFirst())
}

private func chart(_ fields: String, _ data: String = builds) throws -> SessionChart {
    guard case .chart(let chart)? = part(#"{"kind":"chart","title":"Start",\#(fields)}"#, data).first else { throw CancellationError() }
    return chart
}

private func numbers(_ chart: SessionChart) -> [String: [Double?]] {
    Dictionary(uniqueKeysWithValues: chart.series.map { ($0.name, $0.numbers) })
}

/// Which calls show something, and what stays a step.
struct SessionShownCallTests {
    @Test func theToolOfEveryAgentIsKnown() {
        let output: SessionRowsScript.Fields = ["content": words(charts + line)], raw = CloudJSONValue.string(charts + line)
        let calls: [SessionRowsScript.Stored] = [
            tool("visualize_present", charts + line),
            .tool("zeros_workspace:visualize_present", "mcp", ["server": "zeros_workspace", "tool": "visualize_present"], id: "a", output),
            .tool("MCP visualize_present", "mcp", ["providerIdentifier": "zeros_workspace", "toolName": "visualize_present"], id: "b", output),
            // Some programs only keep the raw answer.
            .tool("mcp__zeros_workspace__visualize_present", "mcp", output: raw, id: "c"),
            .tool("mcp__design-draft__visualize_present", "mcp", output: ["content": [["type": "text", "text": raw]]], id: "d"),
        ]
        for call in calls { #expect(sketch(blocks(call) ?? []) == ["line Start time"], "\(call.fields["title"] ?? "")") }
    }

    @Test func otherCallsAndBrokenOnesArent() {
        #expect(blocks(.tool("mcp__foreign__visualize_present", "mcp", ["content": words(charts + line)])) == nil)
        #expect(blocks(tool("visualize_compile", charts + line)) == nil)
        #expect(blocks(tool("visualize_present", charts + line, ["toolKind": "other"])) == nil)
        #expect(blocks(tool("visualize_present", charts + line, ["resultRetracted": true])) == nil)
        for status in ["failed", "in_progress", "pending"] { #expect(blocks(tool("visualize_present", charts + line, status: status)) == nil) }
        #expect(shown(line, sign: "") == nil && shown(line, sign: "zeros-visualization-v2\n") == nil)
        #expect(shown(line, sign: pages) == nil, "A page's words from the tool for charts")
        for document in ["", "{", "[]", "7", "{}", #"{"title":"T"}"#, #"{"title":"T","blocks":7}"#, #"{"title":"T","blocks":[]}"#,
                         #"{"title":"T","blocks":[{"kind":"hologram"},"text",null,[1]]}"#] {
            #expect(shown(document) == nil, "\(document)")
        }
    }

    @Test func tooMuchOrTooDeepIsntRead() {
        func text(_ count: Int) -> String { #"{"title":"T","blocks":[{"kind":"text","text":"\#(String(repeating: "a", count: count))"}]}"# }
        #expect(shown(text(47_900)) != nil && shown(text(48_000)) == nil)
        #expect(shown(String(repeating: "[", count: 40_000)) == nil)
        func deep(_ count: Int) -> String {
            #"{"title":"T","x":\#(String(repeating: "[", count: count))\#(String(repeating: "]", count: count)),"blocks":[{"kind":"text","text":"a [[\\\"["}]}"#
        }
        #expect(shown(deep(30)) != nil, "What stands in words doesn't count")
        #expect(shown(deep(40)) == nil)
    }

    @Test func aStepNeverShowsWhatTheToolsWereGivenOrGaveBack() throws {
        for (name, done, now) in [("visualize_create", "Prepared a chart", "Preparing a chart"), ("visualize_compile", "Checked a chart", "Checking a chart"),
                                  ("visualize_present", "Showed a chart", "Showing a chart"), ("artifact_present", "Showed a page", "Showing a page")] {
            for status in ["completed", "in_progress"] {
                let step = try #require(SessionRowsScript.step(tool(name, charts + "{", status: status)))
                #expect(step.title == done && step.doing == now)
                #expect(SessionStepBoxes.make(step).isEmpty)
            }
        }
        let failed = try #require(SessionRowsScript.step(tool("visualize_present", "Unknown column Weeks", status: "failed")))
        #expect(failed.title == "Showed a chart" && SessionStepBoxes.make(failed).map(\.content) == [.error("Unknown column Weeks", leftOut: 0)])
    }
}

/// Where a chart stands in a turn: with the agent's words, never inside a group.
struct SessionShownPlaceTests {
    private func lines(_ stored: [SessionRowsScript.Stored], working: Bool = false, notes: Bool = true) -> [String] {
        SessionRowsScript.lines(SessionRowsScript.page(stored, working: working, notes: notes))
    }

    private func words(_ stored: [SessionRowsScript.Stored], notes: Bool = true) -> [[String]] {
        SessionRowsScript.page(stored, notes: notes).items.compactMap { if case .words(let words) = $0 { sketch(words.blocks) } else { nil } }
    }

    @Test func aChartAfterTheLastWordsBelongsToTheAnswer() {
        let chat: [SessionRowsScript.Stored] = [.you("show me"), .run("ls"), .agent("It fell."), tool("visualize_present", charts + line)]
        for notes in [true, false] {
            #expect(words(chat, notes: notes) == [["It fell.", "line Start time"]])
            #expect(lines(chat, notes: notes).map { $0.components(separatedBy: "\n")[0] } == ["you: show me", "work: Ran 1 command", "answer: It fell."])
        }
    }

    @Test func chartsBetweenTheWordsOfAnAnswerLeaveAllOfThemTheAnswer() {
        let chat: [SessionRowsScript.Stored] = [
            .you("show me"), .agent("First."), tool("visualize_present", charts + line, id: "one"), .agent("Then."),
            tool("visualize_present", charts + line, id: "two"), .agent("Last."),
        ]
        for notes in [true, false] {
            #expect(words(chat, notes: notes) == [["First.", "line Start time"], ["Then.", "line Start time"], ["Last."]])
            #expect(lines(chat, notes: notes).map { String($0.prefix(6)) } == ["you: s", "words:", "words:", "answer"])
        }
    }

    @Test func aChartBeforeTheWordsEndsTheGroupBeforeIt() {
        let chat: [SessionRowsScript.Stored] = [.you("show me"), .run("ls"), tool("visualize_present", charts + line), .run("pwd"), .agent("Done.")]
        #expect(lines(chat).map { String($0.prefix(5)) } == ["you: ", "work:", "words", "work:", "answe"])
    }

    @Test func aChartIsAStepUntilItIsThere() throws {
        let chat: [SessionRowsScript.Stored] = [.you("show me"), .run("ls"), tool("visualize_present", "", status: "in_progress")]
        let page = SessionRowsScript.page(chat, working: true)
        #expect(SessionRowsScript.steps(page).contains { $0.doing == "Showing a chart" })
        #expect(!SessionRowsScript.lines(page).contains { $0.hasPrefix("words") })
    }

    @Test func oneThatFailedOrCantBeReadIsAStep() {
        for (status, output) in [("failed", "Unknown column"), ("completed", charts + "{")] {
            let chat: [SessionRowsScript.Stored] = [.you("show me"), .agent("Look."), tool("visualize_present", output, status: status), .agent("Done.")]
            #expect(words(chat) == [["Look."], ["Done."]])
            #expect(SessionRowsScript.steps(SessionRowsScript.page(chat)).count == 1)
        }
    }
}

/// What a document shows.
struct SessionShownDocumentTests {
    @Test func linesHaveTheNamesOfTheirColumnsAndTheSamePlaceIsAddedUp() throws {
        let chart = try chart(#""chart":"line","x":"Build","y":["Seconds"],"unit":"s""#)
        #expect(chart.title == "Start" && chart.unit == "s" && chart.axis == "Build")
        #expect(chart.labels == ["998", "999", "1000"] && chart.series == [.init(name: "Seconds", numbers: [1.9, nil, 1.75])])
        for (name, kind) in [("line", SessionChart.Kind.line), ("area", .area), ("bar", .bar), ("stacked", .stacked)] {
            #expect(try drawn(name).kind == kind)
        }
    }

    private func drawn(_ kind: String) throws -> SessionChart { try chart(#""chart":"\#(kind)","x":"Build","y":["Seconds"]"#) }

    @Test func eachGroupIsASeries() throws {
        let fields = #""chart":"bar","x":"Build","group":"Team""#
        #expect(try numbers(chart(fields + #","y":["Seconds"]"#)) == ["Web": [1.9, nil, 1.5], "API": [nil, nil, 0.25]])
        #expect(try chart(fields + #","y":["Seconds","Build"]"#).series.map(\.name) == ["Web · Seconds", "Web · Build", "API · Seconds", "API · Build"])
    }

    @Test func moreSeriesThanColoursAreATable() {
        let data = #""columns":["x","g","n"],"rows":[\#((1...9).map { #"["a","g\#($0)",\#($0)]"# }.joined(separator: ","))]"#
        let lines = sketch(part(#"{"kind":"chart","title":"Many","chart":"line","x":"x","y":["n"],"group":"g"}"#, data))
        #expect(lines.prefix(3) == ["#### Many", "x | g | n", "a | g1 | 1"] && lines.count == 11)
    }

    @Test func aCloudHasTwoNumbersForEachPoint() throws {
        let data = #""columns":["Files","Minutes","Team"],"rows":[[3,1.5,"Web"],[8,4,"API"],["many",9,"Web"],[5,null,"API"]]"#
        let cloud = try chart(#""chart":"scatter","x":"Files","y":["Minutes"],"group":"Team""#, data)
        #expect(cloud.kind == .scatter && cloud.places == [3, 8, nil, 5] && cloud.axis == "Files")
        #expect(cloud.points(cloud.series[0]) == [.init(place: 3, number: 1.5, piece: 0)])
        // Without a number for its place there is no point.
        #expect(sketch(part(#"{"kind":"chart","title":"C","chart":"scatter","x":"Team","y":["Minutes"]}"#, data)).first == "#### C")
    }

    @Test func sharesOfOneWholeAreAPie() throws {
        let data = #""columns":["Team","Hours"],"rows":[["Web",30],["API",15],["Web",15],["Docs",null]]"#
        let pie = try chart(#""chart":"pie","x":"Team","y":["Hours"],"unit":"h""#, data)
        #expect(pie.names == ["Web  75%", "API  25%", "Docs  0%"] && pie.total == 60)
        #expect(try chart(#""chart":"donut","x":"Team","y":["Hours"]"#, data).kind == .donut)
        #expect(pie.spoken == "Start. Chart, Web 75%, API 25%, Docs 0%")
        // Less than nothing is no share, and nine pieces can't be told apart.
        for rows in [#"["a",3],["b",-1]"#, #"["a",0]"#, (1...9).map { #"["g\#($0)",1]"# }.joined(separator: ",")] {
            let shown = part(#"{"kind":"chart","title":"P","chart":"pie","x":"Team","y":["Hours"]}"#, #""columns":["Team","Hours"],"rows":[\#(rows)]"#)
            #expect(sketch(shown).prefix(2) == ["#### P", "Team | Hours"])
        }
    }

    @Test func aHistogramCountsInEqualRanges() throws {
        let count = try chart(#""chart":"histogram","x":"ms","y":["ms"],"unit":"ms""#, #""columns":["ms"],"rows":[[0],[1],[2],[2.5],[4],[10],[10],[null],[9]]"#)
        #expect(count.kind == .bar && count.unit == nil)
        #expect(count.labels == ["0 – 3.33 ms", "3.33 – 6.67 ms", "6.67 – 10 ms"] && count.series == [.init(name: "Frequency", numbers: [4, 1, 3])])
        #expect(try chart(#""chart":"histogram","x":"ms","y":["ms"]"#, #""columns":["ms"],"rows":[[1.001],[1.002]]"#).labels == ["1.001 – 1.0015", "1.0015 – 1.002"])
        #expect(try chart(#""chart":"histogram","x":"ms","y":["ms"]"#, #""columns":["ms"],"rows":[[5],[5]]"#).labels == ["5 – 6"])
    }

    @Test func aWaterfallShowsEachStep() throws {
        let chart = try chart(#""chart":"waterfall","x":"Step","y":["USD"]"#, #""columns":["Step","USD"],"rows":[["Start",100],["Costs",-30],["Costs",-5]]"#)
        #expect(chart.kind == .bar && chart.labels == ["Start", "Costs", "Costs"] && chart.series == [.init(name: "USD", numbers: [100, -30, -5])])
    }

    @Test func everyOtherKindIsATableOfItsColumns() {
        for kind in ["funnel", "treemap", "heatmap", "graph", "sankey", "radar", "new"] {
            #expect(sketch(part(#"{"kind":"chart","title":"Share","chart":"\#(kind)","x":"Team","group":"Build","y":["Seconds"],"unit":"s"}"#)) == [
                "#### Share (s)", "Team | Build | Seconds", "Web | 998 | 1.9", "API | 999 | —", "Web | 1000 | 1.5", "API | 1000 | 0.25",
            ])
        }
    }

    @Test func aChartWithoutNumbersIsATableAndOneOfUnknownColumnsIsLeftOut() {
        let fields = #"{"kind":"chart","title":"None","chart":"line","x":"x","y":["n"]}"#
        #expect(sketch(part(fields, #""columns":["x","n"],"rows":[["a",null],["b","many"]]"#)) == ["#### None", "x | n", "a | —", "b | many"])
        #expect(sketch(part(fields, #""columns":["x","n"],"rows":[["a",1e300],["b",-1e300]]"#)).last == "b | -1e300")
        #expect(shown(#"{"title":"T",\#(builds),"blocks":[{"kind":"chart","chart":"line","x":"a","y":["b"]}]}"#) == nil)
    }

    @Test func theTitleOfADocumentWithOneChartStandsInItsCard() {
        func lines(_ name: String, kind: String = "line", _ more: String = "") -> [String] {
            sketch(shown(#"{"title":"Start time",\#(more)\#(builds),"blocks":[{"kind":"chart","chart":"\#(kind)","x":"Build","y":["Seconds"],"title":"\#(name)"}]}"#) ?? [])
        }
        for name in ["Seconds by Build", "By Build", "Start time"] { #expect(lines(name) == ["line Start time"]) }
        #expect(lines("Only on Wi-Fi") == ["### Start time", "line Only on Wi-Fi"])
        #expect(lines("Seconds by Build", #""subtitle":"On a phone","#) == ["### Start time", "On a phone", "line Seconds by Build"])
        #expect(lines("Seconds by Build", kind: "funnel").prefix(2) == ["### Start time", "Build | Seconds"])
    }

    // MARK: Sliders and numbers

    @Test func slidersMakeNewColumnsWithTheNumberTheyStartWith() {
        func computed(_ operation: String, _ value: String = "2") -> [String] {
            let slider = #"{"label":"By","min":0,"max":9,"step":1,"value":\#(value),"input":"n","output":"out","operation":"\#(operation)"}"#
            return Array(sketch(part(#"{"kind":"table","columns":["out"]}"#, #""columns":["n"],"rows":[[4],[null],[-1]],"controls":[\#(slider)]"#)).suffix(3))
        }
        #expect(computed("add") == ["6", "—", "1"] && computed("subtract") == ["2", "—", "-3"] && computed("multiply") == ["8", "—", "-2"])
        #expect(computed("divide") == ["2", "—", "-0.5"] && computed("percent") == ["4.08", "—", "-1.02"] && computed("divide", "0") == ["—", "—", "—"])
    }

    @Test func aSliderCanUseTheColumnOfTheOneBeforeItAndSaysItsNumber() {
        let sliders = [("One", "n", "a"), ("Two", "a", "b"), ("Lost", "?", "c")].map {
            #"{"label":"\#($0)","min":0,"max":9,"step":1,"value":2,"input":"\#($1)","output":"\#($2)","operation":"multiply"}"#
        }.joined(separator: ",")
        #expect(sketch(part(#"{"kind":"table"}"#, #""columns":["n"],"rows":[[3]],"controls":[\#(sliders)]"#)) == ["- **One** 2", "- **Two** 2", "n | a | b", "3 | 6 | 12"])
    }

    @Test func numbersAreWorkedOutAsOnTheMac() {
        func metric(_ way: String, _ column: String = "Seconds") -> String? {
            // The rows are ordered by the first chart.
            sketch(part(#"{"kind":"chart","chart":"line","title":"C","x":"Build","y":["Seconds"]},{"kind":"metrics","items":[{"column":"\#(column)","aggregate":"\#(way)","unit":"s"}]}"#)).last
        }
        #expect(metric("sum") == "- **Seconds** 3.65 s / Total of 4 rows")
        #expect(metric("mean") == "- **Seconds** 1.22 s / Average of 4 rows")
        #expect(metric("min") == "- **Seconds** 0.25 s / Lowest of 4 rows")
        #expect(metric("max") == "- **Seconds** 1.9 s / Highest of 4 rows")
        #expect(metric("count") == "- **Seconds** 3 s / Count of 4 rows")
        #expect(metric("count", "Team") == "- **Team** 4 s / Count of 4 rows")
        // Both rows of build 1000 are the last ones.
        #expect(metric("last") == "- **Seconds** 1.75 s / Latest · 1000")
        #expect(metric("change") == "- **Seconds** -7.89% / 998 to 1000")
        #expect(metric("change", "Build") == "- **Build** +0.2% / 998 to 1000")
        #expect(metric("sum", "Team") == "- **Team** — / Total of 4 rows")
    }

    @Test func numbersCanBeWhatTheAgentWroteAndBrokenOnesAreLeftOut() {
        let items = [#"{"label":"Open","value":1234567.891,"detail":"4 due"}"#, #"{"label":"Health","value":"On track"}"#, #"{"label":"Load","value":80,"unit":"%"}"#,
                     #"{"column":"Seconds","aggregate":"max","label":"Slowest","detail":"A cold start"}"#, #"{"label":"No value"}"#, #"{"value":7}"#,
                     #"{"column":"Nothing","aggregate":"sum"}"#, #"{"column":"Seconds","aggregate":"median"}"#, "null"].joined(separator: ",")
        #expect(sketch(part(#"{"kind":"metrics","items":[\#(items)]}"#)) == [
            "- **Open** 1,234,567.89 / 4 due", "- **Health** On track", "- **Load** 80%", "- **Slowest** 1.9 / A cold start",
        ])
    }

    // MARK: The other parts

    @Test func whatStandsAroundTheParts() {
        #expect(sketch(shown(#"""
            {"version":1,"title":"Release","subtitle":"In winter","insight":"It **doubled**.","source":"Sample data",
            "columns":[],"rows":[],"blocks":[{"kind":"text","title":"Why","text":"One.\n\n- Two"}]}
            """#) ?? []) == ["### Release", "In winter", "It **doubled**.", "#### Why", "One.", "- Two", "*Sample data*"])
    }

    @Test func partsInTabsStandBelowTheNamesOfTheTabs() {
        let parts = [("One", "a"), ("One", "b"), ("Two", "c"), (nil, "d"), ("Two", "e")].map { tab, text in
            #"{"kind":"text",\#(tab.map { #""tab":"\#($0)","# } ?? "")"text":"\#(text)"}"#
        }.joined(separator: ",")
        #expect(sketch(part(parts)) == ["### One", "a", "b", "### Two", "c", "d", "### Two", "e"])
    }

    @Test func calloutsCodeAndDrawingsInWords() {
        #expect(sketch(part(#"{"kind":"callout","tone":"orange","title":"Risk","text":"Late."}"#)) == ["> **Risk**", "> Late."])
        #expect(sketch(part(#"{"kind":"code","title":"Run","text":"  a\n b"}"#)) == ["#### Run", "code:   a⏎ b"])
        #expect(sketch(part(#"{"kind":"mermaid","source":"graph TD\n A-->B"}"#)) == ["mermaid: graph TD⏎ A-->B"])
    }

    @Test func aTableHasTheColumnsThatWereAskedFor() {
        #expect(sketch(part(#"{"kind":"table","title":"Rows","columns":["Team","Lost","Seconds",7]}"#)) == [
            "#### Rows", "Team | Seconds", "Web | 1.9", "API | —", "Web | 1.5", "API | 0.25",
        ])
        #expect(sketch(part(#"{"kind":"table"}"#)).first == "Build | Seconds | Team")
        #expect(sketch(part(#"{"kind":"table"}"#, #""columns":["a",7,"b"],"rows":[["x",1],["y",2,3,4],7,[true,1,{}]]"#)) == ["a | b", "x | —", "y | 3", "— | —"])
        #expect(shown(#"{"title":"T","columns":["a"],"rows":[],"blocks":[{"kind":"table"}]}"#) == nil)
    }

    @Test func listsOfEverySort() {
        let entry = #"{"label":"Spec","value":"2","badge":"Active","time":"Mon","detail":"Approved","tone":"green"}"#
        for kind in ["list", "timeline"] {
            #expect(sketch(part(#"{"kind":"\#(kind)","title":"Work","items":[\#(entry),{"label":"Build"},{"value":"?"},7]}"#)) == [
                "#### Work", "- **Spec** 2 · Active · Mon / Approved", "- **Build**",
            ])
        }
        #expect(sketch(part(#"{"kind":"properties","items":[["Owner","Platform"],["Size",48210],["Lost"],[],7,[1,2]]}"#)) == ["- **Owner** Platform", "- **Size** 48,210"])
        #expect(sketch(part(#"{"kind":"progress","items":[{"label":"Design","value":80},{"label":"Build","value":3,"max":7},{"label":"Lost"}]}"#)) == [
            "- **Design** 80 / 100", "- **Build** 3 / 7",
        ])
    }

    @Test func aDrawingSaysItsBoxesAndWhatLeadsWhere() {
        #expect(sketch(part(#"""
            {"kind":"canvas","title":"Pipeline","nodes":[{"id":"b","label":"Build","group":"CI","badge":"4 min","detail":"Compile"},{"id":"t"},{"label":"?"}],
            "edges":[["b","t","on green"],["t","prod"],["b"],7]}
            """#)) == ["#### Pipeline", "- **Build** · 4 min · CI / Compile", "- **t**", "- Build → t · on green", "- t → prod"])
    }

    @Test func copyGetsPlainWordsAndTablesWithTabs() {
        let text = SessionPlainText(shown(#"""
            {"title":"Release","columns":["Build","Seconds"],"rows":[["a\tb",1.9],["c",null]],"source":"CI","blocks":[
            {"kind":"text","text":"It is fast.\n\n1. One\n2. Two"},
            {"kind":"chart","chart":"line","title":"Start","x":"Build","y":["Seconds"],"unit":"s"},
            {"kind":"list","items":[{"label":"Spec","detail":"Approved"}]},
            {"kind":"table"}]}
            """#) ?? []).text
        for piece in ["Release\n\nIt is fast.", "Start\nBuild\tSeconds (s)\na b\t1.9\nc\t—", "Build\tSeconds\na b\t1.9\nc\t—", "CI"] {
            #expect(text.contains(piece), "\(piece) isn't in: \(text)")
        }
    }

    @Test func aDocumentAtItsLimitsIsReadQuicklyAndStaysSmall() throws {
        let rows = (0..<1_900).map { #"[\#($0),"\#($0)"]"# }.joined(separator: ",")
        let parts = [String](repeating: #"{"kind":"chart","chart":"line","x":"a","y":["a"],"group":"b"}"#, count: 300).joined(separator: ",")
        let start = ContinuousClock.now
        let blocks = try #require(shown(#"{"title":"T","columns":["a","b"],"rows":[\#(rows)],"blocks":[\#(parts)]}"#))
        #expect(ContinuousClock.now - start < .seconds(5))
        // Each chart would have 1,900 lines, so all are the same table, and only twenty of them count.
        #expect(blocks.count == 21 && blocks.dropFirst().allSatisfy { if case .table(let rows) = $0 { rows.count == 1_901 } else { false } })
        // No more than 2,000 rows are read.
        let many = (0..<2_500).map { "[\($0)]" }.joined(separator: ",")
        #expect(try chart(#""chart":"line","x":"a","y":["a"]"#, #""columns":["a"],"rows":[\#(many)]"#).labels.count == 2_000)
    }

    // MARK: Pages

    @Test func aPageComesAlongOrIsAFileOfTheWorkspace() {
        func page(_ fields: String) -> SessionShownPage? {
            guard case .page(let page)? = shown(#"{"version":1,"title":"Map"\#(fields)}"#, sign: pages, tool: "artifact_present")?.first else { return nil }
            return page
        }
        #expect(page(#","path":".context/map/index.html""#) == .init(id: "shown", title: "Map", source: .path(".context/map/index.html")))
        #expect(page(#","html":"<h1>Map</h1>""#)?.source == .text("<h1>Map</h1>"))
        for path in ["/etc/a.html", "~/a.html", "a/../b.html", "C:/a.html", "a.exe", "a//b.html", ".html", #"a\\b.html"#, ""] {
            #expect(page(#","path":"\#(path)""#) == nil, "\(path)")
        }
        #expect(page("") == nil)
        #expect(shown(#"{"title":"Map","html":"<p>"}"#, tool: "artifact_present") == nil)
    }

    @Test func aPagesRulesStandBeforeItsOwnWords() throws {
        let document = SessionWebGuards.document("<!doctype html><script src=\"https://example.com/a.js\"></script>")
        let rule = try #require(document.range(of: "Content-Security-Policy")), own = try #require(document.range(of: "<script"))
        #expect(rule.lowerBound < own.lowerBound && document.contains("default-src 'none'") && document.contains("connect-src 'none'"))
        #expect((try? JSONSerialization.jsonObject(with: Data(SessionWebGuards.blocked.utf8)) as? [Any])?.count == 4)
    }
}
