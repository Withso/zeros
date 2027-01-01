package build.zeros.android.share

import android.content.Intent
import build.zeros.composer.intake.Received
import build.zeros.composer.intake.ShareTargets
import build.zeros.composer.intake.shared
import build.zeros.core.auth.Channel
import build.zeros.core.create.CreateLink
import build.zeros.core.create.createLink
import build.zeros.core.home.AccountHome
import build.zeros.core.home.AccountPlace
import java.util.UUID

internal class SessionArrival(
    private val intent: Intent,
    val link: CreateLink?,
    val received: Received? = null,
    val id: String = UUID.randomUUID().toString(),
    private var account: String? = null,
    private var organization: String? = null,
) {
    fun bind(home: AccountHome?): Boolean {
        home ?: return true
        if (account != null && account != home.accountId) return false
        account = home.accountId
        return when (val place = home.place.value) {
            AccountPlace.Opening -> {
                true
            }

            is AccountPlace.Inside -> {
                if (organization != null && organization != place.organization.id) return false
                organization = place.organization.id
                true
            }

            else -> {
                false
            }
        }
    }

    // Keep just the chosen files and the text once, without the provider's extras or duplicate ClipData.
    private val contents by lazy {
        if (received == null) {
            Intent(intent)
        } else {
            Intent(Intent.ACTION_SEND_MULTIPLE)
                .putParcelableArrayListExtra(Intent.EXTRA_STREAM, ArrayList(received.files.map { it.uri }))
                .apply {
                    val text = received.text ?: return@apply
                    val bytes = text.encodeToByteArray()
                    if (bytes.size < text.length * 2 && bytes.decodeToString() == text) {
                        putExtra(TEXT, bytes)
                    } else {
                        putExtra(Intent.EXTRA_TEXT, text)
                    }
                }
        }
    }

    fun save(): Intent =
        Intent(contents)
            .putExtra("arrival", id)
            .putExtra("account", account)
            .putExtra("organization", organization)

    companion object {
        private const val TEXT = "sharedText"

        fun read(
            intent: Intent,
            channel: Channel,
            restored: Boolean,
        ): SessionArrival? {
            val link =
                when (intent.action) {
                    Intent.ACTION_VIEW -> {
                        intent.dataString?.let(channel::createLink) ?: return null
                    }

                    Intent.ACTION_MAIN -> {
                        if (intent.getStringExtra(Intent.EXTRA_SHORTCUT_ID) != ShareTargets.NEW_SESSION) return null
                        null
                    }

                    Intent.ACTION_SEND, Intent.ACTION_SEND_MULTIPLE -> {
                        if (!restored) return null
                        null
                    }

                    else -> {
                        return null
                    }
                }
            val clean = if (link != null) Intent(Intent.ACTION_VIEW, intent.data) else intent
            if (!restored) return SessionArrival(clean, link)
            val received =
                if (link == null && intent.action != Intent.ACTION_MAIN) {
                    val text = intent.getByteArrayExtra(TEXT)
                    val original =
                        text?.let { Intent(intent).putExtra(Intent.EXTRA_TEXT, it.decodeToString()) } ?: intent
                    shared(original)?.received ?: return null
                } else {
                    null
                }
            return SessionArrival(
                clean,
                link,
                received,
                intent.getStringExtra("arrival") ?: return null,
                intent.getStringExtra("account"),
                intent.getStringExtra("organization"),
            )
        }
    }
}
