package build.zeros.core.rooms

import build.zeros.core.Workspace
import java.net.URLEncoder
import java.util.Locale

/** Web addresses that open Zeros for whoever may see the workspace. */
public class DetailsLinks(
    /** Where the web pages of this build are, such as `app.zeros.build`. */
    private val host: String,
    /** The organization's name in addresses. Null while it isn't known. */
    slug: String?,
) {
    private val slug = slug?.lowercase(Locale.ROOT)?.takeIf { SLUG.matches(it) && it !in RESERVED }

    /**
     * By its number if it has one, because that is short, else by its ID. Null for a private workspace, which nobody else
     * can open.
     */
    public fun workspace(workspace: Workspace): String? =
        numbered(workspace)
            ?: workspace.id
                .takeIf { workspace.privateOwnerUserId == null }
                ?.lowercase(Locale.ROOT)
                ?.takeIf(ID::matches)
                ?.let { "https://$host/workspace/$it" }

    /** Null for a private workspace, and for one without a number: there is no other form for a session. */
    public fun chat(
        workspace: Workspace,
        chatId: String,
    ): String? =
        numbered(workspace)
            ?.takeIf { CHAT.matches(chatId) }
            ?.let { "$it?session=${URLEncoder.encode(chatId, "UTF-8")}" }

    private fun numbered(workspace: Workspace): String? {
        val number = workspace.number?.takeIf { it > 0 && workspace.privateOwnerUserId == null } ?: return null
        return slug?.let { "https://$host/$it/w/$number" }
    }

    private companion object {
        val SLUG = Regex("[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?")
        val CHAT = Regex("[A-Za-z0-9_.:-]{1,200}")
        val ID = Regex("[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")

        /** Pages of the web app itself. */
        val RESERVED =
            setOf(
                "agents",
                "api",
                "assets",
                "auth",
                "chat",
                "cloud-workspace",
                "github",
                "invite",
                "local",
                "open",
                "personal",
                "schemas",
                "w",
                "workspace",
            )
    }
}
