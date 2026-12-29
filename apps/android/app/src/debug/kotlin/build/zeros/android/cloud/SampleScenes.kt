package build.zeros.android.cloud

import build.zeros.android.cloud.SampleMessages.agent
import build.zeros.android.cloud.SampleMessages.by
import build.zeros.android.cloud.SampleMessages.editing
import build.zeros.android.cloud.SampleMessages.failing
import build.zeros.android.cloud.SampleMessages.failure
import build.zeros.android.cloud.SampleMessages.helping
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
            "words" to ::words,
            "helpers" to ::helpers,
            "background" to { background() },
            "failed" to { failed() },
            "stopped" to { stopped(null) },
            "model" to { stopped("model-unavailable") },
            "expired" to { stopped("session-expired") },
            "limit" to { stopped("rate-limited") },
            "long" to { cloud.say(chat, *history(TURNS)) },
            "question" to { ask("questionId", "AGENT_QUESTION_REQUEST", QUESTION) },
            "approval" to { ask("permissionId", "AGENT_PERMISSION_REQUEST", APPROVAL) },
            "plan" to { ask("permissionId", "AGENT_PERMISSION_REQUEST", PLAN) },
            "elsewhere" to { cloud.status(workspace.chats.last(), LiveState.Waiting) },
            "setup" to { cloud.setup.play(workspace, fails = false) },
            "setup-failed" to { cloud.setup.play(workspace, fails = true) },
            "sleep" to { cloud.sleep(workspace) },
            "wake" to { cloud.wake(workspace) },
            "offline" to { cloud.isOnline = false },
            "online" to { cloud.isOnline = true },
            // What the open page of the pull request finds with its next look.
            "pull-ready" to {
                cloud.github.of(workspace).becomeReady()
                cloud.git.commit(workspace)
            },
            "pull-blocked" to { cloud.github.isMergeBlocked = true },
            "pull-failed" to { cloud.github.of(workspace).failOnSimulator() },
            "pull-conflicts" to { cloud.github.of(workspace).hasConflicts = true },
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
        cloud.say(chat, reading("/workspace/ios/App/PuzzleGlyph.swift"))
        delay(1.seconds)
        cloud.say(chat, agent("The time of a row stands in one place, so I change it there."))
        delay(1.seconds)
        val file = "/workspace/ios/App/PuzzleGlyph.swift"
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

    private suspend fun words() {
        cloud.say(chat, person("now make the loader a little faster"))
        cloud.status(chat, LiveState.Working)
        val id = UUID.randomUUID().toString()
        for (word in Regex("\\S+").findAll(ANSWER)) {
            delay(300.milliseconds)
            if (chat.state != LiveState.Working) return
            cloud.stream(chat, agent(ANSWER.take(word.range.last + 1), id))
        }
        cloud.say(chat)
        cloud.status(chat, LiveState.Idle)
    }

    /** Two helpers at the same time, of which each uses its tools. */
    private suspend fun helpers() {
        cloud.say(chat, person("review the change from two sides before you open the pull request"))
        cloud.status(chat, LiveState.Working)
        cloud.say(chat, agent("I’ll send out two helpers at the same time."))
        val tasks =
            mapOf(
                "Speed" to "Read the loader and say what makes it slow. Change nothing.",
                "Accessibility" to "Check the contrast of the working rows. Change nothing.",
            )
        val helpers = tasks.map { (name, task) -> helping(name, task) }
        cloud.say(chat, *helpers.toTypedArray())
        for (helper in helpers) {
            delay(1.seconds)
            cloud.say(chat, reading("/workspace/App/PuzzleGlyph.swift").by(helper))
        }
        val reports = listOf("Nothing is slow. It draws 16 tiles.", "The contrast is high enough on every ground.")
        tasks.entries.forEachIndexed { index, (name, task) ->
            delay(3.seconds)
            cloud.say(chat, agent(reports[index]).by(helpers[index]))
            cloud.say(chat, helping(name, task, reports[index], helpers[index].id))
        }
        delay(1.seconds)
        cloud.say(chat, agent("Both helpers found nothing to change."))
        cloud.status(chat, LiveState.Idle)
    }

    /** A preview that goes on after the answer. */
    private fun background() {
        val preview = "VITE ready in 612 ms\nLocal  http://localhost:5173\n"
        cloud.say(chat, person("start the preview and keep it running"), running("pnpm dev", "Start the preview", ""))
        cloud.say(chat, agent("The preview runs. See [the rules](${SampleContent.RULES}) for its menus."))
        cloud.background(chat, listOf(SampleTask("preview", "pnpm dev", preview)))
    }

    private fun failed() =
        cloud.say(
            chat,
            person("check the style"),
            failing("pnpm lint:ios", "Run the lint check", "error: variable “waiting” was never used\n"),
            agent("One line was not used any more, so the check failed."),
        )

    /** The agent gave up. */
    private fun stopped(reason: String?) {
        val turn = "${UUID.randomUUID()}"
        cloud.say(chat, person("run the tests on both phones", turn, "failed"), failure(turn, reason))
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
        val sent = frame.replace("{id}", id).replace("{end}", "$expires").replace("{execution}", "execution-${chat.id}")
        cloud.ask(chat, WireJson.parseToJsonElement(sent).jsonObject)
    }

    companion object {
        /** More than the app reads at once. */
        fun history(turns: Int): Array<SampleMessage> =
            Array(turns * 2) { if (it % 2 == 0) person("question ${it / 2}") else agent("answer ${it / 2}") }

        private const val TURNS = 600
        private const val WORDS_AT_ONCE = 3

        /** In milliseconds. */
        private const val OPEN_FOR = 900_000L

        private val ANSWER =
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

        private const val QUESTION = """
            {"sessionId":"{execution}","executionId":"{execution}","questionId":"{id}","toolCallId":"{id}","source":"native_dialog","blocking":true,
            "expiresAt":{end},"questions":[{"id":"q0","prompt":"Which loader should a working row show?","header":
            "Loader","multiSelect":false,"options":[{"id":"o0","label":"Run stream (Recommended)","description":
            "The same as on the desktop"},{"id":"o1","label":"Agent puzzle","description":"As it is today"}],
            "allowOther":true}]}
        """

        private const val APPROVAL = """
            {"sessionId":"{execution}","executionId":"{execution}","toolCall":{"toolCallId":"{id}","title":"Run: pnpm test:ios","kind":
            "execute","status":"pending","rawInput":{"command":"pnpm test:ios","description":"Run the iOS tests"}},
            "options":[{"optionId":"allow_once","name":"Allow once","kind":"allow_once"},{"optionId":"allow_always",
            "name":"Allow for this chat","kind":"allow_always"},{"optionId":"reject_once","name":"Deny","kind":
            "reject_once"}]}
        """

        private const val PLAN = """
            {"sessionId":"{execution}","executionId":"{execution}","allowLocalPolicies":false,"toolCall":{"toolCallId":"{id}","title":
            "ExitPlanMode","kind":"switch_mode","status":"pending","rawInput":{"plan":
            "# Make the loader faster\n\n1. Change the beat from 95 to 80 ms\n2. Run the tests\n3. Compare both phones"}},
            "options":[{"optionId":"allow_once","name":"Allow once","kind":"allow_once"},{"optionId":"reject_once",
            "name":"Deny","kind":"reject_once"}]}
        """
    }
}
