package build.zeros.core.auth

import kotlinx.serialization.Serializable

public enum class Channel(
    internal val environment: String,
    internal val hostSuffix: String,
) {
    Alpha("alpha", "-alpha"),
    Production("production", ""),
}

/** What one build signs in with. [clientId] is the public application at the sign-in provider, not a secret. */
public class AuthConfig(
    public val channel: Channel,
    version: String,
    internal val clientId: String,
) {
    public val environment: String = channel.environment
    public val api: String = "https://api${channel.hostSuffix}.zeros.build"

    /** The browser hands this address to the app instead of loading it. The host is verified against the app's key. */
    public val callbackHost: String = "app${channel.hostSuffix}.zeros.build"
    public val callbackPath: String = "/auth/android/callback"

    internal val start: String = "https://$callbackHost/auth/android"
    internal val statePrefix: String = "zeros-android${channel.hostSuffix}."
    internal val clientHeader: String = "android/${channel.environment}/$version"
}

/** An account of one environment. Alpha and Production never share saved data. */
@Serializable
public data class AccountKey(
    val environment: String,
    val accountId: String,
)
