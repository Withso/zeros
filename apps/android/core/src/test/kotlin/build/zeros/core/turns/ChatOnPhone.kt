package build.zeros.core.turns

import build.zeros.core.link.LinkPhone
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.serialization.json.JsonObject
import kotlin.time.Duration

/** A phone that looks at one chat, and the machine that the chat's agent runs on. */
@OptIn(ExperimentalCoroutinesApi::class)
internal class ChatOnPhone(
    private val test: TestScope,
) {
    val phone = LinkPhone(test)
    val agent = LiveAgent(phone.link, "chat", "claude", phone.scope)
    val now get() = agent.now.value
    val tasks get() = now.background?.tasks?.map { it.id }

    private var screen = look()

    fun look(): Job {
        screen = test.backgroundScope.launch { agent.now.collect {} }
        test.runCurrent()
        return screen
    }

    fun leave() = screen.cancel()

    fun wait(time: Duration) {
        test.advanceTimeBy(time)
        test.runCurrent()
    }

    /** The link opens, and the agent runs. */
    fun open(
        isInTurn: Boolean = false,
        tasks: List<String> = emptyList(),
    ) {
        phone.open("chat")
        loaded(phone.received().single(), isInTurn, tasks)
    }

    fun answer(
        isInTurn: Boolean,
        tasks: List<String> = emptyList(),
        isWaiting: Boolean = false,
        execution: String = "session-1",
    ): String {
        val snapshot = """{"tasks":$tasks,"waiting":$isWaiting}"""
        return """"agentId":"claude","sessionId":"$execution","executionId":"$execution",""" +
            """"promptActive":$isInTurn,"response":{"backgroundTasks":$snapshot}"""
    }

    fun loaded(
        asked: JsonObject,
        isInTurn: Boolean = false,
        tasks: List<String> = emptyList(),
        isWaiting: Boolean = false,
        execution: String = "session-1",
    ) {
        phone.machine.answer(asked, "AGENT_SESSION_LOADED", answer(isInTurn, tasks, isWaiting, execution))
        test.runCurrent()
    }

    fun refuse(
        asked: JsonObject,
        code: String,
    ) {
        phone.machine.answer(asked, "AGENT_ERROR", """"agentId":"claude","code":"$code","message":"No"""")
        test.runCurrent()
    }

    fun update(
        update: String,
        chatId: String = "chat",
        execution: String = "session-1",
    ) = phone.say(
        """{"type":"AGENT_SESSION_UPDATE","source":"engine","agentId":"claude","chatId":"$chatId",""" +
            """"executionId":"$execution","notification":{"sessionId":"$execution","update":$update}}""",
    )

    fun turn(
        id: String,
        state: String,
        chatId: String = "chat",
        execution: String = "session-1",
    ) = update(
        """{"sessionUpdate":"turn_state","turnId":"$id","state":"$state","startedAt":1}""",
        chatId,
        execution,
    )

    fun background(
        vararg tasks: String,
        isWaiting: Boolean = false,
        activity: String? = null,
    ) {
        val state = activity?.let { """{"state":"$it","startedAt":1}""" }
        update(
            """{"sessionUpdate":"background_tasks_update","tasks":${tasks.toList()},"waiting":$isWaiting,""" +
                """"activity":$state}""",
        )
    }

    fun workflow(status: String) =
        update("""{"sessionUpdate":"workflow_progress_update","workflows":[{"runId":"w","status":"$status"}]}""")

    companion object {
        fun task(id: String) =
            """{"taskId":"$id","name":"Task $id","taskType":"local_bash","command":"run $id",""" +
                """"startedAt":5,"updatedAt":6}"""
    }
}
