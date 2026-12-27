package build.zeros.core.turns

import build.zeros.core.turns.Entry.Call.Status
import build.zeros.core.turns.Story.Companion.fields
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs

/** What the line of a group says. */
class GroupsTest {
    private fun group(steps: Story.() -> Unit): Group {
        val story = Story()
        story.asks("go")
        story.steps()
        return assertIs<Group>(story.page().items[1])
    }

    private fun counts(steps: Story.() -> Unit): String = group(steps).sketch()

    @Test
    fun `things count in the order in which they came first`() {
        val counts =
            counts {
                runs("ls")
                reads("a.kt")
                edits("a.kt")
                runs("test")
            }
        assertEquals("[Ran 2, Explored 1, Edited 1]", counts)
    }

    @Test
    fun `files count once, searches, listings and pages each time`() {
        val counts =
            counts {
                reads("src/a.kt", id = "1")
                reads("src/a.kt", id = "2")
                reads("test/a.kt", id = "3")
                calls("search", "4", fields("pattern" to "x"))
                calls("search", "5", fields("pattern" to "x"))
                calls("fetch", "6", fields("url" to "https://example.com"))
            }
        assertEquals("[Explored 5]", counts)
    }

    @Test
    fun `two edits of one file are two steps but one file`() {
        val group =
            group {
                edits("a.kt", id = "1", mergeKey = "edit:a.kt")
                runs("lint", status = Status.Failed)
                edits("a.kt", id = "2", mergeKey = "edit:a.kt")
                runs("lint", id = "again")
            }
        assertEquals("[Edited 1, Ran 2] 1 failed", group.sketch())
        assertEquals(listOf("1", "run-lint", "2", "again"), group.steps.map { it.id })
    }

    @Test
    fun `every tool and unknown step is something used`() {
        val counts =
            counts {
                calls("mcp", "1", title = "Created an issue")
                calls("skill", "2", fields("skill" to "zeros-ui"))
                calls("brand-new", "3", title = "Did something")
                calls("web_search", "4", fields("query" to "easing"))
            }
        assertEquals("[Used 3, Searched 1]", counts)
    }

    @Test
    fun `tasks, questions and thoughts count only if there is nothing else`() {
        val aside: Story.() -> Unit = {
            thinks("Hm")
            calls("other", "tasks", JsonObject(mapOf("todos" to JsonArray(listOf(fields("content" to "Look"))))))
            calls("question", "question", fields("question" to "Which one?"))
        }
        assertEquals("[Used 2]", counts(aside))
        assertEquals(
            "[Ran 1]",
            counts {
                aside()
                runs("ls")
            },
        )
        assertEquals("[Thought 2]", counts { listOf("Hm", "Aha").forEach(::thinks) })
    }

    @Test
    fun `messages count only if there is nothing else`() {
        val story =
            Story(LiveState(showsInBetween = false)).apply {
                asks("go")
                says("One.", phase = "commentary")
                thinks("Hm")
                says("Two.", phase = "commentary")
                says("Done.", phase = "final_answer")
            }
        assertEquals(listOf("> go", "[Said 2]", "answer: Done.", "end"), story.sketch())
    }

    @Test
    fun `only the activity that still runs is not over`() {
        val story =
            Story().apply {
                asks("go", summary = Story.summary("running", 1))
                reads("a.kt")
                runs("ls")
                runs("test", status = Status.Running)
            }
        assertEquals("[Explored 1, Ran 2…]", story.page().group("read-a.kt")?.sketch())
        story.turn("ask-go", "cancelled")
        assertEquals("[Explored 1, Ran 2]", story.sketch().last())
    }

    @Test
    fun `a change of the task list shows the list as it was then, from all the changes before it`() {
        val story = Story()

        fun progress(id: String) =
            assertIs<Step.Result.Progress>(
                story
                    .page()
                    .group("a")
                    ?.steps
                    ?.first { it.id == id }
                    ?.result,
            ).of
        story.isComplete = false
        story.asks("go")
        story.runs("ls", id = "a")
        story.calls("task_create", "second", fields("subject" to "Test"))
        assertEquals(1, progress("second"))
        story.calls("task_create", "third", fields("subject" to "Ship"))
        assertEquals(listOf(1, 2), listOf("second", "third").map(::progress))

        story.asks("before")
        story.calls("task_create", "first", fields("subject" to "Look"))
        story.entries.addAll(0, story.entries.takeLast(2).also { story.entries.removeAll(it) })
        assertEquals(listOf(2, 3), listOf("second", "third").map(::progress))
    }
}
