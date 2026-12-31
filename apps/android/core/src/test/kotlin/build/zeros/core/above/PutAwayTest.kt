package build.zeros.core.above

import build.zeros.core.FakeSavedReads
import build.zeros.core.Fixtures
import build.zeros.core.OrderedSaves
import build.zeros.core.Placement
import build.zeros.core.SavedReadChange
import build.zeros.core.SavedReadOwner
import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceAddress
import build.zeros.core.WorkspaceListResponse
import build.zeros.core.asks.Answer
import build.zeros.core.asks.AsksState
import build.zeros.core.asks.Delivery
import build.zeros.core.asks.FieldValue
import build.zeros.core.asks.Form
import build.zeros.core.asks.Frames
import build.zeros.core.asks.Pick
import build.zeros.core.asks.Question
import build.zeros.core.asks.RealRequests
import build.zeros.core.asks.WaitingAsk
import build.zeros.core.auth.AccountKey
import build.zeros.core.trouble.LostWork
import build.zeros.core.trouble.Trouble
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import java.time.Clock
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/** What was put away, and the two fields of a workspace that tell of something to put away. */
class PutAwayTest {
    private val account = AccountKey("alpha", "me")
    private val address = WorkspaceAddress(Placement.Cloud, "o", "w")
    private val owner = SavedReadOwner.Workspace(address)
    private val saved = FakeSavedReads()

    private fun TestScope.kept() =
        KeptPutAway(
            account,
            address,
            saved,
            OrderedSaves(account, saved, backgroundScope, Clock.systemUTC()),
            backgroundScope,
        )

    @Test
    fun aReplacementReturnsUnsentWordsOnceAndAReplayKeepsThem() {
        val question = Frames.asked(Frames.question(RealRequests.codexQuestions, "codex")).ask as Question
        val picks = mapOf("env" to Pick(words = "Preview"), "token" to Pick(words = "Private"))
        val saved = PutAway().withQuestion(question, picks)
        val json = WireJson.encodeToString(saved)
        assertEquals(false, "Private" in json || "token" in json)
        val restored = WireJson.decodeFromString<PutAway>(json)
        val chat = question.chatId
        val returned = mutableListOf<String>()

        fun PutAway.keep(ask: Question): PutAway {
            val row = WaitingAsk(ask, Delivery.Waiting, null)
            return keepQuestions(chat, AsksState(listOf(row), isComplete = true), returned::add)
        }

        assertEquals(restored, restored.keepQuestions(chat, AsksState(), returned::add))
        assertEquals(restored, restored.keep(question.copy(stopsAt = null)))
        val replacement = question.copy(executionId = "another")
        val submitted = restored.withQuestion(question, emptyMap())
        assertEquals(submitted, submitted.keep(replacement))
        assertEquals(emptyList(), returned)
        val empty = restored.keep(replacement)
        assertEquals(emptyMap(), empty.of(chat).questions)
        assertEquals(empty, empty.keep(replacement))
        assertEquals(listOf("Preview"), returned)
        assertEquals(empty, restored.keep(question.copy(id = "new")))
        assertEquals(listOf("Preview", "Preview"), returned)
    }

    private fun PutAway.keepForms(
        chatId: String,
        forms: List<Form>,
        returned: (String) -> Unit = {},
    ): PutAway {
        val rows = forms.map { WaitingAsk(it, Delivery.Waiting, null) }
        return keepForms(chatId, AsksState(rows, isComplete = true), returned)
    }

    @Test
    fun anEarlierFormIsUpgradedOnlyForTheSameExecution() {
        val json = """{"chats":{"a":{"forms":{"issue":{"execution":"run","words":{"title":"Bug","code":"Old"}}}}}}"""
        val legacy = WireJson.decodeFromString<PutAway>(json)
        val title = Form.Field("title", "Title", null, true, Form.Input.Text(null, false, true))
        val code = title.copy(id = "code", isSecret = true)
        val form = Form("issue", "a", null, "run", "server", null, null, listOf(title, code), null)
        val readOnly = WaitingAsk(form, Delivery.Waiting, null, mayAnswer = false)
        assertEquals(legacy, legacy.keepForms("a", AsksState(listOf(readOnly))) { error("Not the writer") })
        val upgraded = legacy.keepForms("a", listOf(form))
        assertEquals(
            mapOf("title" to "Bug"),
            upgraded
                .of("a")
                .forms
                .getValue("issue")
                .words,
        )
        assertEquals(upgraded, PutAway().withForm(form, mapOf("title" to "Bug")))
        assertEquals(emptyMap(), upgraded.keepForms("a", listOf(form.copy(message = "Changed"))).of("a").forms)
        assertEquals(emptyMap(), legacy.keepForms("a", listOf(form.copy(executionId = "next"))).of("a").forms)
    }

    @Test
    fun onlyOrdinaryFieldsOfAWaitingFormAreSaved() {
        val title = Form.Field("title", "Title", null, true, Form.Input.Text(null, false, true))
        val code = title.copy(id = "code", isSecret = true)
        val form = Form("issue", "a", null, "run", "server", null, null, listOf(title, code), null)
        val away = PutAway().withForm(form, mapOf("title" to "Bug", "code" to "Private", "other" to "Unknown"))
        val json = WireJson.encodeToString(away)
        assertEquals(false, "Private" in json || "Unknown" in json)
        val restored = WireJson.decodeFromString<PutAway>(json)
        assertEquals(
            mapOf("title" to "Bug"),
            restored
                .of("a")
                .forms
                .getValue("issue")
                .words,
        )
        assertEquals(emptyMap(), restored.of("b").forms)
        assertEquals(restored, restored.keepForms("a", listOf(form.copy(stopsAt = Instant.EPOCH))))
        val input = Form.Input.Text("New", false, true)
        val changed = form.copy(fields = listOf(title.copy(input = input), code))
        assertEquals(emptyMap(), restored.keepForms("a", listOf(changed)).of("a").forms)
        val returned = mutableListOf<String>()
        val next = form.copy(host = "other.example")
        val sent = restored.consume(form, Answer.Values(mapOf("title" to FieldValue.Words("Bug"))))
        sent.keepForms("a", listOf(next.copy(id = "next")), returned::add)
        assertEquals(emptyList(), returned)
        val removed = restored.keepForms("a", listOf(next), returned::add)
        assertEquals(removed, removed.keepForms("a", listOf(next), returned::add))
        assertEquals(listOf("Bug"), returned)
        assertEquals(emptyMap(), restored.keepForms("a", listOf(form.copy(host = "elsewhere.example"))).of("a").forms)
        assertEquals(emptyMap(), restored.keepForms("a", listOf(form.copy(message = "Other issue"))).of("a").forms)
        assertEquals(emptyMap(), restored.keepForms("a", listOf(form.copy(server = "Reports"))).of("a").forms)
        assertEquals(emptyMap(), restored.keepForms("a", listOf(form.copy(executionId = "next"))).of("a").forms)
        assertEquals(emptyMap(), restored.keepForms("a", emptyList()).of("a").forms)
    }

    @Test
    fun laterChatsDoNotBringBackDismissedSignInHints() {
        val away = (1..51).fold(PutAway()) { all, n -> all.with(tool("tool:s"), "chat-$n", "turn") }
        assertEquals(setOf("tool:s"), away.keys("chat-1", "next"))
    }

    private fun tool(key: String) = Trouble.ToolSignIn("s", null, isWaiting = false, key, emptyList())

    @Test
    fun `a tool hint stays away in its chat and an active wait only in its turn`() {
        val lost = Trouble.WorkLost(ServerValue.Known(LostWork.Restored.Nothing), null, "lost:1", emptyList())
        val away =
            PutAway()
                .with(lost, "a", "u1")
                .with(tool("tool:s"), "a", "u1")
                .with(tool("tool:s"), "b", null)
        assertEquals(setOf("lost:1", "tool:s"), away.keys("a", "u1"))
        assertEquals(setOf("lost:1", "tool:s"), away.keys("a", "u2"))
        val wait = tool("tool:s:wait").copy(isWaiting = true)
        val next = away.with(wait, "a", "u2")
        assertEquals(setOf("lost:1", "tool:s", "tool:s:wait"), next.keys("a", "u2"))
        assertEquals(setOf("lost:1", "tool:s"), next.keys("a", "u3"))
        assertEquals(setOf("lost:1"), away.keys("b", null))
    }

    @Test
    fun `only the last ones are kept`() {
        val away = (1..80).fold(PutAway()) { all, n -> all.withNote("chat-$n", "note").withNote("same", "note-$n") }
        assertEquals(50, away.chats.size)
        assertEquals("note-80", away.of("same").notes.last())
        assertEquals(50, away.of("same").notes.size)
        assertEquals(emptyList(), away.of("chat-1").notes)
    }

    @Test
    fun `it is there after a restart, and gone with the access`() =
        runTest {
            kept().change { it.withPlans("a", setOf("plan:1")).with(tool("tool:s"), "a", "u1") }
            assertEquals(setOf("tool:s"), kept().restored().keys("a", "u2"))
            testScheduler.advanceUntilIdle()
            assertEquals(listOf("plan:1"), kept().restored().of("a").plans)
            kept().erase()
            testScheduler.advanceUntilIdle()
            assertEquals(PutAway(), kept().restored())
        }

    @Test
    fun `a copy that can't be read is none`() =
        runTest {
            for (value in listOf("", "[]", """{"troubles":7}""")) {
                saved.save(account, listOf(SavedReadChange(owner, "desk", value)), Instant.EPOCH)
                assertEquals(PutAway(), kept().restored())
            }
        }

    @Test
    fun `a workspace says what it lost and when its setup ended`() {
        val workspace = Fixtures.read<WorkspaceListResponse>("workspaces-list-shared-page").workspaces.first()
        assertNull(workspace.lostWork)
        val fields = WireJson.encodeToJsonElement(Workspace.serializer(), workspace.copy(setup = null)).jsonObject
        val more =
            """{"lostWork":{"restored":"earlier","stoppedAt":"2026-12-24T18:20:00.000Z"},
            "setup":{"state":"failed","startedAt":1798293731000,"finishedAt":1798293732000,"exitCode":1}}"""
        val told = JsonObject(fields + WireJson.parseToJsonElement(more).jsonObject)
        val read = WireJson.decodeFromJsonElement(Workspace.serializer(), told)
        val lost = LostWork(ServerValue.Known(LostWork.Restored.Earlier), "2026-12-24T18:20:00.000Z")
        assertEquals(lost, read.lostWork)
        assertEquals(1_798_293_732_000, read.setup?.finishedAt)
    }
}
