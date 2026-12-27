package build.zeros.core.turns

import build.zeros.core.turns.Entry.Call.Status
import build.zeros.core.turns.Story.Companion.fields
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class HelpersTest {
    private fun live(messages: Story.() -> Unit) =
        Story().apply {
            asks("go", summary = Story.summary("running", 1))
            messages()
        }

    private fun Story.helper(task: String) = assertNotNull(page().helper("help-$task"))

    private val Helper.sketch get() = items.map { it.sketch() }

    @Test
    fun `helpers that were sent out together stand in one card, never in a group`() {
        val story =
            live {
                runs("a")
                sends("Correctness", Status.Completed, report = "No problems found")
                sends("Speed")
                says("Two more.")
                sends("Wording", Status.Failed, report = "Couldn't find the folder")
                runs("b", status = Status.Running)
            }
        assertEquals(
            listOf(
                "> go",
                "[Ran 1]",
                "helpers: Correctness Done, Speed Running",
                "Two more.",
                "helpers: Wording Failed",
                "Command b… opens run-b",
            ),
            story.sketch(),
        )
        assertEquals("help-Correctness", assertIs<Helpers>(story.page().items[2]).id)
    }

    @Test
    fun `bookkeeping between two helpers doesn't part them, a step does`() {
        val story =
            live {
                sends("One", agentId = "agent-1")
                background("agent-1", type = "local_agent")
                sends("Two")
                runs("a")
                sends("Three")
            }
        assertEquals(
            listOf("helpers: One Running, Two Running", "[Ran 1]", "helpers: Three Running"),
            story.sketch().subList(1, 4),
        )
    }

    @Test
    fun `a helper has a feed of its own with a live line, and nothing of it is in the chat`() {
        val story =
            live {
                sends("Rows")
                reads("Home.kt", parent = "call-help-Rows")
                says("Both are 16 high.", parent = "call-help-Rows")
                runs("test", status = Status.Running)
                reads("Sizes.kt", status = Status.Running, parent = "call-help-Rows")
            }
        assertEquals(listOf("> go", "helpers: Rows Running", "Command test… opens run-test"), story.sketch())
        val helper = story.helper("Rows")
        assertEquals("Please: Rows", helper.task)
        assertEquals(
            listOf("[Explored 1]", "Both are 16 high.", "Read Sizes.kt… opens read-Sizes.kt"),
            helper.sketch,
        )
        assertEquals("Read Sizes.kt", assertIs<Helper.Line.Doing>(helper.line).now.sketch())
        assertEquals("[Explored 1…]", story.page().group("read-Sizes.kt")?.sketch())
        assertEquals("[Explored 1]", story.page().group("read-Home.kt")?.sketch())
        assertNull(helper.endedAt)
    }

    @Test
    fun `a helper that has just begun thinks`() {
        val helper = live { sends("Rows") }.helper("Rows")
        assertEquals(Helper.Line.Doing(Now.Thinking), helper.line)
        assertEquals(helper.startedAt, assertIs<Working>(helper.items.single()).since)
    }

    @Test
    fun `a helper that is done says the first line of its report without its marks`() {
        val story =
            live {
                sends("Rows")
                runs("ls", parent = "call-help-Rows")
                says("**No** problems found\n\nThe rest is fine.", id = "own", parent = "call-help-Rows")
                ends("help-Rows", report = "**No** problems found\n\nThe rest is fine.")
                sends("Speed", Status.Completed, report = "Fast enough")
            }
        val rows = story.helper("Rows")
        assertEquals(Helper.Line.Said("No problems found"), rows.line)
        assertEquals(listOf("[Ran 1]", "answer: **No** problems found\n\nThe rest is fine."), rows.sketch)
        assertEquals(story.clock - 2 * Story.SECOND, rows.endedAt)
        assertEquals(listOf("answer: Fast enough"), story.helper("Speed").sketch, "a report stands there once")
    }

    @Test
    fun `a helper that failed says why`() {
        val story =
            live {
                val id = sends("Rows")
                ends(id, Status.Failed, output = fields("message" to "Couldn't find the folder"))
                sends("Silent", Status.Failed)
            }
        assertEquals(Helper.Line.Said("Couldn't find the folder"), story.helper("Rows").line)
        assertEquals(Step.State.Failed, story.helper("Rows").state)
        assertNull(story.helper("Silent").line)
    }

    @Test
    fun `that a helper began is no report`() {
        val text = "Async agent launched successfully.\nagentId: 7"
        val story = live { sends("Rows", Status.Completed, report = text) }
        assertNull(story.helper("Rows").line)
        assertTrue(story.helper("Rows").items.isEmpty())
    }

    @Test
    fun `a helper that somebody stopped didn't fail`() {
        val story =
            live {
                val id = sends("Rows")
                ends(id, Status.Failed, output = fields("status" to "interrupted", "message" to "Agent interrupted."))
            }
        assertEquals(Step.State.Stopped, story.helper("Rows").state)
    }

    @Test
    fun `a helper that goes on after the answer is in the background`() {
        val story =
            live {
                sends("Speed")
                sends("Rows", Status.Completed)
                says("I'll tell you what they find.")
            }
        assertTrue(story.page().background.isEmpty)
        story.turn("ask-go", "completed")
        val background = story.page().background.helpers
        assertEquals(listOf("help-Speed"), background.map { it.id })
        assertTrue(background.single().isInBackground)
        assertEquals("helpers: Rows Done", story.sketch()[1], "it stands above the message field instead")

        story.asks("next", summary = Story.summary("running", 1))
        assertEquals("Thinking…", story.sketch().last(), "the new turn doesn't wait for it")
        assertEquals(
            1,
            story
                .page()
                .background.helpers.size,
        )
        story.ends("help-Speed", report = "Fast enough")
        assertTrue(story.page().background.isEmpty)
        assertEquals("helpers: Speed Done, Rows Done", story.sketch()[1])
    }

    @Test
    fun `helpers in the background leave no gap between the steps`() {
        val story =
            live {
                reads("Home.kt")
                sends("Speed")
                reads("Sizes.kt")
                says("I'll tell you what it finds.")
            }
        assertEquals(listOf("[Explored 1]", "helpers: Speed Running", "[Explored 1]"), story.sketch().subList(1, 4))
        story.turn("ask-go", "completed")
        assertEquals(listOf("> go", "[Explored 2]", "answer: I'll tell you what it finds.", "end"), story.sketch())
    }

    @Test
    fun `a helper that outlives the one that sent it stays with that one`() {
        val story =
            live {
                sends("Outer")
                sends("Inner", parent = "call-help-Outer")
                ends("help-Outer", report = "Done so far")
                says("Go on.")
                turn("ask-go", "completed")
            }
        assertEquals("helpers: Outer Done", story.sketch()[1])
        assertEquals("helpers: Inner Running", story.helper("Outer").sketch.first())
        assertTrue(story.page().background.isEmpty)
    }

    @Test
    fun `words before a helper are not the answer`() {
        val story =
            live {
                says("I'll let a helper look.")
                sends("Speed", Status.Completed)
                turn("ask-go", "completed")
            }
        assertEquals(listOf("> go", "I'll let a helper look.", "helpers: Speed Done"), story.sketch())
    }

    @Test
    fun `a helper stops with the agent that was stopped`() {
        val story =
            live {
                sends("Speed")
                runs("ls", status = Status.Running, parent = "call-help-Speed")
                turn("ask-go", "cancelled")
            }
        assertEquals(listOf("> go", "helpers: Speed Stopped", "-- stopped Unknown"), story.sketch())
        assertEquals(listOf("[Ran 1]"), story.helper("Speed").sketch)
        assertTrue(story.page().background.isEmpty)
    }

    @Test
    fun `the live state knows better than an old message whether a helper works`() {
        val story =
            live {
                sends("Speed", agentId = "agent-1")
                says("Go on.")
                turn("ask-go", "completed")
            }
        story.state = LiveState(background = LiveBackground(emptyList()))
        assertEquals(Step.State.Stopped, story.helper("Speed").state)
        assertTrue(story.page().background.isEmpty)
        val task = LiveTask("agent-1", "Speed", "local_agent", null, 1)
        story.state = LiveState(background = LiveBackground(listOf(task)))
        assertEquals(Step.State.Running, story.helper("Speed").state)
        assertTrue(
            story
                .page()
                .background.tasks
                .isEmpty(),
            "it isn't shown twice",
        )
    }

    @Test
    fun `a helper of Codex goes on until the agent is gone`() {
        val story =
            live {
                sends("Speed")
                says("Go on.")
                turn("ask-go", "completed")
            }
        story.state = LiveState(background = LiveBackground(emptyList()))
        assertEquals(Step.State.Running, story.helper("Speed").state, "Codex says nothing of its helpers")
        story.state = LiveState(background = LiveBackground(emptyList()), isGone = true)
        assertEquals(Step.State.Stopped, story.helper("Speed").state)
        assertTrue(story.page().background.isEmpty)
    }

    @Test
    fun `an agent that waits for its helpers in the background says how many`() {
        val story =
            live {
                sends("Speed", agentId = "agent-1")
                sends("Rows", agentId = "agent-2")
                says("I wait for them.")
            }
        val tasks = listOf("agent-1", "agent-2").map { LiveTask(it, it, "local_agent", null, 1) }
        story.state = LiveState(isWorking = true, background = LiveBackground(tasks, isAwaited = true))
        assertEquals("WaitingForHelpers(count=2)…", story.sketch().last())
    }

    @Test
    fun `helpers of a helper stand in its own feed`() {
        val story =
            live {
                sends("Outer")
                sends("Inner", parent = "call-help-Outer")
                runs("ls", status = Status.Running, parent = "call-help-Inner")
            }
        assertEquals(listOf("> go", "helpers: Outer Running", "WaitingForHelpers(count=1)…"), story.sketch())
        assertEquals("helpers: Inner Running", story.helper("Outer").sketch.first())
        assertEquals("Command ls… opens run-ls", story.helper("Inner").sketch.single())
        assertNotNull(story.page().group("run-ls"))
    }

    @Test
    fun `messages of helpers that name each other or themselves do no harm`() {
        val story =
            live {
                sends("Self", parent = "call-help-Self")
                sends("A", parent = "call-help-B")
                sends("B", parent = "call-help-A")
                sends("Deep 0")
                repeat(100) { sends("Deep ${it + 1}", parent = "call-help-Deep $it") }
            }
        assertEquals("helpers: Self Running, Deep 0 Running", story.sketch()[1])
    }

    @Test
    fun `a helper that says it is its own parent has no second feed`() {
        val story =
            live {
                sends("Outer")
                val inner = sends("Inner", parent = "call-help-Outer")
                change<Entry.Call>(inner) { it.copy(callId = "call-help-Outer") }
            }
        assertEquals("helpers: Inner Running", story.helper("Outer").sketch.first())
        assertEquals(listOf("Thinking…"), story.helper("Inner").sketch)
    }

    @Test
    fun `what a helper did stays in the chat if the helper itself isn't here`() {
        val story =
            Story().apply {
                isComplete = false
                reads("a.kt", parent = "far")
            }
        assertEquals(listOf("[Explored 1]"), story.sketch())
    }

    @Test
    fun `the name of a helper is what it is for`() {
        fun name(
            title: String,
            vararg input: Pair<String, String?>,
        ): String? {
            val story =
                live {
                    calls("subagent", "help", fields(*input), title = title)
                }
            return story.page().helper("help")?.name
        }
        assertEquals("Check the rows", name("Agent", "description" to "Check\nthe rows", "prompt" to "Long"))
        assertEquals("Long", name("Agent", "prompt" to "Long"))
        assertEquals("Check the rows", name("spawnAgent", "agentPath" to "/root/check_the_rows"))
        assertEquals("Look at Home", name("Look at Home"))
        assertEquals("Agent", name("Agent"))
    }

    @Test
    fun `a helper shows only when somebody knows what it is for`() {
        val story = live { calls("subagent", "help", status = Status.Running, title = "Agent") }
        assertEquals(listOf("> go", "Thinking…"), story.sketch())
        assertFalse(story.page().items.any { it is Helpers })
        story.change<Entry.Call>("help") { it.copy(input = fields("description" to "Rows")) }
        assertEquals("helpers: Rows Running", story.sketch()[1])
    }
}
