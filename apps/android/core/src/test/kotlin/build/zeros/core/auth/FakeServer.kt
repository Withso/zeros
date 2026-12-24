package build.zeros.core.auth

import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.HttpTransport
import build.zeros.core.Organization
import build.zeros.core.WireJson
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import java.io.IOException
import java.security.MessageDigest
import java.util.Base64
import kotlin.test.assertEquals

/** The sign-in provider and the Zeros server for one person, who can hold several sessions. */
internal class FakeServer(
    private val now: () -> Long,
) : HttpTransport {
    class Session(
        val subject: String,
        val id: String,
        var refresh: String,
    )

    val account = "11111111-1111-4111-8111-111111111111"
    var subject = "user_one"
    private var issued = 0
    private val sessions = mutableListOf<Session>()
    private val access = mutableMapOf<String, Session>()
    private var newest: String? = null

    /** The path of every request that arrived. */
    val requests = mutableListOf<String>()
    val revoked = mutableListOf<Pair<String, String>>()
    var lastClient: String? = null
    var challenge: String? = null

    var online = true

    /** What a path answers instead, in order. */
    val answers = mutableMapOf<String, MutableList<Answer>>()

    /** A path that waits until it is completed. */
    val held = mutableMapOf<String, CompletableDeferred<Unit>>()

    /** The identity the next token names instead of the real one. */
    var wrongSubject = false
    var wrongSession = false
    var email = "Fixture@example.invalid"
    var organizations = emptyList<Organization>()

    /** The day from which on the account can't be brought back. Until it is kept, the server refuses everything else. */
    var deletion: String? = null

    /** The server wants to see a sign-in that was made after this one to keep the account. */
    var staleSession: String? = null

    /** The status that every list of workspaces is refused with. */
    var refusedLists: Int? = null

    class Answer(
        val status: Int,
        val body: String = "{}",
        val headers: Map<String, String> = emptyMap(),
    )

    fun answer(
        path: String,
        vararg replies: Answer,
    ) {
        answers.getOrPut(path) { mutableListOf() } += replies
    }

    fun count(path: String): Int = requests.count { it == path }

    override suspend fun send(request: HttpRequest): HttpResponse {
        val path = request.url.substringAfter("://").substringAfter("/")
        if (!online) throw IOException("offline")
        requests += path
        lastClient = request.headers["X-Zeros-Client"]
        held[path]?.await()
        val reply = answers[path]?.removeFirstOrNull()
        if (reply != null) return HttpResponse(reply.status, reply.headers, reply.body.encodeToByteArray())
        if (path.startsWith("$LIST?")) {
            return refusedLists?.let { ok("{}", it) } ?: withSession(request) { """{"workspaces":[]}""" }
        }
        return when (path) {
            AUTHENTICATE -> grant(request.fields())
            REVOKE -> revoke(request)
            ME -> withSession(request) { me() }
            SNAPSHOT -> withSession(request) { """{"cursor":7}""" }
            DELETION -> withSession(request, whileDeleting = true) { scheduledDeletion() }
            RESTORE -> restore(request)
            else -> withSession(request) { "{}" }
        }
    }

    private fun HttpRequest.fields(): Map<String, String> {
        val json = WireJson.parseToJsonElement(requireNotNull(body).decodeToString()) as JsonObject
        return json.mapValues { (it.value as JsonPrimitive).content }
    }

    private fun grant(fields: Map<String, String>): HttpResponse {
        assertEquals(CLIENT, fields["client_id"])
        assertEquals(null, fields["client_secret"])
        val session =
            if (fields["grant_type"] == "authorization_code") {
                val digest =
                    MessageDigest
                        .getInstance(
                            "SHA-256",
                        ).digest(fields.getValue("code_verifier").encodeToByteArray())
                assertEquals(challenge, Base64.getUrlEncoder().withoutPadding().encodeToString(digest))
                Session(subject, "session_${++issued}", "").also { sessions += it }
            } else {
                sessions.firstOrNull { it.refresh == fields["refresh_token"] }
                    ?: return ok("""{"error":"invalid_grant"}""", 400)
            }
        session.refresh = "refresh_${++issued}"
        val named = if (wrongSubject) "user_other" else session.subject
        val claims =
            buildJsonObject {
                put("sub", named)
                put("sid", if (wrongSession) "session_other" else session.id)
                put("client_id", CLIENT)
                put("exp", now() + LIFETIME)
            }
        val payload = Base64.getUrlEncoder().withoutPadding().encodeToString(claims.toString().encodeToByteArray())
        val token = "header.$payload.signature_${++issued}"
        access[token] = session
        newest = token
        val reply =
            buildJsonObject {
                put("access_token", token)
                put("refresh_token", session.refresh)
                if (fields["grant_type"] == "authorization_code") put("authentication_method", "GoogleOAuth")
                putJsonObject("user") {
                    put("id", named)
                    put("email", "fixture@example.invalid")
                    put("email_verified", true)
                }
            }
        return ok(reply.toString())
    }

    private fun revoke(request: HttpRequest): HttpResponse {
        val session = access[request.bearer] ?: return ok("{}", 401)
        val scope = request.fields().getValue("scope")
        revoked += session.id to scope
        sessions.removeAll { if (scope == "all") it.subject == session.subject else it === session }
        return ok("{}")
    }

    private fun withSession(
        request: HttpRequest,
        whileDeleting: Boolean = false,
        body: () -> String,
    ): HttpResponse {
        val session = access[request.bearer]
        return when {
            session !in sessions -> refusal("session_revoked", 401)
            deletion != null && !whileDeleting -> refusal("account_deleted", 401)
            else -> ok(body())
        }
    }

    private fun scheduledDeletion() =
        deletion?.let { """{"deletion":{"id":"$DELETION_ID","state":"scheduled","purgeAfter":"$it"}}""" }
            ?: """{"deletion":null}"""

    private fun restore(request: HttpRequest): HttpResponse {
        val session = access[request.bearer]
        assertEquals(DELETION_ID, request.fields()["requestId"])
        return when {
            session !in sessions -> refusal("session_revoked", 401)
            session?.id == staleSession -> refusal("reauthentication_required", 401)
            deletion == null -> refusal("deletion_not_pending", 409)
            else -> scheduledDeletion().also { deletion = null }.let(::ok)
        }
    }

    private fun refusal(
        code: String,
        status: Int,
    ) = ok("""{"error":{"code":"$code"}}""", status)

    private val HttpRequest.bearer: String get() = headers["Authorization"].orEmpty().removePrefix("Bearer ")

    fun me(): String =
        buildJsonObject {
            putJsonObject("user") {
                put("id", account)
                put("email", email)
            }
            put("organizations", WireJson.encodeToJsonElement(organizations))
        }.toString()

    fun endEverySession() = sessions.clear()

    private fun ok(
        body: String,
        status: Int = 200,
    ) = HttpResponse(status, emptyMap(), body.encodeToByteArray())

    companion object {
        const val CLIENT = "client_android"
        const val AUTHENTICATE = "user_management/authenticate"
        const val ME = "v1/me"
        const val REVOKE = "auth/android-revoke"
        const val SNAPSHOT = "v1/auth/snapshot"
        const val DELETION = "v1/account/deletion"
        const val RESTORE = "v1/account/deletion/restore"
        const val DELETION_ID = "22222222-2222-4222-8222-222222222222"
        const val LIST = "v1/cloud-v2/workspaces"
        const val LIFETIME = 3_600L
    }
}
