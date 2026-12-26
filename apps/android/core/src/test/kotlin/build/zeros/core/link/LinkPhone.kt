package build.zeros.core.link

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.WireJson
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.plus
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.serialization.json.JsonObject
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

/** A phone with one link to [machine], and the screens that need it. */
@OptIn(ExperimentalCoroutinesApi::class)
internal class LinkPhone(
    private val test: TestScope,
) {
    /** What one asker has so far. */
    class Answer(
        private val test: TestScope,
        private val result: Deferred<Result<String>>,
    ) {
        val isMissing get() = result.isActive

        /** It has to be here by now, without waiting. */
        val now: Result<String>
            get() {
                test.runCurrent()
                return result.getCompleted()
            }

        fun leave() = result.cancel()
    }

    val machine = FakeWorkspace()
    val scope = test.backgroundScope + SupervisorJob()
    val link =
        WorkspaceConnection(
            workspaceId = "one",
            client = CloudClient("https://api.example.com", machine::send),
            streams = machine.streams,
            scope = scope,
            clock = Clock.fixed(Instant.ofEpochMilli(1_766_000_000_000), ZoneOffset.UTC),
        )

    val state get() = link.state.value
    val sockets get() = machine.streams.sockets.size

    /** A screen that needs the link, for the session with this ID or for none. */
    fun show(chatId: String? = null): Job {
        val screen =
            test.backgroundScope.launch { if (chatId == null) link.stayOpen() else link.stayOpen(chatId, "claude") }
        test.runCurrent()
        return screen
    }

    fun ready(instance: String = "one") {
        machine.ready(instance)
        test.runCurrent()
    }

    /** Shown, and open. */
    fun open(chatId: String? = null): Job = show(chatId).also { ready() }

    fun say(text: String) {
        machine.socket.send(text)
        test.runCurrent()
    }

    fun breaks(cause: Throwable) {
        machine.socket.end(cause)
        test.runCurrent()
    }

    fun ask(
        type: String = "ASK",
        fields: String = "{}",
        timeout: Duration = 10.seconds,
    ): Answer {
        val result = test.backgroundScope.async { runCatching { link.ask(type, json(fields), timeout).toString() } }
        test.runCurrent()
        return Answer(test, result)
    }

    /** What a new screen is told, and then hears. */
    fun listen(): List<LinkFrame> {
        val heard = mutableListOf<LinkFrame>()
        test.backgroundScope.launch { link.frames.collect { heard += it } }
        test.runCurrent()
        return heard
    }

    /** What the app sent since the last look, without its greeting. */
    fun received(): List<JsonObject> = machine.socket.received().filter { it.text("type") != "CONNECTED" }

    companion object {
        fun json(text: String): JsonObject = WireJson.parseToJsonElement(text) as JsonObject

        val Result<String>.failure get() = exceptionOrNull() as CloudFailure
    }
}
