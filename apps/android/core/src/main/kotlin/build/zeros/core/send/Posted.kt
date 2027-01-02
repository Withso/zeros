package build.zeros.core.send

import build.zeros.core.AgentId
import build.zeros.core.WireJson
import build.zeros.core.auth.AuthFailure
import build.zeros.core.auth.HttpException
import build.zeros.core.isServerUpdate
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonPrimitive
import java.io.IOException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.UnknownHostException
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException
import kotlin.time.Duration

/** What keeps every message here for now. It passes by itself. */
public enum class Hold {
    Connection,

    /** The server is being updated. */
    Update,

    /** The server asked to come back later. */
    Busy,
    SignIn,
}

/** What one try to send a message proved. */
internal sealed interface Posted {
    class Accepted(
        val receipt: PromptReceipt,
    ) : Posted

    /** The server doesn't have it, and the same request can work later. */
    class NotNow(
        val hold: Hold,
        val retryAfter: Duration? = null,
    ) : Posted

    /** The server doesn't have it, and trying again alone won't help. */
    class Refused(
        val problem: SendProblem,
        val agent: AgentId? = null,
    ) : Posted

    /** The server has another message under this ID. */
    data object Taken : Posted

    data object Stopped : Posted

    /** The server has it or not. */
    data object Lost : Posted

    companion object {
        fun of(failure: Exception): Posted =
            when (failure) {
                is HttpException -> of(failure)

                is AuthFailure -> of(failure)

                // The request goes only over a connection that stands.
                is ConnectException, is UnknownHostException, is NoRouteToHostException,
                is SSLHandshakeException, is SSLPeerUnverifiedException,
                -> NotNow(Hold.Connection)

                is IOException, is IllegalArgumentException -> Lost

                else -> throw failure
            }

        private fun of(failure: AuthFailure): Posted =
            when (failure.reason) {
                AuthFailure.Reason.Unavailable -> NotNow(Hold.Connection)

                AuthFailure.Reason.UpgradeRequired -> NotNow(Hold.SignIn)

                // The sign-in can also end while the answer is on its way.
                else -> Lost
            }

        private fun of(answer: HttpException): Posted =
            when (answer.status) {
                401 -> NotNow(Hold.SignIn)
                400, 422 -> Refused(SendProblem.Refused)
                403, 404 -> Refused(problemOf(answer.code))
                409 -> conflict(answer)
                413 -> Refused(SendProblem.TooLarge)
                429 -> NotNow(Hold.Busy, answer.retryAfter)
                503 -> unavailable(answer)
                else -> Lost
            }

        private fun conflict(answer: HttpException): Posted =
            when (answer.code) {
                "prompt_conflict" -> Taken
                "workspace_stopped" -> Stopped
                "actor_busy", "actor_changed" -> NotNow(Hold.Busy, answer.retryAfter)
                "workspace_unavailable" -> Refused(SendProblem.WorkspaceDidNotStart)
                "agent_login_required" -> Refused(answer.missingLogin, agent(answer.agent))
                "workspace_creator_required" -> Refused(SendProblem.CreatorMissing)
                "chat_agent_mismatch" -> Refused(SendProblem.OtherAgent)
                "conversation_deleted" -> Refused(SendProblem.SessionDeleted)
                "workspace_archived" -> Refused(SendProblem.Archived)
                else -> Refused(problemOf(answer.code))
            }

        private val HttpException.missingLogin
            get() =
                if (loginRequiredFrom == "creator") SendProblem.CreatorNotSetUp else SendProblem.AgentNotSetUp

        private fun unavailable(answer: HttpException): Posted =
            when {
                answer.code == "prompt_speed_unavailable" -> Refused(SendProblem.FastUnavailable)
                isServerUpdate(answer.code) -> NotNow(Hold.Update, answer.retryAfter)
                answer.code == "agent_credentials_unavailable" -> NotNow(Hold.Busy, answer.retryAfter)
                else -> Lost
            }

        private fun agent(name: String?): AgentId? =
            try {
                name?.let { WireJson.decodeFromJsonElement(AgentId.serializer(), JsonPrimitive(it)) }
            } catch (_: SerializationException) {
                null
            }
    }
}

/** What a refusal for good means. Only a lack of access is called that, or the person would ask the wrong one for help. */
internal fun problemOf(code: String?): SendProblem =
    when (code) {
        "not_found", "member_access_revoked", "workspace_read_only" -> SendProblem.NoAccess
        "organization_member_on_hold" -> SendProblem.OnHold
        else -> SendProblem.Refused
    }
