package build.zeros.core.relay

import kotlinx.coroutines.runBlocking
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.nio.ByteBuffer

fun main(args: Array<String>) {
    val root = File(args[0]).canonicalFile
    val source = root.resolve("packages").resolve("protocol").resolve("src")
    val tsx = root.resolve("node_modules/.bin/tsx").canonicalPath
    val process =
        ProcessBuilder(
            tsx,
            args[1],
            source.absolutePath,
        ).redirectError(File("/dev/null")).start()
    val input = DataInputStream(process.inputStream)
    val output = DataOutputStream(process.outputStream)

    fun send(bytes: ByteArray) {
        output.writeInt(bytes.size)
        output.write(bytes)
        output.flush()
    }

    fun read(): ByteArray = ByteArray(input.readInt().also { check(it in 0..65560) }).also(input::readFully)
    val cases =
        listOf(
            "exchange",
            "bad-in",
            "bad-out",
            "large-in",
            "large-out",
            "late-in",
            "late-out",
            "replay-in",
            "replay-out",
            "ended",
            "wrong-binding",
            "expired-pass",
            "wrong-controller",
            "pass-reuse",
            "wrong-epoch",
            "grant-expiry",
            "reentry",
            "recovery",
            "ended-later",
            "late-handshake",
        )
    try {
        for (mode in cases) {
            try {
                runBlocking {
                    val device = testSigner("controller-vector")
                    val pin = testPin(testSigner("host-vector"), device)
                    send(mode.encodeToByteArray())
                    val certificate = RelayKeyRotation(pin).verify(parseObject(read()), NOW)
                    val pass = RelayPass.read(pin, parseObject(read()), NOW)
                    val id = RelayRecord(42uL, 1)
                    var elapsed = 0L
                    val start = certificate.begin(NOW) { elapsed }
                    send(id.handshake(start.message))
                    val response = id.readHandshake(read())
                    if (mode == "late-handshake") {
                        elapsed = 10000
                        check(runCatching { start.finish(response) }.isFailure)
                        elapsed = 0
                        check(runCatching { start.finish(response) }.isFailure)
                        return@runBlocking
                    }
                    val session = start.finish(response)
                    check(session.binding.contentEquals(read()))
                    val stream = RelayStream(id, session, ReassemblyBudget())
                    val admission = RelayAdmission(session, certificate, pass, device, { NOW }, { elapsed })

                    fun packet(bytes: ByteArray): ByteArray {
                        stream.queue(
                            Lane.Control,
                            ByteBuffer
                                .allocate(bytes.size + 4)
                                .putInt(bytes.size)
                                .put(bytes)
                                .array(),
                        )
                        return checkNotNull(stream.next())
                    }

                    fun receive() = parseObject(checkNotNull(stream.receive(read())).drop(4).toByteArray())
                    val intro = packet(admission.introduce())
                    if (mode == "bad-in") intro[0]++
                    send(if (mode == "large-in") ByteArray(65560) else intro)
                    if (mode == "replay-in") send(intro)
                    if (mode in listOf("bad-in", "large-in", "replay-in")) return@runBlocking
                    if (mode == "late-out") elapsed = 15000
                    if (mode in listOf("bad-out", "large-out", "late-out")) {
                        check(runCatching { admission.answer(receive()) }.isFailure && !session.active)
                        return@runBlocking
                    }
                    val hello = admission.answer(receive())
                    if (mode == "replay-out") {
                        check(runCatching { receive() }.isFailure && !session.active)
                        return@runBlocking
                    }
                    send(packet(hello))
                    if (mode == "late-in") return@runBlocking
                    val reply = receive()
                    if (mode in
                        setOf(
                            "wrong-binding",
                            "expired-pass",
                            "wrong-controller",
                            "pass-reuse",
                            "wrong-epoch",
                            "grant-expiry",
                        )
                    ) {
                        check(runCatching { admission.verify(reply) }.isFailure && !session.active)
                        return@runBlocking
                    }
                    val result = admission.verify(reply)
                    if (mode == "ended") {
                        check(result is RelayResult.Ended && !session.active)
                        return@runBlocking
                    }
                    check(result is RelayResult.Welcome && result.session.epoch == 1L)
                    if (mode == "reentry" || mode == "recovery") {
                        check(!session.active)
                        return@runBlocking
                    }
                    if (mode == "ended-later") {
                        check(admission.verify(receive()) is RelayResult.Ended && !session.active)
                        return@runBlocking
                    }
                    stream.admit()
                    val frame = ByteArray(400004) { 3 }
                    ByteBuffer.wrap(frame).putInt(400000)
                    stream.queue(Lane.Bulk, frame)
                    while (true) {
                        while (true) send(stream.next() ?: break)
                        check(stream.receive(read()) == null)
                        val returned = stream.takeBulk()
                        if (returned != null) {
                            check(frame.contentEquals(returned))
                            break
                        }
                    }
                    stream.next()?.let(::send)
                    stream.receive(read())
                    check(stream.endOfInput())
                }
            } catch (_: Exception) {
                error("Relay interop failed: $mode")
            }
        }
        boundCases(::send, ::read)
        send("done".encodeToByteArray())
        check(process.waitFor() == 0)
        println("Relay interop passed (${cases.size} cases)")
    } finally {
        process.destroyForcibly()
    }
}
