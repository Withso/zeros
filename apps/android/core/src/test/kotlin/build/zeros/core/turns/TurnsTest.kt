package build.zeros.core.turns

import build.zeros.core.turns.Entry.Call.Status
import build.zeros.core.turns.Story.Companion.summary
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** What stands in the chat of a turn that is over, and in which order. */
class TurnsTest {
    private val hidesInBetween = LiveState(showsInBetween = false)

    private fun Story.iosTurn() {
        asks("Use the run stream")
        calls("search", "find", Story.fields("pattern" to "style: .agent"))
        reads("ios/ActivityLead.swift")
        says("Both places use the same view.")
        edits("ios/ActivityLead.swift")
        edits("ios/PuzzleGlyph.swift")
        says("Both files are changed.\n\nNow the **tests**.")
        runs("pnpm test:ios")
        says("Done.")
    }

    @Test
    fun `messages in between stand between the groups and the answer at the end`() {
        val story = Story().apply { iosTurn() }
        assertEquals(
            listOf(
                "> Use the run stream",
                "[Explored 2]",
                "Both places use the same view.",
                "[Edited 2]",
                "Both files are changed.\n\nNow the **tests**.",
                "[Ran 1]",
                "answer: Done.",
                "end",
            ),
            story.sketch(),
        )
    }

    @Test
    fun `without messages in between a turn is one group, and they are steps in their place`() {
        val story = Story(hidesInBetween).apply { iosTurn() }
        assertEquals(
            listOf("> Use the run stream", "[Explored 2, Edited 2, Ran 1]", "answer: Done.", "end"),
            story.sketch(),
        )
        val steps = assertIs<Group>(story.page().items[1]).steps
        assertEquals(
            listOf("Search", "Read", "Said", "Edit", "Edit", "Said", "Command"),
            steps.map { it.kind.name },
        )
        val said = steps[5]
        assertEquals("Both files are changed. Now the tests.", said.subject)
        val box = assertIs<Box.Words>(said.boxes.single())
        assertEquals("Both files are changed.\n\nNow the **tests**.", box.text)
        assertEquals(2, box.blocks.size)
    }

    @Test
    fun `a single step and a lone thought are groups too`() {
        val story =
            Story().apply {
                asks("one")
                runs("ls")
                says("There.")
                asks("two")
                thinks("About it")
                says("Yes.")
            }
        assertEquals(
            listOf("> one", "[Ran 1]", "answer: There.", "end", "> two", "[Thought 1]", "answer: Yes.", "end"),
            story.sketch(),
        )
    }

    @Test
    fun `the answer is all of the last words, and Copy gets them with a line between`() {
        val story =
            Story().apply {
                asks("go")
                says("I look first.")
                runs("ls")
                says("First part. ", id = "a")
                sendsUnknown("odd")
                says("Second part.", id = "b")
            }
        val page = story.page()
        val answers = page.items.filterIsInstance<Said>().filter { it.isAnswer }
        assertEquals(listOf("a", "b"), answers.map { it.id })
        assertEquals(
            "First part.\n\nSecond part.",
            page.items
                .filterIsInstance<TurnEnd>()
                .single()
                .answer,
        )
    }

    @Test
    fun `an agent that names its answers is believed`() {
        val story =
            Story().apply {
                asks("go")
                says("The first half is done.", phase = "partial_answer")
                runs("ls")
                says("All is done.", phase = "final_answer")
                says("I tidy up.", phase = "commentary")
            }
        assertEquals(
            listOf("> go", "answer: The first half is done.", "[Ran 1]", "answer: All is done.", "I tidy up.", "end"),
            story.sketch(),
        )
    }

    @Test
    fun `a turn that ends with work has no answer and no end to copy from`() {
        val story =
            Story().apply {
                val ask = asks("go")
                says("I run the tests.")
                runs("test")
                turn(ask, "cancelled")
            }
        assertEquals(listOf("> go", "I run the tests.", "[Ran 1]", "-- stopped Unknown"), story.sketch())
    }

    @Test
    fun `an answer stays the answer when bookkeeping follows it`() {
        val story =
            Story().apply {
                asks("go")
                runs("pnpm dev")
                says("It runs.")
                background("t1", "pnpm dev", status = Status.Completed)
                warns("claude-background-recovered")
                calls("other", "quiet").also { id -> change<Entry.Call>(id) { it.copy(isQuiet = true) } }
            }
        assertEquals(listOf("> go", "[Ran 1]", "answer: It runs.", "end"), story.sketch())
    }

    @Test
    fun `what the program around the agent says is a step, also after the answer`() {
        val story =
            Story().apply {
                asks("go")
                says("Hook failed.", id = "claude-feedback-1", phase = "commentary")
                runs("a")
                says("Done.")
                says("Hook failed again.", id = "claude-feedback-2", phase = "commentary")
            }
        assertEquals(listOf("> go", "[Ran 1]", "answer: Done.", "[Said 1]", "end"), story.sketch())
    }

    @Test
    fun `a turn that ends at the spending limit or with a wake-up keeps its answer`() {
        for (end in listOf<Story.() -> Unit>(
            { calls("budget_stop", "stop") },
            { says("Continuing after a scheduled wake-up.", id = "wakeup-1", phase = "commentary") },
        )) {
            val story =
                Story().apply {
                    asks("go")
                    says("Done.")
                    end()
                }
            assertEquals(listOf("> go", "answer: Done.", "end"), story.sketch().filterNot { it.startsWith("[") })
        }
    }

    @Test
    fun `news from another chat is no message of the person`() {
        val story =
            Story().apply {
                asks("go")
                says("I wait for the tests.")
                asks("Chat “Tests” finished its turn", id = "note")
                change<Entry.Person>("note") { it.copy(isNote = true) }
                says("They pass.")
            }
        val before = listOf("> go", "answer: I wait for the tests.", "end")
        assertEquals(before + listOf("[Said 1]", "answer: They pass.", "end"), story.sketch())
    }

    @Test
    fun `a failed turn with only a partial report keeps the previous answer for copying`() {
        val story =
            Story().apply {
                asks("start")
                says("Finished.")
                asks("continue", summary = summary("failed", 3_000))
                says("First part.", phase = "partial_answer")
                says("Working on the rest.", phase = "commentary")
                warns("provider_error")
            }
        val items = story.page().items
        assertEquals(listOf("Finished."), items.filterIsInstance<TurnEnd>().map { it.answer })
        assertEquals("First part.", items.filterIsInstance<Said>()[1].text)
    }

    @Test
    fun `only the turn ending the chat keeps its answer across the final notice`() {
        val story =
            Story().apply {
                asks("go", id = "first", summary = summary("failed", 1_000))
                says("I begin.")
                warns("provider_error")
                asks("again", id = "last", summary = summary("failed", 4_000))
                says("Done.")
                warns("expired")
            }

        fun answers() =
            story
                .page()
                .items
                .filterIsInstance<TurnEnd>()
                .map { it.answer }

        assertTrue(answers().isEmpty())
        story.state = LiveState(recoveryTurn = "last", showsInBetween = false)
        assertEquals(listOf("Done."), answers())
        assertEquals(
            listOf("Done."),
            story
                .page()
                .items
                .filterIsInstance<Said>()
                .map { it.text },
        )
        story.state = LiveState()
        assertTrue(answers().isEmpty())
    }

    @Test
    fun `a recovery notice cannot complete commentary or a partial report`() {
        for (phase in listOf("commentary", "partial_answer")) {
            val story =
                Story(LiveState(recoveryTurn = "last")).apply {
                    asks("go")
                    says("Finished.")
                    asks("more", id = "last", summary = summary("failed", 3_000))
                    says("In progress.", phase = phase)
                    warns("expired")
                }
            val ends = story.page().items.filterIsInstance<TurnEnd>()
            assertEquals(listOf("Finished."), ends.map { it.answer })
        }
    }

    @Test
    fun `after a warning the last words are not known to be the answer`() {
        val story =
            Story().apply {
                asks("go")
                says("I begin.")
                warns("provider_error")
            }
        assertEquals(listOf("> go", "I begin."), story.sketch())
    }

    @Test
    fun `what the agent took back, bookkeeping and empty words don't show`() {
        val story =
            Story().apply {
                asks("go")
                says("Never mind", isRetracted = true)
                runs("a")
                says(" \n", id = "blank")
                says("Hook finished.", isQuiet = true)
                runs("b")
                says("Done.")
            }
        assertEquals(listOf("> go", "[Ran 2]", "answer: Done.", "end"), story.sketch())
    }

    @Test
    fun `a message sent while the agent works stands where it was sent, and the turn goes on`() {
        val story =
            Story().apply {
                val ask = asks("start")
                runs("a")
                asks("and also this", joins = ask, summary = null)
                runs("b")
                says("Both are done.")
            }
        assertEquals(
            listOf("> start", "[Ran 1]", "> and also this", "[Ran 1]", "answer: Both are done.", "end"),
            story.sketch(),
        )
        story.state = hidesInBetween
        assertEquals(6, story.sketch().size, "the setting doesn't move it")
    }

    @Test
    fun `a message that joins a turn which is long over begins its own`() {
        val story =
            Story().apply {
                asks("one")
                says("First.")
                asks("two")
                says("Second.")
                asks("late", joins = "ask-one", summary = null)
                says("Third.")
            }
        assertEquals(3, story.sketch().count { it == "end" })
    }

    @Test
    fun `a page that starts in a turn knows its end but doesn't show what began it`() {
        val story =
            Story().apply {
                opening = Entry.Person("far", 5, "long ago", emptyList(), summary("completed", 7, 90_007), null)
                isComplete = false
                runs("a")
                says("Done.")
            }
        assertEquals(listOf("[Ran 1]", "answer: Done.", "end"), story.sketch())
        val end = assertIs<TurnEnd>(story.page().items.last())
        assertEquals(90_000, end.details?.workedFor)
        assertNull(story.page().startedAt)
    }

    @Test
    fun `a page that starts in a running turn is live, also behind a message that joined it`() {
        val story =
            Story().apply {
                opening = Entry.Person("far", 5, "long ago", emptyList(), summary("running", 7), null)
                isComplete = false
                asks("and this", joins = "far", summary = null)
                runs("tests", status = Status.Running)
            }
        assertEquals(listOf("> and this", "Command tests… opens run-tests"), story.sketch())
    }

    @Test
    fun `the start of the chat is known only with all messages`() {
        val story = Story().apply { iosTurn() }
        assertEquals(Story.SECOND, story.page().startedAt)
        story.isComplete = false
        assertNull(story.page().startedAt)
        assertNull(Story().page().startedAt)
    }

    @Test
    fun `messages that nobody can read are one line in their place`() {
        val story =
            Story().apply {
                asks("go")
                runs("a")
                sendsUnknown("x")
                sendsUnknown("y")
                runs("b")
                says("Done.")
                sendsUnknown("z")
            }
        assertEquals(
            listOf("> go", "[Ran 1]", "unreadable", "[Ran 1]", "answer: Done.", "unreadable", "end"),
            story.sketch(),
        )
    }

    @Test
    fun `a message of a person that nobody can read begins a turn`() {
        val story =
            Story().apply {
                asks("one")
                says("First.")
                asks("?", isReadable = false, summary = null)
                says("Second.")
            }
        assertEquals(
            listOf("> one", "answer: First.", "end", "unreadable", "answer: Second.", "end"),
            story.sketch(),
        )
    }

    @Test
    fun `other people's messages carry their name`() {
        val story = Story()
        val mine = story.asks("mine")
        val theirs = story.asks("theirs")
        story.state = LiveState(authors = mapOf(theirs to Author("Maya")))
        val authors =
            story
                .page()
                .items
                .filterIsInstance<Asked>()
                .associate { it.id to it.author?.name }
        assertEquals(mapOf(mine to null, theirs to "Maya"), authors)
    }

    @Test
    fun `only the local id is editable while the writer lookup is pending`() {
        val story = Story()
        val mine = story.asks("Same words", id = "local")
        val theirs = story.asks("Same words", id = "remote")
        val pending = Author(null)
        story.state = LiveState(sentIds = setOf(mine), unknownWriter = pending)
        val asked =
            story
                .page()
                .items
                .filterIsInstance<Asked>()
                .associateBy { it.id }
        assertNull(asked.getValue(mine).author)
        assertTrue(asked.getValue(mine).canChange)
        assertEquals(pending, asked.getValue(theirs).author)
        assertFalse(asked.getValue(theirs).canChange)

        val unknown = Author("Unknown sender", withoutReceipt = true)
        story.state = story.state.copy(authors = mapOf(mine to unknown, theirs to unknown))
        assertTrue(story.page().asked(mine)!!.canChange)
        assertFalse(story.page().asked(theirs)!!.canChange)

        val colleague = Author("Maya")
        story.state = story.state.copy(authors = mapOf(theirs to colleague))
        assertEquals(colleague, story.page().asked(theirs)?.author)
    }

    @Test
    fun `a message from another chat carries the title of that`() {
        val story = Story()

        fun told(
            by: String,
            text: String,
        ) = story.asks(text).also { id -> story.change<Entry.Person>(id) { it.copy(from = by) } }
        val named = told(by = "Tests", "one")
        val nameless = told(by = " ", "two")
        // Whoever that chat belongs to.
        story.state = LiveState(authors = mapOf(named to Author("Maya")))
        val asked = story.page().items.filterIsInstance<Asked>()
        assertEquals(mapOf(named to "Tests", nameless to null), asked.associate { it.id to it.author?.name })
        assertEquals(listOf(false, false), asked.map { it.canChange })
    }

    @Test
    fun `what Zeros sent and what joined a turn can't be changed`() {
        val story =
            Story().apply {
                val first = asks("go")
                asks("and that", joins = first)
                asks("Create a PR")
                change<Entry.Person>("ask-Create a PR") { it.copy(action = "create-pr") }
            }
        val asked = story.page().items.filterIsInstance<Asked>()
        assertEquals(
            mapOf("go" to true, "and that" to false, "Create a PR" to false),
            asked.associate { it.text to it.canChange },
        )
    }

    @Test
    fun `an empty chat is an empty page`() {
        assertTrue(Story().page().items.isEmpty())
        assertFalse(Story(LiveState(isWorking = false)).page().items.any())
    }
}
