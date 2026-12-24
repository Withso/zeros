package build.zeros.core.home

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.OrderedSaves
import build.zeros.core.SavedReadOwner
import build.zeros.core.SavedReads
import build.zeros.core.SharedIcon
import build.zeros.core.WireJson
import build.zeros.core.auth.AccountKey
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.SerializationException
import java.io.IOException
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.util.Base64

/** What stands beside a repository's name. */
public sealed interface RepositoryIcon {
    /** One of the Mac's icons, by the name in [SYMBOLS]. */
    public data class Symbol(
        val name: String,
    ) : RepositoryIcon

    public data class Emoji(
        val text: String,
    ) : RepositoryIcon

    /** A PNG or JPEG file. */
    public class Picture(
        public val bytes: ByteArray,
    ) : RepositoryIcon

    public companion object {
        /** The names of the icons that the Mac offers for a repository. */
        public val SYMBOLS: Set<String> =
            setOf(
                "folder",
                "code-2",
                "app-window",
                "terminal",
                "package",
                "database",
                "server",
                "cloud",
                "globe-2",
                "rocket",
                "sparkles",
                "wand-sparkles",
                "atom",
                "bug",
                "wrench",
                "zap",
                "shield",
                "brain",
                "lightbulb",
                "box",
                "layers-3",
                "book-open",
                "palette",
                "chart-no-axes-combined",
                "briefcase-business",
                "circle-dollar-sign",
                "house",
                "heart",
                "leaf",
                "bird",
                "chef-hat",
                "coffee",
                "compass",
                "crown",
                "gem",
            )
    }
}

/** The picture that GitHub shows everyone for an account. */
public fun interface AccountPictures {
    /** Null when GitHub has none. */
    @Throws(IOException::class)
    public suspend fun read(account: String): ByteArray?
}

/**
 * The icons of one organization's repositories, picked as on the Mac: the one that was set for everyone, else the
 * picture of the GitHub account the repository belongs to. They show at once from what an earlier start saved.
 */
public class RepositoryIcons internal constructor(
    private val account: AccountKey,
    private val organizationId: String,
    private val client: CloudClient,
    private val accountPictures: AccountPictures,
    private val saved: SavedReads,
    private val saves: OrderedSaves,
    private val scope: CoroutineScope,
    private val clock: Clock,
) {
    private class AccountPicture(
        /** Null when GitHub has none. */
        val picture: RepositoryIcon.Picture?,
        val readAt: Instant,
    )

    /** What was set for everyone, by `owner/name` in lowercase. A null value means that nothing was. */
    private val shared = mutableMapOf<String, SharedIcon?>()
    private val pictures = mutableMapOf<String, AccountPicture>()

    /** The repositories that were on screen since the start. */
    private val looked = linkedMapOf<String, Job>()

    /** The server's last list. Null until it answered in this start. */
    private var list: Map<String, SharedIcon>? = null
    private var reading: Job? = null
    private var due = Instant.MIN
    private var hasFailed = false
    private val asking = mutableSetOf<String>()
    private val retries = mutableMapOf<String, Instant>()

    private val mutableIcons = MutableStateFlow<Map<String, RepositoryIcon>>(emptyMap())

    /** By `owner/name` in lowercase. One that is missing shows its letter. */
    public val icons: StateFlow<Map<String, RepositoryIcon>> = mutableIcons.asStateFlow()

    /** The repository came on screen. */
    public fun look(repository: String) {
        scope.launch {
            val name = repository.lowercase()
            looked.getOrPut(name) { scope.launch { restore(name) } }.join()
            if (list == null) refresh()
            readPicture(name)
        }
    }

    /** Reads again what may have changed, at once when the person [asked] for it. */
    internal suspend fun refresh(asked: Boolean = false) {
        val running = reading?.takeIf { it.isActive }
        if (running == null && !asked && clock.instant() < due) return
        val read = running ?: scope.launch { readList() }.also { reading = it }
        read.join()
        if (asked) retries.clear()
        for (name in looked.keys) scope.launch { readPicture(name) }
    }

    /** The app, the phone's network or the server is back: what couldn't be read is asked for again at once. */
    internal suspend fun catchUp(): Unit = refresh(asked = hasFailed || retries.isNotEmpty())

    private suspend fun readList() {
        try {
            val answer = client.repositoryIcons(organizationId)
            due = clock.instant() + HOUR
            hasFailed = false
            list = answer
            looked.keys.forEach(::take)
        } catch (_: CloudFailure) {
            due = clock.instant() + PAUSE
            hasFailed = true
        }
        publish()
    }

    /** Takes the server's word on one repository, and saves it if that is news. */
    private fun take(name: String) {
        val list = list ?: return
        val icon = list[name]
        if (name in shared && shared[name] == icon) return
        shared[name] = icon
        saves.save(owner, SHARED + name, WireJson.encodeToString(icon))
    }

    private suspend fun restore(name: String) {
        val icon = saved.read(account, owner, SHARED + name)
        if (icon != null && name !in shared) shared[name] = decoded(icon.value)
        take(name)
        val gitHub = gitHubAccount(name)
        val picture = gitHub?.let { saved.read(account, owner, PICTURE + it) }
        if (picture != null && gitHub !in pictures) {
            val bytes = picture.value.takeIf { it.isNotEmpty() }?.let(::bytes)
            pictures[gitHub] = AccountPicture(bytes?.let(RepositoryIcon::Picture), picture.savedAt)
        }
        publish()
    }

    /** Once a day, and only when nothing is set for everyone. */
    private suspend fun readPicture(name: String) {
        if (shared[name]?.isKnown == true) return
        val gitHub = gitHubAccount(name) ?: return
        val now = clock.instant()
        val last = pictures[gitHub]?.readAt
        if (last != null && now < last + DAY) return
        if (retries[gitHub].let { it != null && now < it } || !asking.add(gitHub)) return
        try {
            val bytes = accountPictures.read(gitHub)
            retries -= gitHub
            pictures[gitHub] = AccountPicture(bytes?.let(RepositoryIcon::Picture), now)
            saves.save(owner, PICTURE + gitHub, bytes?.let(Base64.getEncoder()::encodeToString).orEmpty())
            publish()
        } catch (_: IOException) {
            retries[gitHub] = now + PAUSE
        } finally {
            asking -= gitHub
        }
    }

    private fun publish() {
        mutableIcons.value =
            buildMap {
                for (name in looked.keys) {
                    val own = shared[name]?.takeIf { it.isKnown }
                    val icon = if (own != null) own.icon else gitHubAccount(name)?.let { pictures[it]?.picture }
                    if (icon != null) put(name, icon)
                }
            }
    }

    private val owner get() = SavedReadOwner.Organization(organizationId)

    /** One that this version doesn't know counts as if none was set. */
    private val SharedIcon.isKnown: Boolean
        get() = kind == "emoji" || kind == "upload" || (kind == "lucide" && value in RepositoryIcon.SYMBOLS)

    /** Null for a picture that can't be read, which shows the letter as on the Mac. */
    private val SharedIcon.icon: RepositoryIcon?
        get() =
            when (kind) {
                "lucide" -> value?.let(RepositoryIcon::Symbol)
                "emoji" -> value?.let(RepositoryIcon::Emoji)
                "upload" -> uploaded(this)
                else -> null
            }

    private val uploads = mutableMapOf<SharedIcon, RepositoryIcon.Picture?>()

    /** One object for one upload, so a row doesn't decode its picture again. */
    private fun uploaded(icon: SharedIcon): RepositoryIcon.Picture? =
        uploads.getOrPut(icon) {
            UPLOAD.matchEntire(icon.dataUrl.orEmpty())?.let { bytes(it.groupValues[1]) }?.let(RepositoryIcon::Picture)
        }

    private fun bytes(text: String): ByteArray? =
        try {
            Base64.getDecoder().decode(text)
        } catch (_: IllegalArgumentException) {
            null
        }

    private fun decoded(value: String): SharedIcon? =
        try {
            WireJson.decodeFromString<SharedIcon?>(value)
        } catch (_: SerializationException) {
            null
        }

    internal companion object {
        const val SHARED = "icon."
        const val PICTURE = "picture."
        private val HOUR: Duration = Duration.ofHours(1)
        private val DAY: Duration = Duration.ofDays(1)

        /** As long as the Mac waits after a read that failed. */
        private val PAUSE: Duration = Duration.ofMinutes(5)
        private val UPLOAD = Regex("data:image/(?:png|jpeg);base64,(.+)", RegexOption.DOT_MATCHES_ALL)
        private val ACCOUNT = Regex("[a-z0-9][a-z0-9_-]{0,99}")

        /** The account in `owner/name`. Null for one that GitHub doesn't allow, because it becomes part of an address. */
        fun gitHubAccount(repository: String): String? =
            repository.substringBefore('/').lowercase().takeIf { ACCOUNT.matches(it) }
    }
}
