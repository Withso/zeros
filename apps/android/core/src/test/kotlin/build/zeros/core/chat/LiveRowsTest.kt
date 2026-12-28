package build.zeros.core.chat

import build.zeros.core.CloudFailure
import build.zeros.core.WireJson
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.FakeHistory.Companion.CHAT
import build.zeros.core.link.LinkFrame
import build.zeros.core.link.LinkState
import build.zeros.core.link.WorkspaceLink
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.onStart
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import java.time.Clock
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlin.time.Duration
import kotlin.time.Duration.Companion.minutes

@OptIn(ExperimentalCoroutinesApi::class)
class LiveRowsTest {
    private class Phone(
        val test: TestScope,
    ) : WorkspaceLink {
        val history = FakeHistory()
        val saved = FakeSavedChats()
        val chat =
            Chat(
                CHAT,
                history.client,
                KeptChats(AccountKey("alpha", "me"), saved, test.backgroundScope),
                test.backgroundScope,
                Clock.systemUTC(),
            )
        override val state = MutableStateFlow(LinkState.Open)
        val news = MutableSharedFlow<LinkFrame>()
        override val frames = news.onStart { emit(ready) }
        val calls = mutableListOf<Pair<String, JsonObject>>()
        val replies = Channel<JsonElement>(Channel.UNLIMITED)
        var active = 0
        var refusal: CloudFailure? = null
        var shown: Transcript? = null
        val ids get() = shown?.messages?.map { it.id }
        val words get() = shown?.messages?.lastOrNull()?.payload
        val ops get() = calls.map { it.first }

        fun watch() = test.backgroundScope.launch { chat.showing(this@Phone).collect { shown = it.transcript } }

        suspend fun change(
            chat: String = "chat",
            kind: String = "messages",
        ) {
            news.emit(LinkFrame("DB_CHANGED", json("""{"chatIds":["$chat"],"kinds":["$kind"]}""")))
            test.runCurrent()
        }

        fun answer(
            fields: String,
            seq: Int,
            epoch: String = "one",
            cut: Long = 0,
        ) {
            val feed = """"messageFeed":{"epoch":"$epoch","sequence":$seq},"historyState":{"revision":$cut}"""
            replies.trySend(json("""{$feed,$fields}"""))
            test.runCurrent()
        }

        fun window(
            vararg rows: String,
            seq: Int = 1,
            epoch: String = "one",
            cut: Long = 0,
        ) = answer(""""messages":[${rows.joinToString()}]""", seq, epoch, cut)

        override suspend fun ask(
            type: String,
            fields: JsonObject,
            timeout: Duration,
        ): JsonElement {
            assertEquals("WORKSPACE_REQUEST", type)
            val params = fields.getValue("params").jsonObject
            assertEquals(JsonPrimitive("chat"), params["chatId"])
            calls += (fields.getValue("op") as JsonPrimitive).content to params
            check(++active == 1)
            try {
                refusal?.let { throw it }
                return replies.receive()
            } finally {
                active--
            }
        }

        override suspend fun send(
            type: String,
            fields: JsonObject,
        ): Unit = error("unexpected send")
    }

    private fun phone(check: suspend TestScope.(Phone) -> Unit) =
        runTest {
            val phone = Phone(this)
            phone.history.add(2)
            backgroundScope.launch { phone.chat.stayCurrent() }
            runCurrent()
            check(phone)
        }

    @Test
    fun aLivePlanDecisionCanArriveWithoutEditingTheText() =
        phone { phone ->
            phone.watch()
            runCurrent()
            phone.window(row(1), row(2, "plan"))
            phone.change()
            val decided =
                row(2, "plan").dropLast(1) + ""","permission":{"state":"allowed"},"result":{"reason":"answered"}}"""
            phone.answer(""""ids":["message-1","message-2"],"messages":[$decided]""", 2)
            val plan = phone.shown?.messages?.last()
            assertEquals(JsonPrimitive("answered"), plan?.result?.get("reason"))
            assertEquals(JsonPrimitive("allowed"), plan?.permission?.get("state"))
        }

    @Test
    fun aLiveRowKeepsTheFullContextSignal() =
        phone { phone ->
            phone.watch()
            runCurrent()
            phone.window(row(1), row(2, "failure").dropLast(1) + ""","contextFull":true}""")
            assertEquals(
                true,
                phone.shown
                    ?.messages
                    ?.last()
                    ?.contextFull,
            )
        }

    @Test
    fun oneReaderCoalescesNewsUntilTheLastScreenLeaves() =
        phone { phone ->
            phone.change()
            assertTrue(phone.calls.isEmpty())
            val first = phone.watch()
            val second = phone.watch()
            runCurrent()
            phone.change("elsewhere")
            phone.change(kind = "chats")
            repeat(5) { phone.change() }
            assertEquals(listOf("messages.window"), phone.ops)
            assertEquals(JsonPrimitive(40), phone.calls.first().second["limit"])
            phone.window(row(1), row(2, "one"))
            assertEquals(listOf("messages.window", "messages.changes"), phone.ops)
            assertEquals(JsonPrimitive("one"), phone.calls.last().second["epoch"])
            assertEquals(JsonPrimitive(1), phone.calls.last().second["after"])
            phone.answer(""""ids":["message-1","message-2"],"messages":[${row(2,"one two")}]""", 5)
            assertEquals("one two", phone.words)
            assertEquals(phone.history.messages, phone.saved.saved[CHAT]?.messages)
            assertSame(phone.chat.state.value.transcript, phone.saved.saved[CHAT])
            first.cancel()
            runCurrent()
            phone.change("elsewhere")
            phone.change(kind = "chats")
            phone.news.emit(LinkFrame("DB_CHANGED", json("""{"kinds":["messages"]}""")))
            advanceTimeBy(1.minutes)
            assertEquals(2, phone.calls.size)
            phone.change()
            assertEquals(1, phone.active)
            second.cancel()
            runCurrent()
            assertEquals(0, phone.active)
            phone.change()
            assertEquals(3, phone.calls.size)
        }

    @Test
    fun aGapKeepsHistoryAndAsksOnceThenJoinsWhenHistoryReachesIt() =
        phone { phone ->
            phone.watch()
            runCurrent()
            phone.history.asked.clear()
            phone.window(row(4), row(5))
            assertEquals(phone.history.messages, phone.shown?.messages)
            assertEquals(listOf("since 1"), phone.history.asked)
            phone.history.add(3)
            phone.chat.refresh()
            runCurrent()
            assertEquals((0..5).map { "message-$it" }, phone.ids)
        }

    @Test
    fun aRestartAndALongDisconnectionKeepTheLastWordsUntilMoreArrive() =
        phone { phone ->
            val screen = phone.watch()
            runCurrent()
            phone.window(row(1), row(2, "all the words"))
            phone.state.value = LinkState.Opening
            runCurrent()
            advanceTimeBy(1.minutes)
            assertEquals("all the words", phone.words)
            screen.cancel()
            phone.history.add()
            phone.history.edit(2, "all")
            phone.chat.refresh()
            runCurrent()
            phone.watch()
            runCurrent()
            assertEquals("all the words", phone.words)
            phone.state.value = LinkState.Open
            runCurrent()
            phone.answer(""""reset":true""", 0, "two")
            phone.window(row(1), row(2, "all the words and more"), seq = 0, epoch = "two")
            assertEquals("all the words and more", phone.words)
            phone.change()
            phone.answer(""""unchanged":true""", 0, "two")
            assertEquals(JsonPrimitive("two"), phone.calls.last().second["epoch"])
        }

    @Test
    fun neitherAnOldWindowNorASlowerHistoryCanUndoACut() =
        phone { phone ->
            phone.watch()
            runCurrent()
            phone.window(row(0), row(1), row(2))
            phone.change()
            phone.chat.removed("message-1")
            runCurrent()
            assertEquals(listOf("message-0"), phone.ids)
            phone.answer(""""ids":["message-0","message-1","message-2"],"messages":[]""", 2)
            assertEquals(listOf("message-0"), phone.ids)
            phone.change()
            phone.answer(""""reset":true""", 3, cut = 1)
            phone.window(row(0), row(3), seq = 3, cut = 1)
            assertEquals(listOf("message-0", "message-3"), phone.ids)
            phone.history.cut(1)
            phone.chat.refresh()
            runCurrent()
            assertEquals(listOf("message-0"), phone.ids)
            phone.change()
            phone.window(row(0), row(1), row(2), seq = 4)
            assertEquals(listOf("message-0"), phone.ids)
        }

    @Test
    fun noStubsOrIncompletePagesAndARefusalIsQuiet() =
        phone { phone ->
            phone.watch()
            runCurrent()
            phone.answer(""""messages":[${row(1)}],"continuation":{"end":1}""", 1)
            assertTrue(phone.calls.last().second["limit"] != JsonPrimitive(40))
            phone.answer(
                """"messages":[${row(2).dropLast(1)},"payloadLength":5000000}],"at":{"epoch":"one","after":2}""",
                2,
            )
            assertEquals(phone.history.messages, phone.shown?.messages)
            phone.refusal = CloudFailure(CloudFailure.Reason.Refused, code = "forbidden")
            phone.change()
            val count = phone.calls.size
            phone.change()
            assertEquals(count, phone.calls.size)
            assertEquals(phone.history.messages, phone.shown?.messages)
        }

    @Test
    fun oldRepliesDoNotShortenTheAnswerWhenTheWindowMovesOrHistoryPassesIt() =
        phone { phone ->
            phone.watch()
            runCurrent()
            phone.window(row(1), row(2, "The full answer"))
            phone.change()
            phone.answer(""""ids":["message-2","message-3"],"messages":[${row(3,"Another")}]""", 2)
            phone.history.add(2)
            phone.history.edit(2, "The full answer")
            phone.history.edit(3, "Another word")
            phone.chat.refresh()
            runCurrent()
            assertEquals("Another word", phone.words)
            phone.change()
            phone.answer(""""ids":["message-2","message-3"],"messages":[${row(3,"Another")}]""", 3)
            assertEquals("Another word", phone.words)
        }

    @Test
    fun aCutCanEmptyTheChatAndAnOldReplyCannotRestoreIt() =
        phone { phone ->
            phone.watch()
            runCurrent()
            phone.window(row(0), row(1), row(2))
            phone.change()
            phone.answer(""""reset":true""", 2, cut = 1)
            phone.window(seq = 2, cut = 1)
            assertEquals(emptyList(), phone.ids)
            phone.change()
            phone.answer(""""reset":true""", 3)
            phone.window(row(0), row(1), seq = 3)
            assertEquals(emptyList(), phone.ids)
        }

    @Test
    fun aNewReadyWhileReadingDiscardsTheOldResultAndAResetStartsOver() =
        phone { phone ->
            phone.watch()
            runCurrent()
            phone.news.emit(ready)
            runCurrent()
            phone.window(row(1), row(2, "stale"))
            assertEquals(phone.history.messages, phone.shown?.messages)
            phone.window(row(1), row(2, "after"), seq = 0, epoch = "new")
            phone.change()
            phone.answer(""""ids":["unknown"],"messages":[]""", 1, "new")
            assertEquals("messages.window", phone.ops.last())
            phone.window(row(1), row(2, "after reset"), seq = 1, epoch = "new")
            assertEquals("after reset", phone.words)
        }

    @Test
    fun olderPagesKeepTheOpeningUpdatedEvenWhenItFallsOutsideTheWindow() =
        phone { phone ->
            phone.watch()
            runCurrent()
            phone.answer(""""messages":[${row(1)},${row(2)}],"turnOpening":${row(0,"earlier")}""", 1)
            phone.change()
            phone.answer(
                """"ids":["message-1","message-2"],"messages":[],"turnOpeningId":"message-0","turnOpening":${row(
                    0,
                    "completed",
                )}""",
                2,
            )
            assertEquals(
                "completed",
                phone.shown
                    ?.messages
                    ?.first()
                    ?.payload,
            )
        }

    @Test
    fun aNewerCommandOutputAndCompletedAnswerWinOverAnEarlierWindow() =
        phone { phone ->
            val command = """{"status":"in_progress","rawOutput":"first"}"""
            val more = """{"status":"in_progress","rawOutput":"first and second"}"""
            val working = """{"text":"working","role":"agent","updatedAt":12}"""
            val done = """{"text":"working now","role":"agent","updatedAt":13}"""
            phone.watch()
            runCurrent()
            phone.history.edit(1, more)
            phone.history.add()
            phone.history.edit(2, done)
            phone.chat.refresh()
            runCurrent()
            phone.window(row(1, command), row(2, working))
            assertEquals(
                more,
                phone.shown
                    ?.messages
                    ?.get(1)
                    ?.payload,
            )
            assertEquals(done, phone.words)
        }

    @Test
    fun aGapDoesNotKeepAskingAtTheSameRevision() =
        phone { phone ->
            phone.watch()
            runCurrent()
            phone.history.asked.clear()
            phone.window(row(4), row(5))
            phone.change()
            phone.answer(""""unchanged":true""", 1)
            assertEquals(listOf("since 1"), phone.history.asked)
        }

    @Test
    fun duplicateIdsCannotReachTheList() =
        phone { phone ->
            phone.watch()
            runCurrent()
            phone.window(row(1), row(2))
            phone.change()
            phone.answer(""""ids":["message-2","message-2"],"messages":[]""", 2)
            assertEquals("messages.window", phone.ops.last())
            phone.window(row(1), row(2), row(3), seq = 2)
            assertEquals((0..3).map { "message-$it" }, phone.ids)
        }

    @Test
    fun aChangedRowMayShrinkOrReopenEvenWithinTheSameMillisecond() =
        phone { phone ->
            val before = """{"text":"Final draft","updatedAt":10}"""
            val fresh = """{"text":"Final","updatedAt":10}"""
            val done = """{"status":"completed","updatedAt":11,"settledAt":11}"""
            val again = """{"status":"in_progress","updatedAt":12}"""
            phone.watch()
            runCurrent()
            phone.window(row(1), row(2, done), row(3, before))
            phone.change()
            phone.answer(
                """"ids":["message-1","message-2","message-3"],"messages":[${row(2,again)},${row(3,fresh)}]""",
                2,
            )
            assertEquals(fresh, phone.words)
            assertEquals(
                again,
                phone.shown
                    ?.messages
                    ?.get(2)
                    ?.payload,
            )
            phone.history.add(2)
            phone.history.edit(2, done)
            phone.history.edit(3, """{"text":"Final draft","updatedAt":9}""")
            phone.chat.refresh()
            runCurrent()
            assertEquals(fresh, phone.words)
            assertEquals(
                again,
                phone.shown
                    ?.messages
                    ?.get(2)
                    ?.payload,
            )
        }

    @Test
    fun anUnorderedWindowIsReadAgainAndACachedCopyCannotOverruleANewerMirror() =
        phone { phone ->
            val old = """{"text":"Old","updatedAt":20}"""
            val new = """{"text":"New","updatedAt":20}"""
            phone.history.edit(1, old)
            phone.chat.refresh()
            phone.watch()
            runCurrent()
            phone.window(row(1, new))
            assertEquals(old, phone.words)
            assertEquals(listOf("messages.window", "messages.window"), phone.ops)
            phone.window(row(1, new))
            assertEquals(new, phone.words)
            phone.history.edit(1, """{"text":"N","updatedAt":21}""")
            phone.chat.refresh()
            runCurrent()
            assertEquals(
                phone.history.messages
                    .last()
                    .payload,
                phone.words,
            )
            assertEquals(2, phone.calls.size)
        }

    @Test
    fun anUnorderedReplacementWaitsForItsBlankedFragment() =
        phone { phone ->
            val fragment = """{"text":"Part","updatedAt":10}"""
            val blank = """{"text":"","updatedAt":10}"""
            phone.history.edit(1, fragment)
            phone.chat.refresh()
            phone.watch()
            runCurrent()
            phone.window(row(1, blank), row(2, fragment))
            assertEquals(listOf("message-0", "message-1"), phone.ids)
            phone.window(row(1, blank), row(2, fragment))
            assertEquals(listOf("message-0", "message-1", "message-2"), phone.ids)
            assertEquals(
                blank,
                phone.shown
                    ?.messages
                    ?.get(1)
                    ?.payload,
            )
        }

    private companion object {
        val ready = LinkFrame("ENGINE_READY", json("{}"))

        fun json(value: String) = WireJson.parseToJsonElement(value).jsonObject

        fun row(
            id: Int,
            text: String = "message $id",
        ) = buildJsonObject {
            put("msgId", "message-$id")
            put("kind", "text")
            put("payload", text)
            put("createdAt", id)
        }.toString()
    }
}
