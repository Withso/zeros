package build.zeros.android.cloud

import androidx.activity.ComponentActivity
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.core.CloudFailure
import build.zeros.core.home.AccountPlace
import build.zeros.core.home.Connection
import build.zeros.core.home.OrganizationHome
import build.zeros.core.link.LinkState
import build.zeros.core.link.WorkspaceConnection
import build.zeros.core.link.request
import build.zeros.core.live.LiveState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith

/** The server in memory says what the core expects of the real one, also where no screen shows it yet. */
@RunWith(AndroidJUnit4::class)
class SampleCloudTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private val cloud = app.cloud
    private val workspace = cloud.running
    private val chat = workspace.chats.first()

    /** What a screen would do. */
    private val screen by lazy {
        CoroutineScope(SupervisorJob() + StandardTestDispatcher(compose.mainClock.scheduler))
    }
    private val organization: OrganizationHome get() = (app.home.place.value as AccountPlace.Inside).home

    @Before
    fun start() {
        app.start()
        app.waitUntil { says(workspace, "minutes ago") }
    }

    @After
    fun leave() = screen.cancel()

    private fun says(
        workspace: SampleWorkspace,
        state: String,
    ) = compose.onAllNodes(hasText(workspace.name)).fetchSemanticsNodes().any {
        it.config
            .getOrNull(SemanticsProperties.StateDescription)
            .orEmpty()
            .contains(state)
    }

    private fun link(): WorkspaceConnection {
        val link = organization.links.open(workspace.id)
        screen.launch { link.stayOpen(chat.id, chat.agentId) }
        app.waitUntil { link.state.value == LinkState.Open }
        return link
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun aWindowIncludesTheTurnAndAChangeSendsOnlyWhatChanged() {
        val connection = link()

        fun read(after: JsonObject? = null): JsonObject {
            val request =
                screen.async {
                    val params =
                        buildJsonObject {
                            put("chatId", chat.id)
                            put("limit", 1)
                            if (after != null) {
                                put("epoch", after.getValue("epoch"))
                                put("after", after.getValue("sequence"))
                            }
                        }
                    connection.request(if (after == null) "messages.window" else "messages.changes", params)
                }
            app.waitUntil { request.isCompleted }
            return request.getCompleted().jsonObject
        }

        fun JsonObject.rows() = getValue("messages").jsonArray.map { it.jsonObject.text("msgId") }

        cloud.say(chat, SampleMessages.person("Question", "ask"))
        cloud.stream(chat, SampleMessages.agent("A", "answer"))
        val window = read()
        assertEquals(listOf("ask", "answer"), window.rows())
        val feed = window.getValue("messageFeed").jsonObject
        cloud.stream(workspace.chats.last(), SampleMessages.agent("Elsewhere"))
        assertEquals(JsonPrimitive(true), read(feed)["unchanged"])
        cloud.stream(chat, SampleMessages.agent("A word", "answer"))
        val delta = read(feed)
        assertEquals(listOf("ask", "answer").map(::JsonPrimitive), delta.getValue("ids").jsonArray)
        assertEquals(listOf("answer"), delta.rows())
        cloud.sleep(workspace)
        app.waitUntil { connection.state.value != LinkState.Open }
        cloud.wake(workspace)
        app.waitUntil { connection.state.value == LinkState.Open }
        assertEquals(JsonPrimitive(true), read(feed)["reset"])
        assertEquals(listOf("ask", "answer"), read().rows())
        workspace.historyReplacement = false
        val legacy = read()
        assertTrue("historyState" !in legacy)
        assertTrue("historyState" !in read(legacy.getValue("messageFeed").jsonObject))
        val refused =
            screen.async {
                runCatching {
                    connection.request(
                        "messages.truncateFrom",
                        buildJsonObject {
                            put("chatId", chat.id)
                            put("fromMsgId", "ask")
                        },
                    )
                }.exceptionOrNull()
            }
        app.waitUntil { refused.isCompleted }
        assertEquals("CLOUD_V2_UNSUPPORTED", (refused.getCompleted() as CloudFailure).code)
        assertEquals(listOf("ask", "answer"), read().rows())
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun aCutAnnouncesTheChangedChatAndTranscriptTogether() {
        val connection = link()
        cloud.say(chat, SampleMessages.person("Question", "cut"))
        val revision = chat.revision
        cloud.holdReplacement = true
        val notice =
            screen.async {
                connection.frames.first {
                    it.type == "DB_CHANGED" &&
                        JsonPrimitive("conversationContext") in it.fields.getValue("kinds").jsonArray
                }
            }
        val request =
            screen.async {
                connection.request(
                    "messages.truncateFrom",
                    buildJsonObject {
                        put("chatId", chat.id)
                        put("fromMsgId", "cut")
                    },
                )
            }
        app.waitUntil { request.isCompleted && notice.isCompleted }
        assertEquals(JsonPrimitive(1), request.getCompleted().jsonObject["removed"])
        val fields = notice.getCompleted().fields
        assertEquals(
            listOf("chats", "messages", "conversationContext").map(::JsonPrimitive),
            fields.getValue("kinds").jsonArray,
        )
        val updated =
            fields
                .getValue("chats")
                .jsonArray
                .single()
                .jsonObject
        assertEquals(chat.id, updated.text("id"))
        assertEquals(listOf(JsonPrimitive(chat.id)), fields.getValue("chatIds").jsonArray)
        assertEquals(workspace.feed.epoch, fields.getValue("chatFeed").jsonObject.text("epoch"))
        assertTrue("historyCache" !in updated)
        assertEquals(kotlinx.serialization.json.JsonNull, updated["sessionId"])
        assertEquals(JsonPrimitive(1), fields.getValue("chatFeed").jsonObject["sequence"])
        assertEquals(revision, chat.revision)
        assertEquals(JsonPrimitive(0), chat.since(revision).getValue("historyState").jsonObject["revision"])
        cloud.say(chat)
        assertEquals(JsonPrimitive(true), chat.since(revision)["resync"])
    }

    @Test
    fun aSessionFollowsWhatTheAgentWrites() {
        val open = organization.chats.open(workspace.id, chat.id)
        screen.launch { open.stayCurrent() }
        val transcript = { open.state.value.transcript }
        val ends = { text: String ->
            transcript()
                ?.messages
                ?.last()
                ?.payload
                .orEmpty()
                .contains(text)
        }
        app.waitUntil { ends("All 51 tests pass.") }
        val count = transcript()?.messageCount

        cloud.say(chat, SampleMessages.agent("One", id = "answer"))
        app.waitUntil { ends("\"One\"") }
        cloud.say(chat, SampleMessages.agent("One moment", id = "answer"))
        app.waitUntil { ends("\"One moment\"") }
        assertEquals(count?.plus(1), transcript()?.messageCount)
    }

    @Test
    fun homeFollowsTheAgentsAndTheMachine() {
        cloud.sleep(workspace)
        app.waitUntil { says(workspace, "Asleep") }
        cloud.wake(workspace)
        app.waitUntil { !says(workspace, "Asleep") }
        cloud.status(chat, LiveState.Working)
        app.waitUntil { says(workspace, "Working") }
    }

    @Test
    fun aQuestionIsOpenUntilItIsAnswered() {
        val question =
            buildJsonObject {
                put("type", "AGENT_QUESTION_REQUEST")
                put("questionId", "q")
            }
        cloud.ask(chat, question)
        val link = link()
        val heard = mutableListOf<String>()
        screen.launch { link.frames.collect { heard += it.type } }
        app.waitUntil { "AGENT_QUESTION_REQUEST" in heard }

        val answer =
            buildJsonObject {
                put("chatId", chat.id)
                put("questionId", "q")
                putJsonObject("response") { putJsonObject("outcome") { put("outcome", "dismissed") } }
            }
        val result = screen.async { link.ask("AGENT_QUESTION_RESPONSE", answer) }
        app.waitUntil { result.isCompleted }
        assertEquals("AGENT_QUESTION_SETTLED", heard.last())
        assertTrue(cloud.frames.any { it["type"] == JsonPrimitive("AGENT_QUESTION_RESPONSE") })
    }

    @Test
    fun aConnectionEndsWithTheMachine() {
        val link = link()
        cloud.sleep(workspace)
        app.waitUntil { link.state.value == LinkState.Asleep }
        cloud.wake(workspace)
        app.waitUntil { link.state.value == LinkState.Open }
    }

    @Test
    fun withoutANetworkNothingArrives() {
        cloud.isOnline = false
        app.waitUntil { app.home.connection.value == Connection.Offline }
        cloud.requests.clear()
        cloud.status(chat, LiveState.Working)
        compose.mainClock.advanceTimeBy(60_000)
        assertEquals(emptyList<SampleRequest>(), cloud.requests)
        cloud.isOnline = true
        app.waitUntil { says(workspace, "Working") }
    }

    @Test
    fun aRequestThatNothingAnswersIsNamed() {
        cloud.routes -= "GET /v1/cloud-v2/workspaces/{id}"
        cloud.sleep(workspace)
        val failure = assertThrows(AssertionError::class.java) { app.waitUntil { false } }
        assertEquals("SampleCloud has no answer to GET /v1/cloud-v2/workspaces/${workspace.id}", failure.message)
        cloud.unanswered.clear()
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun anOperationIsAnsweredOnceItIsThere() {
        val link = link()
        screen.async { link.request("file.stat", JsonObject(emptyMap())) }
        val failure = assertThrows(AssertionError::class.java) { app.waitUntil { false } }
        assertEquals("SampleCloud has no answer to the operation file.stat", failure.message)

        cloud.unanswered.clear()
        cloud.operations["file.stat"] = { _, _ -> JsonPrimitive("text") }
        val file = screen.async { link.request("file.stat", JsonObject(emptyMap())) }
        app.waitUntil { file.isCompleted }
        assertEquals(JsonPrimitive("text"), file.getCompleted())
    }
}
