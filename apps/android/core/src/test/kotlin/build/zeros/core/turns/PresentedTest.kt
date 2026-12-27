package build.zeros.core.turns

import build.zeros.core.markdown.Block
import build.zeros.core.markdown.Block.Chart.Kind
import build.zeros.core.markdown.Block.Chart.Series
import build.zeros.core.markdown.Item
import build.zeros.core.markdown.Span
import build.zeros.core.markdown.Target
import build.zeros.core.turns.Entry.Call.Status
import build.zeros.core.turns.SavedRows.call
import build.zeros.core.turns.SavedRows.step
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Charts and pages that an agent shows. What the tool gives back is in `visualize.ts` of the shared protocol. */
class PresentedTest {
    /** Builds and how long the app took to start. */
    private val builds =
        """"columns":["Build","Seconds","Team"],
        "rows":[[998,1.9,"Web"],[999,null,"API"],[1000,1.5,"Web"],[1000,0.25,"API"]]"""

    private fun shown(
        document: String,
        sign: String = CHART,
        tool: String = "visualize_present",
    ): Said? = call("mcp", "mcp__zeros_workspace__$tool", """{"content":${text(sign + document)}}""").presented()

    private fun blocks(document: String): List<Block> = assertNotNull(shown(document)).blocks

    /** The only part of a document, without the title above it. */
    private fun part(
        part: String,
        data: String = builds,
    ): List<Block> = blocks("""{"title":"T",$data,"blocks":[$part]}""").drop(1)

    private fun chart(
        fields: String,
        data: String = builds,
    ): Block.Chart = assertIs(part("""{"kind":"chart","title":"Start",$fields}""", data).single())

    // Which calls are shown

    @Test
    fun `every agent's call is a message of its own`() {
        val output = text(CHART + LINE)
        val calls =
            listOf(
                call("mcp", "mcp__zeros_workspace__visualize_present", """{"rawInput":{},"content":$output}"""),
                call(
                    "mcp",
                    "zeros_workspace:visualize_present",
                    """{"rawInput":{"server":"zeros_workspace","tool":"visualize_present"},"content":$output}""",
                ),
                call(
                    "mcp",
                    "MCP visualize_present",
                    """
                    {"rawInput":{"providerIdentifier":"zeros_workspace","toolName":"visualize_present"},
                    "content":$output}
                    """,
                ),
                // Some programs only keep the raw answer.
                call(
                    "mcp",
                    "mcp__zeros_workspace__visualize_present",
                    """{"rawOutput":${JsonPrimitive(CHART + LINE)}}""",
                ),
                call(
                    "mcp",
                    "mcp__design-draft__visualize_present",
                    """{"rawOutput":{"content":[{"type":"text","text":${JsonPrimitive(CHART + LINE)}}]}}""",
                ),
            )
        for (call in calls) {
            val said = assertNotNull(call.presented(), call.title)
            assertEquals(listOf(false, false), listOf(said.isAnswer, said.isBeingWritten))
            assertEquals(call.id to call.at, said.id to said.at)
            assertIs<Block.Chart>(said.blocks.single())
        }
    }

    @Test
    fun `other calls and broken ones aren't shown`() {
        val fields = """{"content":${text(CHART + LINE)}}"""
        assertNull(call("mcp", "mcp__foreign__visualize_present", fields).presented())
        assertNull(call("mcp", "mcp__zeros_workspace__visualize_compile", fields).presented())
        assertNull(call("other", "mcp__zeros_workspace__visualize_present", fields).presented())
        for (status in listOf("failed", "in_progress", "pending")) {
            assertNull(call("mcp", "mcp__zeros_workspace__visualize_present", fields, status).presented())
        }
        val unreadable =
            listOf(
                "",
                "{",
                "[]",
                "7",
                "{}",
                """{"title":"T"}""",
                """{"title":"T","blocks":7}""",
                """{"title":"T","blocks":[]}""",
                """{"title":"T","blocks":[{"kind":"hologram"},"text",null,[1]]}""",
                "[".repeat(40_000),
                """{"title":"T","blocks":[{"kind":"text","text":"${"a".repeat(48_000)}"}]}""",
            )
        for (document in unreadable) assertNull(shown(document), document.take(80))
        assertNull(shown(LINE, sign = ""))
        assertNull(shown(LINE, sign = "zeros-visualization-v2\n"))
    }

    @Test
    fun `a step never shows what the tools were given or gave back`() {
        fun title(
            tool: String,
            status: String,
        ): String? {
            val fields = """{"rawInput":{"title":"T"},"content":${text("zeros-visualization-v1\n{")}}"""
            val step = step("mcp", "mcp__zeros_workspace__$tool", fields, status)
            assertEquals(emptyList(), step.boxes)
            return step.title
        }
        assertEquals("Prepared a chart", title("visualize_create", "completed"))
        assertEquals("Preparing a chart", title("visualize_create", "in_progress"))
        assertEquals("Checked a chart", title("visualize_compile", "completed"))
        assertEquals("Checking a chart", title("visualize_compile", "in_progress"))
        assertEquals("Showed a chart", title("visualize_present", "completed"))
        assertEquals("Showing a chart", title("visualize_present", "in_progress"))
        assertEquals("Showed a page", title("artifact_present", "completed"))
        assertEquals("Showing a page", title("artifact_present", "in_progress"))
    }

    @Test
    fun `a step that failed says why`() {
        val fields = """{"rawInput":{"title":"T"},"content":${text("Unknown column Weeks")}}"""
        val step = step("mcp", "mcp__zeros_workspace__visualize_present", fields, status = "failed")
        assertEquals("Showed a chart", step.title)
        assertEquals(listOf<Box>(Box.Error("Unknown column Weeks")), step.boxes)
    }

    // Its place in the turn

    private fun Story.shows(
        id: String,
        status: Status = Status.Completed,
        output: String = CHART + LINE,
    ) = calls(
        kind = "mcp",
        id = id,
        input = Story.fields("server" to "zeros_workspace", "tool" to "visualize_present"),
        status = status,
        content = if (status == Status.Running) emptyList() else listOf(Story.words(output)),
        title = "zeros_workspace:visualize_present",
    )

    /** With only the first line of each message. */
    private fun Story.lines() = sketch().map { it.lineSequence().first() }

    @Test
    fun `a chart after the last words leaves them the answer`() {
        for (state in listOf(LiveState(), LiveState(showsInBetween = false))) {
            val story =
                Story(state).apply {
                    asks("show me")
                    runs("ls")
                    says("It fell.")
                    shows("chart")
                }
            assertEquals(listOf("> show me", "[Ran 1]", "answer: It fell.", "Start time", "end"), story.lines())
            assertEquals("It fell.", assertIs<TurnEnd>(story.page().items.last()).answer)
        }
    }

    @Test
    fun `charts between the words of an answer leave all of them the answer`() {
        val story =
            Story().apply {
                asks("show me")
                runs("ls")
                says("First.")
                shows("one")
                says("Then.")
                shows("two")
                says("Last.")
            }
        assertEquals(
            listOf(
                "> show me",
                "[Ran 1]",
                "answer: First.",
                "Start time",
                "answer: Then.",
                "Start time",
                "answer: Last.",
                "end",
            ),
            story.lines(),
        )
        assertEquals("First.\n\nThen.\n\nLast.", assertIs<TurnEnd>(story.page().items.last()).answer)
    }

    @Test
    fun `a chart before the words ends the group before it`() {
        val story =
            Story(LiveState(showsInBetween = false)).apply {
                asks("show me")
                says("I look.")
                runs("ls")
                shows("chart")
                runs("pwd")
                says("Done.")
            }
        assertEquals(listOf("> show me", "[Ran 1]", "Start time", "[Ran 1]", "answer: Done.", "end"), story.lines())
    }

    @Test
    fun `a chart is a step until it is here`() {
        val story = Story(LiveState(isWorking = true))
        story.asks("show me", summary = Story.summary("running", 0))
        story.runs("ls")
        val chart = story.shows("chart", Status.Running)
        val working = assertIs<Working>(story.page().items.last())
        assertEquals("Showing a chart", assertIs<Now.Doing>(working.now).step.title)
        assertEquals(listOf("> show me"), story.lines().dropLast(1))

        story.change<Entry.Call>(chart) {
            it.copy(status = Status.Completed, content = listOf(Story.words(CHART + LINE)))
        }
        assertEquals(listOf("> show me", "[Ran 1]", "Start time", "Thinking…"), story.lines())
    }

    @Test
    fun `a chart that failed or can't be read is one of the steps`() {
        for ((status, output) in listOf(Status.Failed to "Unknown column", Status.Completed to "$CHART{")) {
            val story =
                Story().apply {
                    asks("show me")
                    says("Look.")
                    shows("chart", status, output)
                    says("Done.")
                }
            val lines = listOf("> show me", "Look.", "[Used 1]" + if (status == Status.Failed) " 1 failed" else "")
            assertEquals(lines + listOf("answer: Done.", "end"), story.lines())
        }
    }

    // Charts

    @Test
    fun `lines have the names of their columns, and the same place is added up`() {
        val chart = chart(""""chart":"line","x":"Build","y":["Seconds"],"unit":"s"""")
        assertEquals("Start" to "s", chart.title to chart.unit)
        assertEquals(Kind.Line to "Build", chart.kind to chart.axis)
        assertEquals(listOf("998", "999", "1000"), chart.labels)
        assertEquals(listOf(Series("Seconds", listOf(1.9, null, 1.75))), chart.series)
        val kinds = mapOf("area" to Kind.Area, "bar" to Kind.Bar, "stacked" to Kind.Stacked)
        for ((name, kind) in kinds) {
            assertEquals(kind, chart(""""chart":"$name","x":"Build","y":["Seconds"]""").kind)
        }
    }

    @Test
    fun `each group is a series`() {
        val fields = """"chart":"bar","x":"Build","group":"Team""""
        val chart = chart("""$fields,"y":["Seconds"]""")
        assertEquals(
            listOf(Series("Web", listOf(1.9, null, 1.5)), Series("API", listOf(null, null, 0.25))),
            chart.series,
        )
        val both = chart("""$fields,"y":["Seconds","Build"]""")
        assertEquals(
            listOf("Web · Seconds", "Web · Build", "API · Seconds", "API · Build"),
            both.series.map { it.name },
        )
    }

    @Test
    fun `more series than colors are a table`() {
        val rows = (1..9).joinToString { """["a","g$it",$it]""" }
        val data = """"columns":["x","g","n"],"rows":[$rows]"""
        val shown = part("""{"kind":"chart","title":"Many","chart":"line","x":"x","y":["n"],"group":"g"}""", data)
        assertEquals(heading(4, "Many"), shown.first())
        assertEquals(9, assertIs<Block.Table>(shown.last()).rows.size)
    }

    @Test
    fun `a histogram counts in equal ranges`() {
        val data = """"columns":["ms"],"rows":[[0],[1],[2],[2.5],[4],[10],[10],[null],[9]]"""
        val chart = chart(""""chart":"histogram","x":"ms","y":["ms"],"unit":"ms"""", data)
        assertEquals(Kind.Bar, chart.kind)
        assertEquals(listOf("0 – 3.33 ms", "3.33 – 6.67 ms", "6.67 – 10 ms"), chart.labels)
        assertEquals(listOf(Series("Frequency", listOf(4.0, 1.0, 3.0))), chart.series)
        assertNull(chart.unit)
        val fine = chart(""""chart":"histogram","x":"ms","y":["ms"]""", """"columns":["ms"],"rows":[[1.001],[1.002]]""")
        assertEquals(listOf("1.001 – 1.0015", "1.0015 – 1.002"), fine.labels)
        val same = chart(""""chart":"histogram","x":"ms","y":["ms"]""", """"columns":["ms"],"rows":[[5],[5]]""")
        assertEquals(listOf("5 – 6"), same.labels)
    }

    @Test
    fun `no two ranges of a histogram have the same name`() {
        fun labels(vararg numbers: String): List<String> {
            val rows = numbers.joinToString { "[$it]" }
            return chart(""""chart":"histogram","x":"n","y":["n"]""", """"columns":["n"],"rows":[$rows]""").labels
        }
        assertEquals(listOf("2019 – 2022", "2022 – 2025"), labels("2019", "2025"))
        assertEquals(
            listOf("1,767,000,000,000 – 1,767,000,000,500", "1,767,000,000,500 – 1,767,000,001,000"),
            labels("1767000000000", "1767000001000"),
        )
        assertEquals(listOf("0.0 – 5.0E-14", "5.0E-14 – 1.0E-13"), labels("0", "1e-13"))
    }

    @Test
    fun `a kind for one column without numbers in it is a table`() {
        val data = """"columns":["x","a","b"],"rows":[["r",null,1]]"""
        for (kind in listOf("histogram", "waterfall")) {
            val shown = part("""{"kind":"chart","title":"Odd","chart":"$kind","x":"x","y":["a","b"]}""", data)
            assertIs<Block.Table>(shown.last(), kind)
        }
    }

    @Test
    fun `a waterfall shows each step`() {
        val data = """"columns":["Step","USD"],"rows":[["Start",100],["Costs",-30],["Costs",-5]]"""
        val chart = chart(""""chart":"waterfall","x":"Step","y":["USD"]""", data)
        assertEquals(Kind.Bar to listOf("Start", "Costs", "Costs"), chart.kind to chart.labels)
        assertEquals(listOf(Series("USD", listOf(100.0, -30.0, -5.0))), chart.series)
    }

    @Test
    fun `every other kind is a table of its columns`() {
        val kinds = listOf("scatter", "pie", "donut", "funnel", "treemap", "heatmap", "graph", "sankey", "radar", "new")
        for (kind in kinds) {
            val part =
                """{"kind":"chart","title":"Share","chart":"$kind","x":"Team","group":"Build","y":["Seconds"],"unit":"s"}"""
            val table = table("Team|Build|Seconds", "Web|998|1.9", "API|999|—", "Web|1000|1.5", "API|1000|0.25")
            assertEquals(listOf(heading(4, "Share (s)"), table), part(part), kind)
        }
    }

    @Test
    fun `a chart without numbers is a table, and one of unknown columns is left out`() {
        val empty = """"columns":["x","n"],"rows":[["a",null],["b","many"]]"""
        val shown = part("""{"kind":"chart","title":"None","chart":"line","x":"x","y":["n"]}""", empty)
        assertEquals(listOf(heading(4, "None"), table("x|n", "a|—", "b|many")), shown)
        val huge = """"columns":["x","n"],"rows":[["a",1e300],["b",-1e300]]"""
        val large = part("""{"kind":"chart","title":"Huge","chart":"line","x":"x","y":["n"]}""", huge)
        assertEquals(table("x|n", "a|1e300", "b|-1e300"), large.last())
        assertNull(shown("""{"title":"T",$builds,"blocks":[{"kind":"chart","chart":"line","x":"a","y":["b"]}]}"""))
    }

    @Test
    fun `the title of a document with one chart stands in its box`() {
        fun shown(
            chart: String,
            more: String = "",
        ) = blocks(
            """{"title":"Start time",$more$builds,"blocks":[
            {"kind":"chart","chart":"line","x":"Build","y":["Seconds"],"title":"$chart"}]}""",
        )
        for (name in listOf("Seconds by Build", "By Build", "Start time")) {
            assertEquals("Start time", assertIs<Block.Chart>(shown(name).single()).title)
        }
        assertEquals(heading(3, "Start time"), shown("Only on Wi-Fi").first())
        val withSubtitle = shown("Seconds by Build", """"subtitle":"On a phone",""")
        assertEquals(listOf(heading(3, "Start time"), says("On a phone")), withSubtitle.take(2))
        val pie =
            blocks(
                """{"title":"Start time",$builds,"blocks":[
                {"kind":"chart","chart":"pie","x":"Build","y":["Seconds"],"title":"Seconds by Build"}]}""",
            )
        assertEquals(heading(3, "Start time"), pie.first())
        assertEquals(2, pie.size)
    }

    // Sliders and metrics

    @Test
    fun `sliders make new columns with the number that they start with`() {
        fun computed(
            operation: String,
            value: String = "2",
        ): List<String> {
            val controls =
                """"controls":[{"label":"By","min":0,"max":9,"step":1,"value":$value,"input":"n",
                "output":"out","operation":"$operation"}]"""
            val data = """"columns":["n"],"rows":[[4],[null],[-1]],$controls"""
            val table = assertIs<Block.Table>(part("""{"kind":"table","columns":["out"]}""", data).last())
            return table.rows.map { it.single().single().text }
        }
        assertEquals(listOf("6", "—", "1"), computed("add"))
        assertEquals(listOf("2", "—", "-3"), computed("subtract"))
        assertEquals(listOf("8", "—", "-2"), computed("multiply"))
        assertEquals(listOf("2", "—", "-0.5"), computed("divide"))
        assertEquals(listOf("4.08", "—", "-1.02"), computed("percent"))
        assertEquals(listOf("—", "—", "—"), computed("divide", "0"))
    }

    @Test
    fun `a slider can use the column of the one before it, and says its number`() {
        fun slider(
            name: String,
            input: String,
            output: String,
        ) = """{"label":"$name","min":0,"max":9,"step":1,"value":2,"input":"$input","output":"$output",
            "operation":"multiply"}"""
        val controls = listOf(slider("One", "n", "a"), slider("Two", "a", "b"), slider("Lost", "?", "c"))
        val data = """"columns":["n"],"rows":[[3]],"controls":$controls"""
        val shown = part("""{"kind":"table"}""", data)
        assertEquals(listOf(items("**One** 2", "**Two** 2"), table("n|a|b", "3|6|12")), shown)
    }

    @Test
    fun `metrics are computed as on the Mac`() {
        fun metric(
            aggregate: String,
            column: String = "Seconds",
        ): String {
            // The rows are ordered by the first chart.
            val chart = """{"kind":"chart","chart":"line","title":"C","x":"Build","y":["Seconds"]}"""
            val item = """{"column":"$column","aggregate":"$aggregate","unit":"s"}"""
            return part("""$chart,{"kind":"metrics","items":[$item]}""").last().sketch()
        }
        assertEquals("- **Seconds** 3.65 s / Total of 4 rows", metric("sum"))
        assertEquals("- **Seconds** 1.22 s / Average of 4 rows", metric("mean"))
        assertEquals("- **Seconds** 0.25 s / Lowest of 4 rows", metric("min"))
        assertEquals("- **Seconds** 1.9 s / Highest of 4 rows", metric("max"))
        assertEquals("- **Seconds** 3 s / Count of 4 rows", metric("count"))
        assertEquals("- **Team** 4 s / Count of 4 rows", metric("count", "Team"))
        // Both rows of build 1000 are the last ones.
        assertEquals("- **Seconds** 1.75 s / Latest · 1000", metric("last"))
        assertEquals("- **Seconds** -7.89% / 998 to 1000", metric("change"))
        assertEquals("- **Build** +0.2% / 998 to 1000", metric("change", "Build"))
        assertEquals("- **Team** — / Total of 4 rows", metric("sum", "Team"))
    }

    @Test
    fun `metrics can say what the agent wrote, and broken ones are left out`() {
        val items =
            listOf(
                """{"label":"Open","value":1234567.891,"detail":"4 due"}""",
                """{"label":"Health","value":"On track"}""",
                """{"label":"Load","value":80,"unit":"%"}""",
                """{"column":"Seconds","aggregate":"max","label":"Slowest","detail":"A cold start"}""",
                """{"label":"No value"}""",
                """{"value":7}""",
                """{"column":"Nothing","aggregate":"sum"}""",
                """{"column":"Seconds","aggregate":"median"}""",
                "null",
            )
        assertEquals(
            listOf(
                items(
                    "**Open** 1,234,567.89\n4 due",
                    "**Health** On track",
                    "**Load** 80%",
                    "**Slowest** 1.9\nA cold start",
                ),
            ),
            part("""{"kind":"metrics","items":$items}"""),
        )
    }

    // The other parts

    @Test
    fun `what stands around the parts`() {
        val document =
            """
            {"version":1,"title":"Release","subtitle":"In winter","insight":"It **doubled**.","source":"Sample data",
            "columns":[],"rows":[],"blocks":[{"kind":"text","title":"Why","text":"One.\n\n- Two"}]}
            """
        assertEquals(
            listOf(
                heading(3, "Release"),
                says("In winter"),
                Block.Paragraph(listOf(Span("It "), Span("doubled", isStrong = true), Span("."))),
                heading(4, "Why"),
                says("One."),
                items("Two"),
                Block.Paragraph(listOf(Span("Sample data", isSlanted = true))),
            ),
            blocks(document),
        )
    }

    @Test
    fun `parts in tabs stand below the names of the tabs`() {
        val parts =
            """{"kind":"text","tab":"One","text":"a"},{"kind":"text","tab":"One","text":"b"},
            {"kind":"text","tab":"Two","text":"c"},{"kind":"text","text":"d"},{"kind":"text","tab":"Two","text":"e"}"""
        assertEquals(
            listOf(heading(3, "One"), says("a"), says("b"), heading(3, "Two"), says("c"), says("d")) +
                listOf(heading(3, "Two"), says("e")),
            part(parts),
        )
    }

    @Test
    fun `callouts, code and drawings in words`() {
        assertEquals(
            listOf(Block.Quote(listOf(Block.Paragraph(listOf(Span("Risk", isStrong = true))), says("Late.")))),
            part("""{"kind":"callout","tone":"orange","title":"Risk","text":"Late."}"""),
        )
        assertEquals(
            listOf(heading(4, "Run"), Block.Code(null, "a\n  b")),
            part("""{"kind":"code","title":"Run","text":"a\n  b"}"""),
        )
        assertEquals(
            listOf(Block.Code("mermaid", "graph TD\n A-->B")),
            part("""{"kind":"mermaid","source":"graph TD\n A-->B"}"""),
        )
    }

    @Test
    fun `a table has the columns that were asked for`() {
        assertEquals(
            listOf(heading(4, "Rows"), table("Team|Seconds", "Web|1.9", "API|—", "Web|1.5", "API|0.25")),
            part("""{"kind":"table","title":"Rows","columns":["Team","Lost","Seconds",7]}"""),
        )
        assertEquals(3, assertIs<Block.Table>(part("""{"kind":"table"}""").single()).head.size)
        val uneven = """"columns":["a",7,"b"],"rows":[["x",1],["y",2,3,4],7,[true,1,{}]]"""
        assertEquals(listOf(table("a|b", "x|—", "y|3", "—|—")), part("""{"kind":"table"}""", uneven))
        assertNull(shown("""{"title":"T","columns":["a"],"rows":[],"blocks":[{"kind":"table"}]}"""))
    }

    @Test
    fun `lists of every sort`() {
        val entry = """{"label":"Spec","value":"2","badge":"Active","time":"Mon","detail":"Approved","tone":"green"}"""
        for (kind in listOf("list", "timeline")) {
            assertEquals(
                listOf(heading(4, "Work"), items("**Spec** 2 · Active · Mon\nApproved", "**Build**")),
                part("""{"kind":"$kind","title":"Work","items":[$entry,{"label":"Build"},{"value":"?"},7]}"""),
            )
        }
        assertEquals(
            listOf(items("**Owner** Platform", "**Size** 48,210")),
            part("""{"kind":"properties","items":[["Owner","Platform"],["Size",48210],["Lost"],[],7,[1,2]]}"""),
        )
        assertEquals(
            listOf(items("**Design** 80 / 100", "**Build** 3 / 7")),
            part(
                """{"kind":"progress","items":[{"label":"Design","value":80},{"label":"Build","value":3,"max":7},
                {"label":"Lost"}]}""",
            ),
        )
    }

    @Test
    fun `a canvas says its boxes and what leads where`() {
        val build = """{"id":"b","label":"Build","group":"CI","badge":"4 min","detail":"Compile"}"""
        val nodes = """[$build,{"id":"t"},{"label":"?"}]"""
        val edges = """[["b","t","on green"],["t","prod"],["b"],7]"""
        assertEquals(
            listOf(
                heading(4, "Pipeline"),
                items("**Build** · 4 min · CI\nCompile", "**t**"),
                items("Build → t · on green", "t → prod"),
            ),
            part("""{"kind":"canvas","title":"Pipeline","nodes":$nodes,"edges":$edges}"""),
        )
    }

    @Test
    fun `Copy gets plain words, and tables with tabs`() {
        val document =
            """
            {"title":"Release","columns":["Build","Seconds"],"rows":[["a\tb",1.9],["c",null]],"source":"CI","blocks":[
            {"kind":"text","text":"It is **fast**.\n\n1. One\n2. Two"},
            {"kind":"chart","chart":"line","title":"Start","x":"Build","y":["Seconds"],"unit":"s"},
            {"kind":"list","items":[{"label":"Spec","detail":"Approved"}]},
            {"kind":"table"}]}
            """
        assertEquals(
            """
            Release

            It is fast.

            1. One
            2. Two

            Start
            Build	Seconds (s)
            a b	1.9
            c	—

            - Spec
              Approved

            Build	Seconds
            a b	1.9
            c	—

            CI
            """.trimIndent(),
            assertNotNull(shown(document)).text,
        )
    }

    @Test
    fun `a document at its limits is read quickly and stays small`() {
        val rows = (0 until 1_900).joinToString(",") { "[$it,\"$it\"]" }
        val parts = List(400) { """{"kind":"chart","chart":"line","x":"a","y":["a"],"group":"b"}""" }
        val said =
            shown(
                """{"title":"T","columns":["a","b"],"rows":[$rows],"blocks":[${parts.take(300).joinToString(",")}]}""",
            )
        // Each chart would have 1,900 lines, so all are the same table, and only twenty of them count.
        assertEquals(21, assertNotNull(said).blocks.size)
        assertTrue(said.blocks.drop(1).all { it is Block.Table })
    }

    // Pages

    @Test
    fun `a page is a file of the workspace or comes along`() {
        fun page(fields: String) = shown("""{"version":1,"title":"Map"$fields}""", PAGE, "artifact_present")

        val file = assertNotNull(page(""","path":".context/map/index.html""""))
        assertEquals(
            listOf(
                heading(3, "Map"),
                Block.Paragraph(listOf(Span("index.html", target = Target.File(".context/map/index.html")))),
            ),
            file.blocks,
        )
        assertEquals("Map\n\n.context/map/index.html", file.text)
        val small = assertNotNull(page(""","html":"<h1>Map</h1>""""))
        assertEquals(listOf(heading(3, "Map"), Block.Code("html", "<h1>Map</h1>")), small.blocks)
        val foreign =
            listOf(
                "/etc/a.html",
                "~/a.html",
                listOf("a", "..", "b.html").joinToString("/"),
                "C:/a.html",
                "a.exe",
                "a//b.html",
                "a\\b.html",
                "",
            )
        for (path in foreign) assertNull(page(""","path":${JsonPrimitive(path)}"""), path)
        for (path in listOf(".html", "runs/12:30.HTM")) assertNotNull(page(""","path":"$path""""), path)
        assertNull(page(""))
        assertNull(shown("""{"title":"Map","html":"<p>"}""", CHART, "artifact_present"))
    }

    private companion object {
        const val CHART = "zeros-visualization-v1\n"
        const val PAGE = "zeros-html-artifact-v1\n"

        /** What the tool makes of a call with nothing but a title, a kind, columns and rows. */
        const val LINE =
            """{"version":1,"title":"Start time","columns":["Build","Seconds"],"rows":[[998,1.9],[1007,0.8]],
            "blocks":[{"kind":"chart","chart":"line","x":"Build","y":["Seconds"],"title":"Seconds by Build"}]}"""

        fun text(words: String): String =
            """[{"type":"content","content":{"type":"text","text":${JsonPrimitive(words)}}}]"""

        fun says(text: String) = Block.Paragraph(listOf(Span(text)))

        /** Items as "**strong** plain". */
        fun items(vararg items: String): Block =
            Block.Items(
                items.map { item ->
                    val strong =
                        item
                            .takeIf { it.startsWith("**") }
                            ?.substring(2)
                            ?.substringBefore("**")
                            .orEmpty()
                    val words = listOf(Span(strong, isStrong = true), Span(item.removePrefix("**$strong**")))
                    Item(listOf(Block.Paragraph(words.filter { it.text.isNotEmpty() })))
                },
                first = null,
            )

        fun Block.sketch(): String =
            assertIs<Block.Items>(this).items.joinToString("; ") { item ->
                "- " +
                    assertIs<Block.Paragraph>(item.blocks.single()).words.joinToString("") {
                        if (it.isStrong) "**${it.text}**" else it.text.replace("\n", " / ")
                    }
            }

        fun table(vararg lines: String): Block.Table {
            val rows = lines.map { line -> line.split("|").map { listOf(Span(it)) } }
            return Block.Table(rows.first(), rows.drop(1))
        }
    }
}
