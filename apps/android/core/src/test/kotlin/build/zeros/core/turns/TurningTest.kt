package build.zeros.core.turns

import build.zeros.core.asks.ViewerAsk
import build.zeros.core.turns.Entry.Call.Status
import build.zeros.core.turns.Story.Companion.fields
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals

/** The thin lines at the places where something changed for the whole chat. */
class TurningTest {
    private fun Story.switchesTo(
        model: String?,
        agent: String = "claude",
        isOtherAgent: Boolean = false,
        id: String = "switch",
    ) = calls(
        "harness_switch",
        id,
        JsonObject(
            fields("toAgentId" to agent, "toModel" to model) + ("harnessChanged" to JsonPrimitive(isOtherAgent)),
        ),
    )

    private fun line(change: Story.() -> Unit): List<String> = Story().apply(change).sketch()

    @Test
    fun `only real changes between known runs get a line and an explicit switch already counts`() {
        val opus = Story.summary("completed", 1)
        val sonnet = opus.copy(model = "claude-sonnet-5-6")
        val codex = opus.copy(agent = "codex", model = "gpt-6")
        val story =
            Story().apply {
                asks("first", summary = opus)
                says("First answer")
                asks("no answer", summary = sonnet.copy(status = "failed"))
                asks("same", summary = opus.copy(model = "claude-opus-5-6", effort = "low"))
                says("Same model")
                asks("model", summary = sonnet)
                asks("steer", joins = "ask-model", summary = opus)
                says("Answer after steering")
                asks("agent", summary = codex)
                says("Codex answer")
                asks("unknown", summary = null)
                says("Unknown model")
                asks("again", summary = opus)
                says("Back to Opus")
                switchesTo(sonnet.model)
                asks("explicit", summary = sonnet)
                says("After the explicit switch")
            }
        assertEquals(
            listOf(
                Turning.Change.ToModel("Sonnet 5.6"),
                Turning.Change.ToAgent("Codex"),
                Turning.Change.ToModel("Sonnet 5.6"),
            ),
            story
                .page()
                .items
                .filterIsInstance<Turning>()
                .map { it.what },
        )
    }

    @Test
    fun `a viewer can read a pending review without it becoming the latest answer`() {
        val plan = ViewerAsk.Review("review", "Proposed changes")
        for (isTool in listOf(true, false)) {
            val story =
                Story(LiveState(viewerPlan = plan)).apply {
                    asks("first")
                    says("Finished.")
                    asks("next")
                    if (isTool) calls("switch_mode", plan.id, status = Status.Running) else says(plan.text, plan.id)
                }
            val items = story.page().items
            assertEquals(plan.text, items.filterIsInstance<Said>().last().text)
            assertEquals(listOf("Finished."), items.filterIsInstance<TurnEnd>().map { it.answer })
        }
    }

    @Test
    fun `an interim plan during work keeps the previous answer last`() {
        val story =
            Story().apply {
                asks("earlier")
                says("Finished.")
                asks("plan", summary = Story.summary("running", 3))
                says("Proposed steps.")
                decides("Look")
            }
        val items = story.page().items
        assertEquals(listOf("Finished."), items.filterIsInstance<TurnEnd>().map { it.answer })
        assertEquals("Proposed steps.", items.filterIsInstance<Said>().last().text)
    }

    @Test
    fun `loading older steps keeps the group that already shows files`() {
        val story =
            Story().apply {
                asks("change it", id = "turn", hasChanges = true)
                reads("first.kt")
                says("Done.")
            }
        val opening = story.entries.removeAt(0) as Entry.Person
        val step = story.entries.removeAt(0)
        story.opening = opening
        story.isComplete = false
        val group =
            story
                .page()
                .items
                .filterIsInstance<Group>()
                .single()
        assertEquals("turn", group.changedTurn)
        assertEquals(emptyList(), group.steps)
        story.entries.addAll(0, listOf(opening, step))
        story.opening = null
        story.isComplete = true
        val full = story.page()
        assertEquals(
            group.id,
            full.items
                .filterIsInstance<Group>()
                .single()
                .id,
        )
        assertEquals(1, full.group(group.id)?.steps?.size)
        assertEquals("turn", full.group(step.id)?.changedTurn)
    }

    @Test
    fun `what the agent said to its plan has no buttons of its own`() {
        val story =
            Story().apply {
                asks("plan it first")
                says(" The plan has four steps. ")
                decides("Four steps")
                says("All four steps are done.")
            }
        val ends = story.page().items.filterIsInstance<TurnEnd>()
        assertEquals("All four steps are done.", ends.single().answer)
    }

    @Test
    fun `a plan alone has no answer buttons`() =
        assertEquals(
            listOf("> plan it", "Four steps.", "plan Look: Yes"),
            line {
                asks("plan it")
                says("Four steps.")
                decides("Look")
            },
        )

    @Test
    fun `a turn says that files changed, also one without an answer`() {
        val story =
            Story().apply {
                asks("change it", id = "first", hasChanges = true)
                says("Done.")
                asks("and that", id = "second", hasChanges = true)
                edits("a.kt")
                asks("thanks", id = "third")
                says("You are welcome.")
            }
        val ends = story.page().items.filterIsInstance<TurnEnd>()
        assertEquals(listOf("first", "second", "third"), ends.map { it.turn })
        assertEquals(listOf(true, true, false), ends.map { it.hasChanges })
        assertEquals(listOf("Done.", "", "You are welcome."), ends.map { it.answer })
    }

    @Test
    fun `nobody knows what a turn changes while it runs`() {
        val story = Story(LiveState(isWorking = true)).apply { asks("change it", summary = null, hasChanges = true) }
        assertEquals(emptyList(), story.page().items.filterIsInstance<TurnEnd>())
    }

    @Test
    fun `a stopped or failed turn keeps its files without a final answer`() {
        for (status in listOf("cancelled", "failed", "running")) {
            val story =
                Story(LiveState(isWorking = false)).apply {
                    asks("edit", summary = Story.summary(status, 1), hasChanges = true)
                }
            val groups = story.page().items.filterIsInstance<Group>()
            if (status == "running") {
                assertEquals(emptyList(), groups)
            } else {
                assertEquals("ask-edit", groups.single().changedTurn)
            }
        }
    }

    @Test
    fun `a pull request that was merged stands where it happened`() {
        val story =
            Story().apply {
                asks("one")
                says("Done.")
            }
        val merge = Merge(412, at = story.clock + 1)
        story.state = LiveState(merges = listOf(merge, Merge(411, at = 1)))
        val merged = "-- Merged(number=412)"
        assertEquals(listOf("> one", "answer: Done.", "end", merged), story.sketch(), "411 is older than the chat")

        story.asks("two")
        story.says("Hi.")
        val both = listOf("> one", "answer: Done.", "end", merged, "> two", "answer: Hi.", "end")
        assertEquals(both, story.sketch())
    }

    /** The row as the server writes it. */
    private fun Story.hearsOfWork(
        vararg chats: String,
        hasChanges: Boolean = false,
    ) {
        val report = "[Zeros] Work you handed on is over:" + chats.joinToString("") { "\\n- $it: completed" }
        val row =
            """
            {"id":"over","kind":"text","role":"user","createdAt":1,"text":"Chat finished","retryText":"$report",
             "autoAction":"handover-result"}
            """
        val id = asks("over", id = "over", hasChanges = hasChanges)
        val saved = entryOf(SavedRows.message(row, id)) as Entry.Person
        change<Entry.Person>(id) { saved.copy(at = it.at, summary = it.summary) }
    }

    @Test
    fun `a chat that finished its work is a line that begins a turn`() {
        val story =
            Story().apply {
                asks("give it to two others")
                says("I wait for both.")
                hearsOfWork("cloud:one", "cloud:two")
                reads("a.kt")
                says("Both are done.")
            }
        assertEquals(
            listOf(
                "> give it to two others",
                "answer: I wait for both.",
                "end",
                "-- ChatFinished",
                "[Explored 1]",
                "answer: Both are done.",
                "end",
            ),
            story.sketch(),
        )
        val ends = story.page().items.filterIsInstance<TurnEnd>()
        assertEquals(listOf("ask-give it to two others", "over"), ends.map { it.turn })
    }

    @Test
    fun `the end of a turn that such a line began stands below it`() =
        assertEquals(
            listOf("-- ChatFinished", "[]", "end", "-- ToMode(mode=Plan)"),
            line {
                hearsOfWork("cloud:one", hasChanges = true)
                agentSwitches("plan")
            },
        )

    @Test
    fun `a chat whose mode, plan and model changed says so between the turns`() {
        val story =
            Story().apply {
                asks("plan it first")
                agentSwitches("plan")
                reads("a.kt")
                says("The plan has four steps.")
                decides("Look")
                agentSwitches("bypassPermissions")
                edits("a.kt")
                says("All four steps are done.")
                switchesTo("claude-sonnet-5-6[1m]")
                asks("write the note")
                says("Here it is.")
            }
        assertEquals(
            listOf(
                "> plan it first",
                "-- ToMode(mode=Plan)",
                "[Explored 1]",
                "The plan has four steps.",
                "plan Look: Yes",
                "-- ToMode(mode=FullAccess)",
                "[Edited 1]",
                "answer: All four steps are done.",
                "end",
                "-- ToModel(name=Sonnet 5.6)",
                "> write the note",
                "answer: Here it is.",
                "end",
            ),
            story.sketch(),
        )
    }

    @Test
    fun `room that was made stands after the end of a turn, or between two groups`() {
        val story =
            Story().apply {
                asks("one")
                runs("a")
                compacts(Status.Completed)
                runs("b")
                says("Done.")
                compacts(Status.Completed, trigger = "manual", id = "by-hand")
                asks("two")
            }
        assertEquals(
            listOf("> one", "[Ran 1]", "-- MadeRoom", "[Ran 1]", "answer: Done.", "end", "-- MadeRoom", "> two"),
            story.sketch(),
        )
    }

    @Test
    fun `without messages in between a turn stays one group when the agent makes room for itself`() {
        val story =
            Story(LiveState(showsInBetween = false)).apply {
                asks("one")
                runs("a")
                compacts(Status.Completed)
                runs("b")
                says("Done.")
                compacts(Status.Completed, id = "later")
            }
        assertEquals(listOf("> one", "[Ran 2]", "answer: Done.", "end", "-- MadeRoom"), story.sketch())
    }

    @Test
    fun `room that couldn't be made is a failed step, or the card's business if the person asked for it`() {
        assertEquals(listOf("[Used 1] 1 failed"), line { compacts(Status.Failed) })
        assertEquals(emptyList(), line { compacts(Status.Failed, trigger = "manual") })
    }

    @Test
    fun `a completed plan without a separate decision can still be opened`() {
        val story =
            Story().apply {
                calls("switch_mode", "plan", fields("plan" to "1. Look"))
                agentSwitches("full-access")
            }
        assertEquals("1. Look", story.page().plan("plan")?.text)
    }

    @Test
    fun `a plan that was turned down is a step`() {
        val plan = fields("plan" to "1. Look")
        val dismissed = fields("zerosInputDismissal" to "dismissed")
        for (story in listOf(
            Story().apply { calls("switch_mode", "plan", plan, Status.Failed) },
            Story().apply { calls("switch_mode", "plan", plan, output = dismissed) },
            Story().apply { calls("switch_mode", "plan") },
        )) {
            assertEquals(
                "plan",
                story
                    .page()
                    .group("plan")
                    ?.steps
                    ?.single()
                    ?.id,
            )
        }
    }

    @Test
    fun `only the plan and full access are worth a line`() {
        assertEquals(listOf("-- ToMode(mode=FullAccess)"), line { agentSwitches("full-access") })
        assertEquals(listOf("-- ToMode(mode=Plan)"), line { agentSwitches("read-only") })
        assertEquals(emptyList(), line { agentSwitches("acceptEdits") })
        assertEquals(emptyList(), line { agentSwitches("plan", from = "plan") })
        assertEquals(emptyList(), line { agentSwitches("plan", axis = "tier") })
        val applied = fields("provider" to "claude", "fromModeId" to "auto", "toModeId" to "default")
        assertEquals(emptyList(), line { calls("harness_switch", "applied", applied) })
    }

    @Test
    fun `another agent has its whole name, and a model without an id says nothing`() {
        assertEquals(listOf("-- ToAgent(name=Codex)"), line { switchesTo("gpt-6.2-sol", "codex", isOtherAgent = true) })
        assertEquals(listOf("-- ToModel(name=GPT-6.2 Sol)"), line { switchesTo("gpt-6.2-sol", "codex") })
        assertEquals(emptyList(), line { switchesTo(null) })
    }

    @Test
    fun `an old record of a switch counts if it was for the whole session`() {
        fun switched(scope: String) =
            line {
                asks("go")
                calls("model_switch", "old", fields("toModel" to "claude-haiku-4-5-20251001", "scope" to scope))
            }
        assertEquals(listOf("> go", "-- ToModel(name=Haiku 4.5)"), switched("session"))
        assertEquals(listOf("> go"), switched("turn"))
    }
}
