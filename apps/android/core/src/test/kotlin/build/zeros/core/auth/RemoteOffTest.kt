package build.zeros.core.auth

import build.zeros.core.HttpRequest
import build.zeros.core.HttpTransport
import kotlinx.coroutines.Job
import kotlinx.coroutines.job
import kotlinx.coroutines.plus
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertTrue

class RemoteOffTest {
    private fun sameRequest(
        expected: HttpRequest,
        actual: HttpRequest,
    ): Boolean =
        expected.method == actual.method && expected.url == actual.url &&
            expected.headers.toList() == actual.headers.toList() &&
            expected.body.contentEquals(actual.body) && expected.patience == actual.patience &&
            expected.onProtocol == actual.onProtocol

    @Test
    fun detectsChangesAtTheSamePath() {
        val original =
            HttpRequest("POST", "https://example.invalid/list", mapOf("Accept" to "application/json"), byteArrayOf(1))
        val changed =
            listOf(
                HttpRequest("POST", "https://other.invalid/list", original.headers, original.body),
                HttpRequest("GET", original.url, original.headers, original.body),
                HttpRequest("POST", original.url, emptyMap(), original.body),
                HttpRequest("POST", original.url, original.headers, byteArrayOf(2)),
            )
        assertTrue(changed.none { sameRequest(original, it) })
    }

    @Test
    fun refreshAndRestart() =
        runTest {
            val phone = Phone(this)
            val writes = mutableListOf<String?>()
            val vault =
                object : AuthVault by phone.vault {
                    override fun write(record: AuthRecord?) {
                        writes.add(record?.let { Json.encodeToString(it) })
                        phone.vault.write(record)
                    }
                }
            val requests = mutableListOf<HttpRequest>()
            val access = mutableListOf<String>()
            val refresh = mutableListOf<String>()
            val transport =
                HttpTransport { request ->
                    requests.add(request)
                    val reply =
                        try {
                            phone.server.send(request)
                        } catch (_: AssertionError) {
                            error("Unexpected sign-in request")
                        }
                    if (request.url.endsWith(FakeServer.AUTHENTICATE)) {
                        val fields = Json.parseToJsonElement(reply.body.decodeToString()).jsonObject
                        access.add(fields.getValue("access_token").jsonPrimitive.content)
                        refresh.add(fields.getValue("refresh_token").jsonPrimitive.content)
                    }
                    reply
                }
            var process = Job(backgroundScope.coroutineContext.job)
            val now = Phone.START

            fun launch() =
                AuthSession(
                    AuthConfig(Channel.Alpha, "1", FakeServer.CLIENT),
                    transport,
                    vault,
                    phone.accounts,
                    backgroundScope + process,
                    StandardTestDispatcher(testScheduler),
                    Clock.fixed(Instant.ofEpochSecond(now), ZoneOffset.UTC),
                )
            val session = launch()
            val start = session.begin()
            val state = start.substringAfter("state=").substringBefore("&")
            val verifier = checkNotNull(phone.vault.record?.attempt).verifier.value
            session.complete(phone.callback(start))
            phone.server.answer(FakeServer.LIST, FakeServer.Answer(401))
            phone.list(session)
            process.cancel()
            process = Job(backgroundScope.coroutineContext.job)
            val restored = launch()
            assertTrue(restored.restore() is SignInState.SignedIn)
            phone.list(restored)
            restored.signOut(SignOutScope.Current)

            val deadline = now + 600
            val attempt = """{"attempt":{"verifier":"$verifier","state":"$state","deadline":$deadline}}"""
            val account = phone.server.account
            val subject = phone.server.subject
            val payload = Base64.getUrlDecoder().decode(access.first().split('.')[1]).decodeToString()
            val sid =
                Json
                    .parseToJsonElement(payload)
                    .jsonObject
                    .getValue("sid")
                    .jsonPrimitive.content

            fun saved(renewal: String): String {
                val owner = """{"environment":"alpha","accountId":"$account"}"""
                val issued = """"subject":"$subject","sessionId":"$sid","refresh":"$renewal""""
                val bound = """{$issued,"method":"GoogleOAuth","since":$now}"""
                return """{"active":{"account":$owner,"session":$bound}}"""
            }
            val records = listOf(attempt, null, saved(refresh[0]), saved(refresh[1]), saved(refresh[2]), null)
            assertTrue(writes == records)
            for (record in records.filterNotNull()) {
                assertTrue(
                    runCatching {
                        Json.encodeToString(
                            Json.decodeFromString<AuthRecord>(record),
                        ) == record
                    }.getOrDefault(false),
                )
            }

            val client = FakeServer.CLIENT
            val provider = "https://api.workos.com/user_management/authenticate"
            val origin = "https://api-alpha.zeros.build"
            val me = "$origin/v1/me"
            val list = "$origin/v1/cloud-v2/workspaces"

            fun expected(
                url: String,
                index: Int? = null,
                body: String? = null,
            ): HttpRequest {
                val headers =
                    buildMap {
                        if (url != list) put("Accept", "application/json")
                        if (body != null) put("Content-Type", "application/json")
                        put("X-Zeros-Client", "android/alpha/1")
                        if (index != null) put("Authorization", "Bearer " + access[index])
                    }
                return HttpRequest(if (body == null) "GET" else "POST", url, headers, body?.encodeToByteArray())
            }
            val exchange = """"grant_type":"authorization_code","code":"one-time","code_verifier":"$verifier""""

            fun renew(value: String) =
                expected(
                    provider,
                    body = """{"grant_type":"refresh_token","refresh_token":"$value","client_id":"$client"}""",
                )
            val ordered =
                listOf(
                    expected(provider, body = """{$exchange,"client_id":"$client"}"""),
                    expected(me, 0),
                    expected(list, 0),
                    renew(refresh[0]),
                    expected(list, 1),
                    renew(refresh[1]),
                    expected(me, 2),
                    expected(list, 2),
                    expected("$origin/auth/android-revoke", 2, """{"scope":"current"}"""),
                )
            assertTrue(requests.size == ordered.size)
            ordered.indices.forEach { assertTrue(sameRequest(ordered[it], requests[it])) }
        }

    @Test
    fun unchangedVaultAndRequests() =
        runTest {
            val phone = Phone(this)
            val writes = mutableListOf<AuthRecord?>()
            val vault =
                object : AuthVault by phone.vault {
                    override fun write(record: AuthRecord?) {
                        writes.add(record)
                        phone.vault.write(record)
                    }
                }
            val session =
                AuthSession(
                    AuthConfig(Channel.Alpha, "1", FakeServer.CLIENT),
                    phone.server,
                    vault,
                    phone.accounts,
                    backgroundScope,
                    StandardTestDispatcher(testScheduler),
                    Clock.fixed(Instant.ofEpochSecond(Phone.START), ZoneOffset.UTC),
                )
            phone.signIn(session)
            phone.list(session)
            session.signOut(SignOutScope.Current)
            assertTrue(
                writes.size == 4 && writes.first()?.attempt != null && writes[1] == null && writes.last() == null,
            )
            val saved = checkNotNull(writes[2])
            val active = checkNotNull(saved.active)
            val account = Json.encodeToString(phone.account)
            val bound = Json.encodeToString(active.session)
            val original = """{"active":{"account":$account,"session":$bound}}"""
            assertTrue(Json.encodeToString(saved) == original)
            assertTrue(Json.decodeFromString<AuthRecord>(original) == saved)
            assertTrue(
                phone.server.requests ==
                    listOf(FakeServer.AUTHENTICATE, FakeServer.ME, FakeServer.LIST, FakeServer.REVOKE),
            )
        }
}
