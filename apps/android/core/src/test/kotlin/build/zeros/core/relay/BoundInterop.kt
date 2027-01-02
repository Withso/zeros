package build.zeros.core.relay

import build.zeros.core.auth.Phone
import build.zeros.core.auth.SignOutScope
import build.zeros.core.auth.StoredDevice
import kotlinx.coroutines.test.runTest
import java.nio.ByteBuffer

internal fun boundCases(
    send: (ByteArray) -> Unit,
    read: () -> ByteArray,
) {
    val failures = mutableListOf<String>()
    val modes =
        listOf(
            "challenge",
            "reply",
            "terminal",
            "ended",
            "signout",
            "expired",
            "inbound",
            "resigned",
            "auth-expiry",
            "grant-inbound",
            "active",
        )
    for (mode in modes) {
        try {
            runTest {
                val phone = Phone(this)
                val auth = phone.launch(StoredDevice())
                phone.signIn(auth)
                val device = checkNotNull(auth.deviceSigner(phone.account))
                val pin = testPin(testSigner("host-vector"), device)
                send("bound-$mode".encodeToByteArray())
                send(device.publicKey())
                val certificate = RelayKeyRotation(pin).verify(parseObject(read()), NOW)
                val pass = RelayPass.read(pin, parseObject(read()), NOW)
                val id = RelayRecord(42uL, 1)
                var now = NOW
                val start = RelayChannel.Start(id, certificate, pass, device, ReassemblyBudget(), { now }, { 0 })
                send(start.message)
                val stream = start.finish(read())
                val session =
                    stream.javaClass.getDeclaredField("session").run {
                        isAccessible = true
                        get(stream) as RelaySession
                    }
                check(read().contentEquals(session.binding))

                suspend fun incoming() {
                    check(stream.receive(read()) == null)
                }
                send(checkNotNull(stream.next()))
                if (mode == "challenge") {
                    check(runCatching { incoming() }.isFailure && !stream.active)
                    return@runTest
                }
                incoming()
                send(checkNotNull(stream.next()))
                if (mode == "reply") {
                    check(runCatching { incoming() }.isFailure && !stream.active)
                    return@runTest
                }
                incoming()
                check(stream.result is RelayResult.Welcome)
                incoming()
                val body = """{"type":"read","id":"sample"}""".encodeToByteArray()
                stream.queue(
                    ByteBuffer
                        .allocate(body.size + 4)
                        .putInt(body.size)
                        .put(body)
                        .array(),
                )
                when (mode) {
                    "terminal" -> {
                        check(runCatching { incoming() }.isFailure && !session.active)
                    }

                    "ended" -> {
                        incoming()
                        check(!session.active && stream.result is RelayResult.Ended)
                    }

                    "expired", "grant-inbound" -> {
                        now += 1000
                    }

                    "signout", "inbound", "resigned" -> {
                        auth.signOut(SignOutScope.Current)
                        if (mode == "resigned") phone.signIn(auth)
                    }

                    "auth-expiry" -> {
                        phone.skipped += build.zeros.core.auth.FakeServer.LIFETIME
                    }

                    "active" -> {
                        check(stream.takeBulk() != null && stream.next() != null)
                        return@runTest
                    }
                }
                if (mode == "inbound" || mode == "grant-inbound") check(runCatching { stream.takeBulk() }.isFailure)
                check(runCatching { stream.next() }.isFailure)
                check(runCatching { stream.takeBulk() }.isFailure)
                check(!session.active)
            }
        } catch (_: Throwable) {
            failures.add(mode)
        }
    }
    check(failures.isEmpty()) { "Bound channel failures: $failures" }
    println("Bound channel passed (${modes.size} cases)")
}
