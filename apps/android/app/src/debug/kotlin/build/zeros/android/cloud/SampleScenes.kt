package build.zeros.android.cloud

import build.zeros.android.cloud.SampleMessages.agent
import build.zeros.android.cloud.SampleMessages.editing
import build.zeros.android.cloud.SampleMessages.person
import build.zeros.android.cloud.SampleMessages.reading
import build.zeros.android.cloud.SampleMessages.running
import build.zeros.android.cloud.SampleMessages.thought
import build.zeros.core.WireJson
import build.zeros.core.live.LiveState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.jsonObject
import java.util.UUID
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds

/** What happens on the [cloud] while someone looks, always in the first session of its running workspace. */
internal class SampleScenes(
    private val cloud: SampleCloud,
    private val scope: CoroutineScope,
) {
    private val workspace = cloud.running
    private val chat = workspace.chats.first()

    private val scenes: Map<String, suspend () -> Unit> =
        mapOf(
            "answer" to ::answer,
            "question" to { ask("questionId", "AGENT_QUESTION_REQUEST", QUESTION) },
            "approval" to { ask("permissionId", "AGENT_PERMISSION_REQUEST", APPROVAL) },
            "plan" to { ask("permissionId", "AGENT_PERMISSION_REQUEST", PLAN) },
            "sleep" to { cloud.sleep(workspace) },
            "wake" to { cloud.wake(workspace) },
            "offline" to { cloud.isOnline = false },
            "online" to { cloud.isOnline = true },
        )

    /** Does nothing for a [scene] that it doesn't know. */
    fun play(scene: String) {
        scenes[scene]?.let { scope.launch { it() } }
    }

    /** The agent thinks, uses its tools and writes, as slowly as a real one. */
    private suspend fun answer() {
        cloud.say(chat, person("now make the loader a little faster"))
        cloud.status(chat, LiveState.Working)
        delay(1.seconds)
        cloud.say(chat, thought("The beat decides how fast it looks. 95 ms is the time of the desktop."))
        delay(1.seconds)
        cloud.say(chat, reading("/workspace/apps/ios/App/PuzzleGlyph.swift"))
        delay(1.seconds)
        cloud.say(chat, agent("The time of a row stands in one place, so I change it there."))
        delay(1.seconds)
        val file = "/workspace/apps/ios/App/PuzzleGlyph.swift"
        cloud.say(chat, editing(file, line = 118, "-let beat = 95.0", "+let beat = 80.0", " let slide = 140.0"))
        delay(1.seconds)
        cloud.say(chat, running("pnpm test:ios", "Run the iOS tests", "✓ PuzzleVectorTests 12 passed\n"))
        delay(1.seconds)
        val id = "${UUID.randomUUID()}"
        val words = ANSWER.split(" ")
        for (count in WORDS_AT_ONCE..words.size + WORDS_AT_ONCE step WORDS_AT_ONCE) {
            cloud.say(chat, agent(words.take(count).joinToString(" "), id))
            delay(120.milliseconds)
        }
        cloud.status(chat, LiveState.Idle)
    }

    private fun ask(
        key: String,
        type: String,
        request: String,
    ) {
        cloud.status(chat, LiveState.Waiting)
        val id = "${UUID.randomUUID()}"
        val expires = System.currentTimeMillis() + OPEN_FOR
        val frame = """{"type":"$type","$key":"$id","request":${request.trimIndent()}}"""
        cloud.ask(chat, WireJson.parseToJsonElement(frame.replace("{id}", id).replace("{end}", "$expires")).jsonObject)
    }

    private companion object {
        const val WORDS_AT_ONCE = 3

        /** In milliseconds. */
        const val OPEN_FOR = 900_000L

        val ANSWER =
            """
            The loader is faster now:

            - **Beat:** a new row starts every 80 ms, before it was 95 ms
            - **Slide:** still 140 ms, so each tile moves as smoothly as before
            - **Cycle:** 1,280 ms for a full pass

            ```swift
            let beat = 80.0
            let slide = 140.0
            ```

            All 12 tests pass. If it looks too fast on a phone, `beat` is the only number to change.
            """.trimIndent()

        const val QUESTION = """
            {"sessionId":"s","questionId":"{id}","toolCallId":"{id}","source":"native_dialog","blocking":true,
            "expiresAt":{end},"questions":[{"id":"q0","prompt":"Which loader should a working row show?","header":
            "Loader","multiSelect":false,"options":[{"id":"o0","label":"Run stream (Recommended)","description":
            "The same as on the desktop"},{"id":"o1","label":"Agent puzzle","description":"As it is today"}],
            "allowOther":true}]}
        """

        const val APPROVAL = """
            {"sessionId":"s","executionId":"s","toolCall":{"toolCallId":"{id}","title":"Run: pnpm test:ios","kind":
            "execute","status":"pending","rawInput":{"command":"pnpm test:ios","description":"Run the iOS tests"}},
            "options":[{"optionId":"allow_once","name":"Allow once","kind":"allow_once"},{"optionId":"allow_always",
            "name":"Allow for this chat","kind":"allow_always"},{"optionId":"reject_once","name":"Deny","kind":
            "reject_once"}]}
        """

        const val PLAN = """
            {"sessionId":"s","executionId":"s","allowLocalPolicies":false,"toolCall":{"toolCallId":"{id}","title":
            "ExitPlanMode","kind":"switch_mode","status":"pending","rawInput":{"plan":
            "# Make the loader faster\n\n1. Change the beat from 95 to 80 ms\n2. Run the tests\n3. Compare both phones"}},
            "options":[{"optionId":"allow_once","name":"Allow once","kind":"allow_once"},{"optionId":"reject_once",
            "name":"Deny","kind":"reject_once"}]}
        """
    }
}
