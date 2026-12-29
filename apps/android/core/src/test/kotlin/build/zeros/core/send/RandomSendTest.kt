package build.zeros.core.send

import build.zeros.core.CloudFailure
import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceState
import build.zeros.core.auth.exception
import build.zeros.core.live.LiveState
import build.zeros.core.live.text
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.plus
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.jsonObject
import java.io.IOException
import java.net.ConnectException
import java.net.UnknownHostException
import java.time.Instant
import kotlin.coroutines.coroutineContext
import kotlin.random.Random
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/**
 * Everything at once, by chance: what a person taps, what fails, and when. Afterwards all is well again, the person taps
 * what the card offers, and then each message ran once. A seed that fails belongs into a plain test as well.
 *
 * `SEND_SEEDS=1-5000` in the environment runs others.
 */
class RandomSendTest {
    @Test
    fun `no message is lost or runs twice, whatever happens`() {
        val (first, last) = (System.getenv("SEND_SEEDS") ?: SEEDS).split('-').map { it.toInt() }
        for (seed in first..last) runTest { Chance(seed, this).run() }
    }

    private companion object {
        const val SEEDS = "1-400"
    }
}

/** What a person sent, and what they know of it. */
private class Sent(
    val versions: MutableList<String>,
) {
    /** They were told that it is saved. */
    var isSaved = false
    var isDeleted = false

    /** Nobody could tell them what came of a tap, because the app was closed at that moment. */
    var isUnclear = false

    /** The card said that the version before had arrived. */
    var hadArrived = false

    /** The session was closed while the message was on its way or at the server, so both are right. */
    var isClosed = false

    /** Nothing changed its place. */
    var isInOrder = true
}

@OptIn(ExperimentalCoroutinesApi::class)
private class Chance(
    private val seed: Int,
    private val test: TestScope,
) {
    private val random = Random(seed)
    private val phone = SendPhone(test)
    private val server = phone.server

    /** Goes on while the app is closed. */
    private val world = test.backgroundScope + SupervisorJob(test.backgroundScope.coroutineContext.job)
    private val log = mutableListOf<String>()
    private val sent = mutableListOf<Sent>()

    /** What an agent got to read, in this order. */
    private val ran = mutableListOf<String>()

    /** What waited when the person tapped Stop, until they say "go on". */
    private var held = emptySet<String>()
    private var lastDeleted: Sent? = null

    private var isClosing = false

    /** The session is being closed, so nothing leaves. */
    private var isHeld = false

    /** The session stands among the closed ones. The server would take a message for it all the same. */
    private var isShut = false

    /** How often the person said "go on", also for a single one. */
    private var goOns = 0

    /** What an agent had when the session went on from an earlier message. */
    private val takenOut = mutableSetOf<String>()

    /** By the words of a message, the one of the session that it is said instead of. */
    private val replaced = mutableMapOf<String, String>()
    private var isWell = false
    private var isNetworkUp = true
    private var isStreamUp = true
    private var count = 0

    /** Thrown inside the app, nobody would see it. */
    private var failure: AssertionError? = null

    private fun chance(percent: Int) = random.nextInt(100) < percent

    private fun millis(most: Int) = random.nextInt(most + 1).milliseconds

    private fun note(text: String) {
        log += "${test.currentTime} $text"
    }

    private fun require(
        isTrue: Boolean,
        what: () -> String,
    ) {
        if (isTrue) return
        val first = failure ?: AssertionError("seed $seed: ${what()}\n${log.takeLast(LINES).joinToString("\n")}")
        failure = first
        throw first
    }

    fun run() {
        server.way = ::carry
        phone.saved.time = { if (isWell) Duration.ZERO else millis(150) }
        phone.files = MessageFiles { _, content -> prepared(content) }
        phone.takeOut = ::takeOut
        phone.open = ::open
        world.launch { work() }
        world.launch { tell() }
        repeat(random.nextInt(10, 60)) {
            act()
            phone.wait(if (chance(60)) millis(700) else millis(15_000))
            failure?.let { throw it }
        }
        heal()
        judge()
    }

    // The network

    private suspend fun carry(
        request: HttpRequest,
        reply: suspend (HttpRequest) -> HttpResponse,
    ): HttpResponse {
        val body = request.body?.decodeToString()?.takeIf { request.url.endsWith("/prompts") }
        val message = body?.let { WireJson.parseToJsonElement(it).jsonObject }
        val text = message?.let { FakePrompts.Item("", body, 0, 0, WorkspaceState.Running).text }
        val name = text?.let { "post $it" } ?: request.url.substringAfterLast('/').substringBefore('?')
        if (text != null) {
            val isRepeat = server.items.any { it.id == message.text("userMessageId") }
            require(text !in held || isRepeat) { "$text left although it was held by a Stop" }
            require(!isHeld || isRepeat) { "$text left while its session was being closed" }
            require(!isShut || isRepeat) { "$text left for a closed session" }
            require(isRepeat || phone.workspace.value?.archivedAt == null) { "$text left for an archived workspace" }
        }
        if (!isNetworkUp) {
            delay(millis(300))
            note("$name: no network")
            throw if (chance(50)) UnknownHostException() else ConnectException()
        }
        val fault = if (isWell) FINE else random.nextInt(100)
        note("$name leaves")
        return when {
            fault < 6 -> {
                delay(millis(2_000))
                note("$name: lost before")
                throw IOException()
            }

            fault < 14 -> {
                delay(millis(500))
                val refusal = REFUSALS.random(random)
                note("$name: ${refusal.first} ${refusal.second}")
                val wait = mapOf("retry-after" to "${random.nextInt(20)}").filter { chance(50) }
                throw HttpResponse(refusal.first, wait, refusal.second.encodeToByteArray()).exception(Instant.EPOCH)
            }

            fault < 24 -> {
                // It arrives, at the latest a moment after nobody waits for it any more.
                val there = arrival(name, request, reply)
                delay(millis(1_000))
                if (chance(50)) there.join()
                note("$name: answer lost")
                throw IOException()
            }

            else -> {
                val answer = arrival(name, request, reply).await().getOrThrow()
                delay(millis(if (isWell) 0 else 600))
                answer
            }
        }
    }

    /** What has left arrives, also when the app is closed. */
    private fun arrival(
        name: String,
        request: HttpRequest,
        reply: suspend (HttpRequest) -> HttpResponse,
    ) = world.async {
        delay(millis(if (isWell) 0 else 1_900))
        runCatching { reply(request) }.also { note("$name arrives: ${it.exceptionOrNull()?.message ?: "fine"}") }
    }

    private suspend fun prepared(content: MessageContent): MessageContent {
        val luck = if (isWell) FINE else random.nextInt(100)
        note("the files of ${content.text} leave with $luck")
        delay(if (luck < 10) 10.minutes else millis(3_000))
        if (luck < 20) throw CloudFailure(CloudFailure.Reason.Unreachable)
        if (luck < 30) throw CloudFailure(CloudFailure.Reason.Refused)
        return MessageContent(content.text)
    }

    /** Opens the session on the server, and says whether it was closed. */
    private suspend fun open(): Boolean {
        if (!isShut) return false
        if (!isNetworkUp) throw CloudFailure(CloudFailure.Reason.Unreachable)
        val luck = if (isWell) FINE else random.nextInt(100)
        note("opening the session leaves with $luck")
        delay(millis(if (isWell) 0 else 2_000))
        if (luck < 10) throw CloudFailure(CloudFailure.Reason.Refused)
        if (luck in 20..<40) isShut = false
        if (luck < 40) throw CloudFailure(CloudFailure.Reason.Unreachable)
        isShut = false
        return true
    }

    /** Over the live connection, which loses it or its answer as well. */
    private suspend fun takeOut(id: String) {
        val text = server.items.find { it.id == id }?.text
        if (!isNetworkUp) throw CloudFailure(CloudFailure.Reason.Unreachable)
        val fault = if (isWell) FINE else random.nextInt(100)
        note("take out $text leaves with $fault")
        if (fault < 5) throw CloudFailure(CloudFailure.Reason.Refused)
        if (fault < 15) {
            delay(millis(1_000))
            throw CloudFailure(CloudFailure.Reason.Unreachable)
        }
        val there =
            world.async {
                delay(millis(if (isWell) 0 else 1_900))
                runCatching { arriveTakenOut(id) }
            }
        if (fault < 30) {
            delay(millis(1_000))
            if (chance(50)) there.join()
            note("take out $text: answer lost")
            throw CloudFailure(CloudFailure.Reason.Unreachable)
        }
        there.await().getOrThrow()
        delay(millis(if (isWell) 0 else 600))
    }

    private fun arriveTakenOut(id: String) {
        val instead = replaced.filterValues { it == id }.keys
        val gone = server.takeOut(id)
        note("taken out: ${gone.map { gone -> server.items.first { it.id == gone }.text }}")
        require(server.items.none { it.id in gone && it.text in instead }) { "$instead was taken out as well" }
        takenOut += server.items.filter { it.id in gone }.map { it.text }
        phone.chat -= gone
    }

    // The workspace

    /** One turn after the other, as the machine does it. */
    private suspend fun work() {
        while (true) {
            delay(200.milliseconds + millis(if (isWell) 500 else 3_000))
            when (server.workspaceState) {
                WorkspaceState.Starting -> {
                    finishStart()
                }

                WorkspaceState.Running -> {
                    turn()
                }

                else -> {}
            }
        }
    }

    private fun finishStart() {
        val luck = if (isWell) FINE else random.nextInt(100)
        note("the start ends with $luck")
        when {
            luck < 10 -> {
                server.failStart()
                become(WorkspaceState.Failed)
            }

            luck < 20 -> {
                become(WorkspaceState.Failed)
            }

            else -> {
                become(WorkspaceState.Running)
            }
        }
    }

    private fun turn() {
        val open = server.items.filter { !it.state.isOver }
        val head = open.firstOrNull()
        val luck = if (isWell) FINE else random.nextInt(100)
        when {
            head == null -> {
                if (luck < 5) become(WorkspaceState.Stopped)
            }

            head.state == PromptState.Queued && luck < 5 -> {
                end(head, PromptState.Failed)
            }

            head.state == PromptState.Queued && luck < 20 -> {
                head.state = PromptState.Inboxed
            }

            head.state == PromptState.Queued || head.state == PromptState.Inboxed -> {
                begin(head)
            }

            head.isCancelRequested -> {
                end(head, PromptState.Cancelled)
            }

            luck < 40 -> {
                open
                    .drop(
                        1,
                    ).firstOrNull { it.state != PromptState.Accepted }
                    ?.takeIf { it.isSteer }
                    ?.let(::begin)
            }

            luck < 45 -> {
                end(head, PromptState.Failed)
            }

            luck < 50 -> {
                end(head, PromptState.Interrupted)
            }

            else -> {
                end(head, PromptState.Completed)
            }
        }
    }

    private fun begin(item: FakePrompts.Item) {
        note("the agent begins with ${item.text}")
        item.state = PromptState.Accepted
        item.begun = true
        phone.chat += item.id
        require(item.text !in ran) { "${item.text} ran twice" }
        val before = replaced[item.text]
        require(before == null || before !in phone.chat) { "${item.text} ran after what it was said instead of" }
        ran += item.text
    }

    private fun end(
        item: FakePrompts.Item,
        state: PromptState,
    ) {
        note("${item.text} ends as $state")
        item.state = state
    }

    private fun become(state: WorkspaceState) {
        note("the workspace is $state")
        phone.become(state, runs = false)
    }

    /** Someone puts the workspace away, or takes it back. */
    private fun archive() {
        val isArchived = !server.isArchived && server.workspaceState == WorkspaceState.Running
        note("archived: $isArchived")
        server.isArchived = isArchived
        if (isArchived) {
            server.stop()
            for (item in server.items.filterNot { it.state.isOver }) end(item, PromptState.Cancelled)
            become(WorkspaceState.Stopped)
        }
        world.launch {
            delay(millis(1_000))
            showArchive()
        }
    }

    private fun showArchive() {
        phone.workspace.value =
            phone.workspace.value?.copy(archivedAt = "2026-01-02T00:00:00.000Z".takeIf { server.isArchived })
    }

    /** The live connection, which is late and at times silent. */
    private suspend fun tell() {
        while (true) {
            delay(if (isWell) 100.milliseconds else millis(2_500))
            if (!phone.isOpen) continue
            phone.live.value = live.takeIf { isStreamUp && isNetworkUp }
            if (server.isArchived != (phone.workspace.value?.archivedAt != null) && chance(30)) showArchive()
            if (chance(50)) phone.sender.shows(phone.chat.toSet())
        }
    }

    /** As the server works it out. */
    private val live: LiveState
        get() {
            val head = server.items.firstOrNull { !it.state.isOver }
            val last = server.items.lastOrNull()
            return when {
                head?.state == PromptState.Queued || head?.state == PromptState.Inboxed -> LiveState.Queued
                head?.isCancelRequested == true -> LiveState.Stopping
                head != null -> LiveState.Working
                last?.state == PromptState.Failed || last?.state == PromptState.Interrupted -> LiveState.Failed
                last?.startFailed == true -> LiveState.Failed
                else -> LiveState.Idle
            }
        }

    // The person, and what else happens

    private fun act() {
        when (random.nextInt(100)) {
            in 0..<20 -> send()
            in 20..<24 -> replace()
            in 24..<31 -> edit()
            in 31..<38 -> delete()
            in 38..<41 -> undo()
            in 41..<45 -> move()
            in 45..<50 -> sendNow()
            in 50..<57 -> stop()
            in 57..<62 -> resume()
            in 62..<68 -> row { it.reason is WaitReason.Problem }?.let { row -> retry(row) }
            in 68..<71 -> tap("check") { check() }
            in 71..<73 -> tap("check the Stop") { checkStop() }
            in 73..<82 -> restart()
            in 82..<85 -> others()
            in 85..<88 -> othersStop()
            in 88..<91 -> network()
            in 91..<93 -> flip("the stream is up") { isStreamUp = !isStreamUp }
            in 93..<96 -> flip("the disk is full") { phone.saved.isFull = !phone.saved.isFull }
            96 -> flip("the disk can't be read") { phone.saved.isUnreadable = !phone.saved.isUnreadable }
            97 -> flip("the session can't be read") { phone.isChatReadable = !phone.isChatReadable }
            98 -> archive()
            else -> if (chance(50)) close() else shut()
        }
    }

    private fun flip(
        what: String,
        change: () -> Unit,
    ) {
        note("$what, or not any more")
        change()
    }

    private fun network() {
        isNetworkUp = !isNetworkUp
        note("network: $isNetworkUp")
        // The phone doesn't always notice.
        if (isNetworkUp || chance(60)) phone.isOnline.value = isNetworkUp
    }

    private fun row(isIt: (QueueRow) -> Boolean): QueueRow? =
        if (phone.isOpen) {
            phone.state.rows
                .filter(isIt)
                .randomOrNull(random)
        } else {
            null
        }

    private fun sent(text: String): Sent = sent.first { text in it.versions }

    /** Does something in the app. [heard] runs only if the app lives long enough to say what came of it. */
    private fun <T> tap(
        what: String,
        unheard: () -> Unit = {},
        heard: (T) -> Unit = {},
        action: suspend ChatSender.() -> T,
    ) {
        if (!phone.isOpen) return
        note(what)
        val sender = phone.sender
        world.launch {
            try {
                val result = sender.action()
                note("$what: $result")
                heard(result)
            } catch (_: CancellationException) {
                coroutineContext.ensureActive()
                note("$what: the app is gone")
                unheard()
            }
        }
    }

    private fun send() {
        if (!phone.isOpen) return
        val text = "t${++count}"
        val new = Sent(mutableListOf(text))
        val luck = random.nextInt(100)
        val place =
            when {
                luck < 80 -> SendPlace.Last
                luck < 90 -> SendPlace.ThisTurn
                else -> SendPlace.First
            }
        new.isInOrder = place == SendPlace.Last
        // From now on it can run.
        new.isUnclear = true
        sent += new
        if (place == SendPlace.Last) goOn()
        tap<SendResult>("send $text $place", heard = {
            new.isUnclear = false
            new.isSaved = it is SendResult.Saved
            // Nothing says that it was sent, so it must never run.
            new.isDeleted = it !is SendResult.Saved
        }) { send(content(text), SendPhone.OPTIONS, place) }
    }

    /** Says one that an agent had in other words. */
    private fun replace() {
        val item = server.items.filter { it.id in phone.chat && "other" !in it.id }.randomOrNull(random)
        if (item == null || !phone.isOpen) return send()
        val text = "r${++count}"
        // It goes before all that waits.
        val new = Sent(mutableListOf(text)).apply { isInOrder = false }
        new.isUnclear = true
        sent += new
        replaced[text] = item.id
        goOn()
        tap<SendResult>("say $text instead of ${item.text}", heard = {
            new.isUnclear = false
            new.isSaved = it is SendResult.Saved
            new.isDeleted = it !is SendResult.Saved
        }) { send(content(text).copy(expectedRevision = 1), SendPhone.OPTIONS, replaces = item.id) }
    }

    private fun content(text: String) = MessageContent(text, waitsForFiles = chance(10))

    /** Also what the card doesn't show, because it is just leaving. */
    private fun anyMessage(): Pair<String, String>? {
        if (!phone.isOpen) return null
        val rows = phone.state.rows.map { it.message.id to it.message.content.text }
        return (rows + phone.state.outgoing.map { it.id to it.content.text }).randomOrNull(random)
    }

    private fun edit() {
        val (id, old) = anyMessage() ?: return
        val message = sent(old)
        val new = "${message.versions.first()}v${++count}"
        val leaves = chance(25)
        val time = millis(4_000)
        var isUnderWay = false
        tap<SendResult?>("edit $old as $new", unheard = { if (isUnderWay) message.isUnclear = true }, heard = {
            isUnderWay = false
            if (it !is SendResult.Saved) message.versions -= new
        }) {
            val own = edit(id) ?: return@tap null
            note("changing $old")
            delay(time)
            if (leaves) {
                leaveEdit()
                return@tap null
            }
            // From here on either of them can run.
            isUnderWay = true
            message.versions += new
            saveEdit(content(new), SendPhone.OPTIONS, own.id)
        }
    }

    private fun delete() {
        val (id, text) = anyMessage() ?: return
        val message = sent(text)
        tap("delete $text", unheard = { message.isUnclear = true }, heard = { isGone: Boolean ->
            if (isGone) {
                message.isDeleted = true
                lastDeleted = message
                val last = message.versions.last()
                require(last !in ran || last in takenOut) { "$text was deleted after it ran" }
                if (last in takenOut) message.hadArrived = true
            }
        }) { delete(id) }
    }

    private fun undo() {
        val message = lastDeleted ?: return
        // What came after it may have gone meanwhile, and so may the Stop.
        message.isInOrder = false
        held -= message.versions.toSet()
        tap("undo", unheard = { message.isUnclear = true }, heard = { _: Unit ->
            val state = phone.state
            val back = state.rows.map { it.message.content.text } + state.outgoing.map { it.content.text }
            if (message.versions.last() in back) message.isDeleted = false
        }) { undoDelete() }
    }

    private fun move() {
        val row = row { it.message.isHere } ?: return
        val other = row { true }?.message
        val text = row.message.content.text
        sent(text).isInOrder = false
        tap("move $text before ${other?.content?.text}") { move(row.message.id, other?.id) }
    }

    private fun sendNow() {
        val row = row { it.message.state == QueuedMessage.State.Waiting } ?: return
        val text = row.message.content.text
        sent(text).isInOrder = false
        goOn()
        tap("send $text now") { sendNow(row.message.id) }
    }

    private fun stop() {
        if (!phone.isOpen || !phone.state.isReady) return
        val isKept = !phone.saved.isFull
        held = if (isKept) sent.flatMap { it.versions }.toSet() - ran.toSet() else emptySet()
        tap("stop") { stop() }
    }

    private fun resume() {
        goOn()
        tap("resume") { resume() }
    }

    private fun goOn() {
        held = emptySet()
        goOns++
    }

    /** Closes the session, and thinks better of it or not. After that it goes on, as if it was opened again. */
    private fun close() {
        if (!phone.isOpen || isClosing) return
        isClosing = true
        val isUndone = chance(40)
        val time = millis(6_000)
        tap("close", unheard = { isClosing = false }, heard = { cleared: Cleared? ->
            isClosing = false
            if (cleared != null && cleared != Cleared.NotSaved) closed(cleared)
        }) {
            hold(true)
            isHeld = phone.sender === this
            delay(time)
            val cleared = if (isUndone) null else clear()
            if (phone.sender === this) isHeld = false
            if (cleared == null || cleared == Cleared.NotSaved) hold(false)
            cleared
        }
    }

    /** Closes a session that stays among the closed ones, and brings it back or not. The next message opens it again. */
    private fun shut() {
        if (!phone.isOpen || isShut || isClosing) return
        val isUndone = chance(40)
        val time = millis(6_000)
        val before = goOns
        val there = sent.toList()
        tap("shut", heard = { _: Unit -> }) {
            val isNew = pause()
            note("shut, and something waited: $isNew")
            // What the person wrote since then opens it again.
            if (phone.sender !== this || goOns != before) return@tap
            isShut = true
            val isKept = isNew && !phone.saved.isFull
            if (isKept) held = there.flatMap { it.versions }.toSet() - ran.toSet()
            if (!isUndone) return@tap
            delay(time)
            isShut = false
            if (!isNew) return@tap
            goOn()
            resume()
        }
    }

    private fun closed(cleared: Cleared) {
        val state = phone.state
        val left = state.rows.map { it.message.content.text } + state.outgoing.map { it.content.text }
        lastDeleted = null
        for (message in sent.filterNot { it.isDeleted }) {
            val isThere = message.versions.any { it in left || it in ran }
            require(!isThere || cleared == Cleared.NotAll || message.versions.any { it in ran }) { "$left is left" }
            if (isThere || message.isUnclear) message.isClosed = true else message.isDeleted = true
        }
        if (chance(50)) server.stop()
    }

    private fun retry(row: QueueRow) {
        if (row.isTakenOut) return
        held -= row.message.content.text
        goOns++
        tap("try ${row.message.content.text} again") { retry(row.message.id) }
    }

    /** An agent had begun with it when the session went on from an earlier one. The app leaves that to the person. */
    private val QueueRow.isTakenOut: Boolean
        get() = message.content.text in takenOut && reason == WaitReason.Problem(SendProblem.NotDelivered, null)

    private fun restart() {
        if (phone.isOpen) {
            note("the app is closed")
            phone.close()
            isHeld = false
            // A Stop may not have been saved yet.
            held = emptySet()
            if (chance(50)) return
        }
        note("the app is opened")
        phone.start()
    }

    private fun others() {
        if (server.workspaceState == WorkspaceState.Failed) return
        val text = "o${++count}"
        note("someone else sends $text")
        server.others(text)
        if (server.workspaceState == WorkspaceState.Stopped) server.onWake()
    }

    private fun othersStop() {
        note("someone else stops")
        server.stop()
    }

    // The end

    private fun heal() {
        note("all is well")
        isWell = true
        isNetworkUp = true
        isStreamUp = true
        phone.isOnline.value = true
        phone.isChatReadable = true
        phone.saved.isFull = false
        phone.saved.isUnreadable = false
        server.isArchived = false
        showArchive()
        server.asked.clear()
        held = emptySet()
        if (!phone.isOpen || chance(50)) {
            isHeld = false
            phone.start()
        }
        repeat(MOST_ROUNDS) {
            phone.wait(1.minutes)
            failure?.let { throw it }
            tapWhatIsOffered()
            val isDone = phone.state.rows.isEmpty() && phone.state.outgoing.isEmpty()
            if (isDone && phone.state.isReady && server.items.all { it.state.isOver || "other" in it.id }) return
        }
        require(false) { "it never comes to an end: ${phone.card} ${phone.bubbles} ${phone.state.stop}" }
    }

    private fun tapWhatIsOffered() {
        val state = phone.state
        if (state.stop == StopState.Unsure) tap("check the Stop") { checkStop() }
        if (state.editing != null) tap("leave the change") { leaveEdit() }
        for (row in state.rows) {
            val reason = row.reason
            val text = row.message.content.text
            when {
                row.isTakenOut -> {
                    sent(text).hadArrived = true
                    tap("don't send $text again") { delete(row.message.id) }
                }

                reason is WaitReason.Problem && reason.problem == SendProblem.EarlierVersionArrived -> {
                    sent(text).hadArrived = true
                    tap("don't send $text") { delete(row.message.id) }
                }

                reason is WaitReason.Problem -> {
                    retry(row)
                }

                reason == WaitReason.Unsure -> {
                    tap("check") { check() }
                }

                else -> {}
            }
        }
        if (state.isPaused) resume()
        // With another card, because someone else's message waits there as well.
        val isStuck = state.rows.any() && state.rows.none { it.reason is WaitReason.Problem }
        if (isStuck && server.workspaceState == WorkspaceState.Failed) server.onWake()
    }

    private fun judge() {
        for (message in sent) {
            val runs = ran.filter { it in message.versions }
            val last = message.versions.last()
            val expected =
                when {
                    message.isUnclear || message.isClosed -> continue

                    // The person can have changed one that an agent had begun with.
                    message.versions.size > 1 && message.versions.any { it in takenOut } -> continue

                    message.isDeleted && !message.hadArrived -> emptyList()

                    message.hadArrived -> continue

                    else -> listOf(last)
                }
            require(runs == expected) { "of ${message.versions} ran $runs instead of $expected" }
        }
        for (message in sent) {
            val runs = ran.filter { it in message.versions && it !in takenOut }
            require(runs.size <= 1) { "of ${message.versions} ran $runs" }
        }
        val inOrder = sent.filter { it.isInOrder }.flatMap { it.versions }
        val order = ran.filter { it in inOrder }
        assertEquals(inOrder.filter { it in order }, order, "seed $seed\n${log.takeLast(LINES).joinToString("\n")}")
    }

    private companion object {
        const val FINE = 99
        const val LINES = 150
        const val MOST_ROUNDS = 60
        val REFUSALS =
            listOf(
                503 to """{"error":"maintenance"}""",
                503 to "<html>",
                500 to "{}",
                429 to """{"error":{"code":"rate_limited"}}""",
                401 to """{"error":{"code":"unauthorized"}}""",
                409 to """{"error":{"code":"actor_busy"}}""",
                409 to """{"error":{"code":"agent_login_required","agent":"claude","loginRequiredFrom":"self"}}""",
            )
    }
}
