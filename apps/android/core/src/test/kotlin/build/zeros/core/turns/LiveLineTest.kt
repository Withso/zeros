package build.zeros.core.turns

import build.zeros.core.turns.Entry.Call.Status
import build.zeros.core.turns.Story.Companion.SECOND
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The last line of a chat while the agent works. */
class LiveLineTest {
    private fun live(
        state: LiveState = LiveState(isWorking = true),
        messages: Story.() -> Unit = {},
    ) = Story(state).apply {
        asks("go", summary = Story.summary("running", SECOND))
        messages()
    }

    private val Story.line get() = assertIs<Working>(page().items.last())

    @Test
    fun `the agent thinks from the moment the turn began`() {
        val story = live()
        assertEquals(listOf("> go", "Thinking…"), story.sketch())
        assertEquals(SECOND, story.line.since)
    }

    @Test
    fun `the step that runs is the line, and its group comes with the next message`() {
        val story =
            live {
                reads("a.kt")
                runs("test", status = Status.Running)
            }
        assertEquals(listOf("> go", "Command test… opens read-a.kt"), story.sketch())
        assertEquals(
            story
                .page()
                .group("read-a.kt")
                ?.steps
                ?.last()
                ?.startedAt,
            story.line.since,
        )

        story.ends("run-test")
        assertEquals(listOf("> go", "Thinking… opens read-a.kt"), story.sketch())
        assertEquals(story.clock, story.line.since)

        story.says("The tests pass.", id = "said")
        assertEquals(
            listOf("> go", "[Explored 1, Ran 1]", "The tests pass.…", "Writing…"),
            story.sketch(),
        )
        story.runs("lint", status = Status.Running)
        assertEquals(
            listOf("> go", "[Explored 1, Ran 1]", "The tests pass.", "Command lint… opens run-lint"),
            story.sketch(),
        )
    }

    @Test
    fun `of several steps the newest is the line`() {
        val story =
            live {
                runs("a", status = Status.Running)
                runs("b", status = Status.Running)
            }
        assertEquals("Command b… opens run-a", story.sketch().last())
        story.ends("run-b")
        assertEquals("Command a… opens run-a", story.sketch().last())
    }

    @Test
    fun `a thought is only Thinking, and a tap shows it`() {
        val story =
            live {
                runs("a")
                thinks("About the easing")
            }
        assertEquals("Thinking… opens run-a", story.sketch().last())
        assertEquals(3 * SECOND, story.line.since, "since the command was over")
        val steps = assertNotNull(story.page().group("run-a")).steps
        assertEquals(Step.State.Running, steps.last().state)
        story.runs("b")
        assertEquals(Step.State.Done, assertNotNull(story.page().group("run-a")).steps[1].state)
    }

    @Test
    fun `while the chat makes room nothing else is said, and then a thin line stays`() {
        val story =
            live {
                runs("a")
                compacts(Status.Running)
            }
        assertEquals(listOf("> go", "[Ran 1]", "MakingRoom…"), story.sketch())
        assertEquals(4 * SECOND, story.line.since)
        story.ends("compact")
        assertEquals(listOf("> go", "[Ran 1]", "-- MadeRoom", "Thinking…"), story.sketch())
    }

    @Test
    fun `while the person is asked there is no line, and what waits stands in its card`() {
        val story =
            live(LiveState(isWorking = true, isAskingPerson = true)) {
                reads("a.kt")
                calls("question", "which", status = Status.Running)
            }
        assertEquals(listOf("> go", "[Explored 1]"), story.sketch())
        assertEquals(
            1,
            story
                .page()
                .group("read-a.kt")
                ?.steps
                ?.size,
        )
        story.ends("which")
        story.state = LiveState(isWorking = true)
        assertEquals(listOf("> go", "Thinking… opens read-a.kt"), story.sketch())
        assertEquals(
            2,
            story
                .page()
                .group("read-a.kt")
                ?.steps
                ?.size,
        )
    }

    @Test
    fun `a command that waits for permission isn't told as if it ran`() {
        val story = live(LiveState(isWorking = true, isAskingPerson = true)) { runs("merge", status = Status.Running) }
        assertEquals(listOf("> go"), story.sketch())
        story.state = LiveState(isWorking = true)
        assertEquals(listOf("> go", "Command merge… opens run-merge"), story.sketch())
    }

    @Test
    fun `the agent waits for helpers only when nothing else runs`() {
        val story =
            live {
                sends("Speed")
                sends("Wording")
                sends("Rows", status = Status.Failed)
                runs("test", status = Status.Running)
            }
        assertEquals("Command test… opens run-test", story.sketch().last())
        story.ends("run-test")
        assertEquals("WaitingForHelpers(count=2)… opens run-test", story.sketch().last())
        assertEquals(story.clock, story.line.since)
        story.ends("help-Speed")
        story.ends("help-Wording")
        assertEquals("Thinking… opens run-test", story.sketch().last())
    }

    @Test
    fun `a step in which the agent only waits for its helpers is told as that`() {
        val sleep = Story.fields("command" to "sleep 60")
        val story =
            live {
                sends("Speed")
                calls("execute", "wait", sleep, Status.Running)
            }
        val waits =
            story
                .page()
                .group("wait")
                ?.steps
                ?.single()
                ?.kind == Step.Kind.Wait
        assertTrue(waits)
        assertEquals("WaitingForHelpers(count=1)… opens wait", story.sketch().last())
        story.ends("help-Speed")
        assertEquals("Wait 60… opens wait", story.sketch().last())
    }

    @Test
    fun `the time of waiting begins with the helpers`() {
        val story =
            live {
                says("I'll send out two.")
                sends("Speed")
                sends("Wording")
                sends("Rows", status = Status.Failed)
            }
        assertEquals("WaitingForHelpers(count=2)…", story.sketch().last())
        assertEquals(3 * SECOND, story.line.since)
    }

    @Test
    fun `the agent waits for tasks only if the live state says so`() {
        val watch = LiveTask("t1", "Watching the CI run", "local_bash", "gh run watch", 5)
        val story =
            live(LiveState(isWorking = true, background = LiveBackground(listOf(watch)))) {
                runs("gh run watch")
                says("I wait for the CI.")
            }
        assertEquals("Writing…", story.sketch().last())
        story.state = story.state.copy(background = LiveBackground(listOf(watch), isAwaited = true))
        assertEquals(
            listOf("> go", "[Ran 1]", "I wait for the CI.", "WaitingForTasks…"),
            story.sketch(),
        )
        story.state = story.state.copy(background = LiveBackground(emptyList(), isAwaited = true))
        assertEquals("Writing…", story.sketch().last(), "nothing is there to wait for")
    }

    @Test
    fun `if nobody knows whether the agent works, the turn says it`() {
        val story = live(LiveState()) { runs("a") }
        assertEquals("Thinking… opens run-a", story.sketch().last())
        story.turn("ask-go", "failed")
        assertEquals(listOf("> go", "[Ran 1]"), story.sketch())
    }

    @Test
    fun `an agent that has stopped works no more, whatever the turn says`() {
        val story =
            live(LiveState(isWorking = false)) {
                runs("a", status = Status.Running)
                says("Done.")
            }
        assertEquals(listOf("> go", "[Ran 1]", "answer: Done.", "end"), story.sketch())
        assertNull(assertIs<TurnEnd>(story.page().items.last()).details)
    }

    @Test
    fun `when the agent begins again after an answer, the answer stays until something new comes`() {
        val story =
            live {
                says("Done.")
                turn("ask-go", "completed")
            }
        assertEquals(listOf("> go", "answer: Done.", "end", "Thinking…"), story.sketch())
        assertNull(story.line.since, "nobody said when it began")
        story.runs("report")
        assertEquals(listOf("> go", "Done.", "Thinking… opens run-report"), story.sketch())
        story.asks("next", summary = Story.summary("running", story.clock))
        assertEquals("Thinking…", story.sketch().last())
    }

    @Test
    fun `room made after the answer leaves the answer as it is`() {
        val story =
            live {
                says("Done.")
                turn("ask-go", "completed")
                compacts(Status.Running, trigger = "manual")
            }
        assertEquals(listOf("> go", "answer: Done.", "end", "MakingRoom…"), story.sketch())
        story.state = LiveState(isWorking = false)
        story.ends("compact")
        assertEquals(listOf("> go", "answer: Done.", "end", "-- MadeRoom"), story.sketch())
    }

    @Test
    fun `without messages in between the newest words stay until something follows them`() {
        val story =
            live(LiveState(isWorking = true, showsInBetween = false)) {
                runs("a")
                says("Now the tests.", id = "said")
            }
        assertEquals(listOf("> go", "[Ran 1]", "Now the tests.…", "Writing…"), story.sketch())
        story.runs("test", status = Status.Running)
        assertEquals(listOf("> go", "Command test… opens run-a"), story.sketch())
        story.says("Nothing is broken.", phase = "commentary")
        story.ends("run-test")
        assertEquals(listOf("> go", "Thinking… opens run-a"), story.sketch(), "these say that they aren't the answer")
    }
}
