package build.zeros.core.auth

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** A credential. It never appears in text by accident, such as in a log or a crash report. */
@Serializable
@JvmInline
public value class Secret(
    public val value: String,
) {
    override fun toString(): String = "Secret"
}

@Serializable
public enum class SignOutScope {
    @SerialName("current")
    Current,

    @SerialName("all")
    All,
}

/** One session at the provider and the credential that renews it. */
@Serializable
internal data class SavedSession(
    /** The person at the provider, which is not the Zeros account. */
    val subject: String,
    val sessionId: String,
    val refresh: Secret,
    /** How and when this device signed in. A refresh keeps both. */
    val method: String? = null,
    val since: Long? = null,
)

/** The sign-in of this device. */
@Serializable
internal data class BoundSession(
    val account: AccountKey,
    val session: SavedSession,
    /** The server turned it down at its last check without ending it. It opens nothing until a check lets it in. */
    val refused: Boolean = false,
    val devicePin: Secret? = null,
)

/** A sign-out the server hasn't heard. */
@Serializable
internal data class OwedSignOut(
    val session: SavedSession,
    val scope: SignOutScope,
) {
    fun endsEverySessionOf(subject: String): Boolean = scope == SignOutScope.All && session.subject == subject
}

/** Everything saved about signing in. It is one value, so moving a session from signed in to owed can't be cut in half. */
@Serializable
@ConsistentCopyVisibility
public data class AuthRecord internal constructor(
    internal val active: BoundSession? = null,
    /** A sign-in that no Zeros account could be read for, because the server asked for a newer app first. */
    internal val unbound: SavedSession? = null,
    internal val attempt: AuthorizationAttempt? = null,
    internal val owed: List<OwedSignOut> = emptyList(),
) {
    internal val isEmpty: Boolean get() = this == AuthRecord()

    /** Whose every session an owed sign-out would end. */
    internal val owedEverywhere: Set<String>
        get() = owed.filter { it.scope == SignOutScope.All }.mapTo(mutableSetOf()) { it.session.subject }
}

/** Keeps the record encrypted on this device. Both may block, and throw [AuthFailure.Reason.Storage] when they can't. */
public interface AuthVault {
    public fun read(): AuthRecord?

    /** Replaces the record in one step. Null removes it. */
    public fun write(record: AuthRecord?)

    /** Starts over without the record, even when it can't be read or replaced any more. */
    public fun reset()
}
