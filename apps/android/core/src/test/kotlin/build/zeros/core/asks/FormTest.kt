package build.zeros.core.asks

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull

class FormTest {
    @Test
    fun `the tool checks dates numbers and counts before any reply can go`() {
        val request =
            RealRequests.form
                .replace("\"Due date\"}", """ "Due date","type":"string","format":"date"}""")
                .replace("\"Short\"}", """ "Short","type":"string","minLength":2,"maxLength":3}""")
                .replace("\"Points\"}", """ "Points","type":"integer","minimum":1,"maximum":4}""")
                .replace(
                    Regex(""""label":\s*"Labels"}"""),
                    """"label":"Labels","type":"array","minItems":1,"maxItems":1}""",
                )
        val form = assertIs<Form>(Frames.asked(Frames.question(request)).ask)
        val bad =
            mapOf(
                "due" to FieldValue.Words("2025-02-29"),
                "title" to FieldValue.Words("🐝"),
                "points" to FieldValue.Words("2.5"),
                "labels" to FieldValue.Chosen(setOf("value:0", "value:1")),
            )
        assertNull(form.replies(needed + bad))
        assertEquals(bad.keys, form.problems(needed + bad).keys)
        val valid = needed + mapOf("title" to FieldValue.Words("🐝🐝🐝"), "points" to FieldValue.Words("4"))
        assertEquals(emptyMap(), form.problems(valid))
        for (points in listOf("0", "5", "1e400", "9007199254740992")) {
            assertNull(form.replies(valid + ("points" to FieldValue.Words(points))))
        }
        assertNull(form.replies(valid + ("labels" to FieldValue.Chosen(emptySet()))))
    }

    @Test
    fun `only named string formats are checked`() {
        fun accepts(
            format: String,
            words: String,
        ): Boolean {
            val request =
                RealRequests.form.replace(
                    "\"Due date\"}",
                    """ "Due date","type":"string","format":"$format"}""",
                )
            val form = assertIs<Form>(Frames.asked(Frames.question(request)).ask)
            return form.replies(needed + ("due" to FieldValue.Words(words))) != null
        }
        for ((format, good, bad) in listOf(
            Triple("time", "08:30:00+05:30", "08:30"),
            Triple("time", "23:59:59Z", "23:59:60Z"),
            Triple("date-time", "2028-02-29T12:30:00Z", "2025-02-29T12:30:00Z"),
            Triple("email", "a@example.org", "a@"),
            Triple("uri", "https://example.org", "file.txt"),
            Triple("uri", "https://example.org:443", "https://example.org:bad"),
            Triple("uri", "http://[::1]:8080", "http://[::1]:65536"),
        )) {
            assertEquals(true, accepts(format, good))
            assertEquals(false, accepts(format, bad))
        }
        assertEquals(true, accepts("future", "anything"))
    }

    private val form = assertIs<Form>(Frames.asked(Frames.question(RealRequests.form)).ask)

    private fun field(id: String) = form.fields.single { it.id == id }

    /** What goes out for each field, in short. */
    private fun sent(values: Map<String, FieldValue>): Map<String, Any?>? =
        form.replies(values)?.associate { it.questionId to (it.words ?: it.options.singleOrNull() ?: it.options) }

    private val needed =
        mapOf(
            "title" to FieldValue.Words("Crash on start"),
            "due" to FieldValue.Words("2026-12-31"),
            "team" to FieldValue.Chosen(setOf("value:0")),
        )

    @Test
    fun `who asks, and every kind of field`() {
        assertEquals("linear", form.server)
        assertEquals("linear.app", form.host)
        assertEquals("Fill in the issue", form.message)
        assertEquals(END, form.stopsAt)
        assertEquals(
            listOf("Title", "Due date", "Team", "Points", "Priority", "Labels", "Notify", "Note"),
            form.fields.map { it.label },
        )
        assertEquals(listOf("title", "due", "team"), form.fields.filter { it.isRequired }.map { it.id })
        assertEquals("Short", field("title").description)
        val text = Form.Input.Text(first = null, takesEmpty = false, keepsBlanks = true)
        assertEquals(text, field("title").input)
        assertEquals(text, field("due").input, "the server doesn't say that this is a date")
        val teams = listOf(Form.Option("value:0", "Phone apps", "ios"), Form.Option("value:1", "Mac", "mac"))
        assertEquals(Form.Input.OneOf(teams, first = null), field("team").input)
        assertEquals(Form.Input.Number(first = null), field("points").input)
        assertEquals("value:0", assertIs<Form.Input.OneOf>(field("priority").input).first)
        val labels = listOf(Form.Option("value:0", "bug", null), Form.Option("value:1", "ui", null))
        assertEquals(Form.Input.SomeOf(labels, emptySet(), takesNone = true), field("labels").input)
        assertEquals(Form.Input.YesOrNo(first = true), field("notify").input)
        assertEquals(Form.Input.Text("none", takesEmpty = true, keepsBlanks = true), field("note").input)
    }

    @Test
    fun `it starts with what the tool suggests`() {
        assertEquals(
            mapOf(
                "priority" to FieldValue.Chosen(setOf("value:0")),
                "notify" to FieldValue.Yes(true),
                "note" to FieldValue.Words("none"),
            ),
            form.first,
        )
    }

    @Test
    fun `an empty field is left out, and only a required one is missed`() {
        val missing = Form.Problem.Missing
        assertEquals(mapOf("title" to missing, "due" to missing, "team" to missing), form.problems(emptyMap()))
        assertNull(sent(emptyMap()))
        assertEquals(emptyMap(), form.problems(needed))
        val omitted = "__zeros_omit__"
        assertEquals(
            mapOf(
                "title" to "Crash on start",
                "due" to "2026-12-31",
                "team" to "value:0",
                "points" to omitted,
                "priority" to omitted,
                "labels" to omitted,
                "notify" to omitted,
                "note" to omitted,
            ),
            sent(needed),
        )
    }

    @Test
    fun `every field filled in`() {
        val values =
            needed +
                mapOf(
                    "points" to FieldValue.Words(" 3 "),
                    "priority" to FieldValue.Chosen(setOf("value:1")),
                    "labels" to FieldValue.Chosen(setOf("value:1", "value:0")),
                    "notify" to FieldValue.Yes(false),
                    "note" to FieldValue.Words(" as it is "),
                )
        val sent = sent(values)
        assertEquals("3", sent?.get("points"))
        assertEquals("value:1", sent?.get("priority"))
        assertEquals(listOf("value:0", "value:1"), sent?.get("labels"))
        assertEquals("boolean:false", sent?.get("notify"))
        assertEquals(" as it is ", sent?.get("note"), "blanks can matter to the tool")
    }

    @Test
    fun `none of a list isn't the same as no answer`() {
        assertEquals("__zeros_empty_array__", sent(needed + ("labels" to FieldValue.Chosen(emptySet())))?.get("labels"))
        assertEquals("__zeros_omit__", sent(needed)?.get("labels"))
        assertEquals("__zeros_omit__", sent(needed + ("priority" to FieldValue.Chosen(emptySet())))?.get("priority"))
    }

    @Test
    fun `an empty text counts where the tool takes one and wants the field`() {
        val request =
            changed(RealRequests.form, """"description":"Short"},""", """"x":1},"allowEmptyFreeText":true,""")
        val form = assertIs<Form>(Frames.asked(Frames.question(request)).ask)
        val replies = form.replies(needed - "title")
        assertEquals("", replies?.first()?.words)
    }

    @Test
    fun `what the server would drop without a word is said at the field`() {
        val problems =
            form.problems(
                needed +
                    mapOf(
                        "title" to FieldValue.Words("a\u0000"),
                        "points" to FieldValue.Words("1,000"),
                        "priority" to FieldValue.Chosen(setOf("value:7")),
                        "team" to FieldValue.Chosen(setOf("value:0", "value:1")),
                    ),
            )
        assertEquals(
            mapOf(
                "title" to Form.Problem.NotAllowed,
                "team" to Form.Problem.NotAllowed,
                "points" to Form.Problem.NotANumber,
                "priority" to Form.Problem.NotAllowed,
            ),
            problems,
        )
        for (number in listOf("0", "-3", "3.5", ".5", "1e3")) {
            assertEquals(emptyMap(), form.problems(needed + ("points" to FieldValue.Words(number))), number)
        }
        // A comma stands for the point where it can't stand for thousands.
        for ((typed, sent) in mapOf("3,5" to "3.5", " -12,25 " to "-12.25", "0,125" to "0.125", ",5" to ".5")) {
            assertEquals(sent, sent(needed + ("points" to FieldValue.Words(typed)))?.get("points"), typed)
        }
        val otherKind = needed + ("title" to FieldValue.Yes(true))
        assertEquals(mapOf("title" to Form.Problem.Missing), form.problems(otherKind))
    }

    @Test
    fun `the wire takes all fields in one answer`() {
        val asked = Frames.asked(Frames.question(RealRequests.form))
        val outcome = asked.route?.response(asked.ask, Answer.Values(needed))?.child("outcome")
        assertEquals("answered", outcome?.text("outcome"))
        assertEquals(form.fields.map { it.id }, outcome?.children("answers")?.map { it.text("questionId") })
        for ((answer, name) in listOf(Answer.Decline to "declined", Answer.Dismiss to "dismissed")) {
            assertEquals("""{"outcome":{"outcome":"$name"}}""", asked.route?.response(asked.ask, answer).toString())
        }
        assertNull(asked.route?.response(asked.ask, Answer.Values(emptyMap())))
        assertNull(asked.route?.response(asked.ask, Answer.Picks(emptyMap())))
    }

    @Test
    fun `a field nobody can fill in is left out, unless the tool needs it`() {
        val points = """"options":[{"id":"__zeros_omit__","label":"Skip (optional)","exclusive":true}],"allowOther":"""
        val optional = changed(RealRequests.form, points + "true", points + "false")
        val form = assertIs<Form>(Frames.asked(Frames.question(optional)).ask)
        assertEquals(Form.Input.Unknown, form.fields.single { it.id == "points" }.input)
        assertEquals(listOf("__zeros_omit__"), form.replies(needed)?.single { it.questionId == "points" }?.options)

        val title = """"options":[],"allowOther":"""
        val needed = Frames.asked(Frames.question(changed(RealRequests.form, title + "true", title + "false")))
        assertIs<Unknown>(needed.ask)
        assertNull(needed.route)
    }

    @Test
    fun `nothing typed into a form stands in a text`() {
        assertFalse("Crash" in Answer.Values(needed).toString())
    }
}
