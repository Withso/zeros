package build.zeros.composer.share

import androidx.compose.ui.graphics.ImageBitmap
import build.zeros.core.WorkspaceAddress
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.Tile
import build.zeros.core.home.folded

/** What another app shared, as it stands above the chats. */
public data class SharedLook(
    val files: List<File> = emptyList(),
    /** Words or a link. */
    val text: String? = null,
) {
    public data class File(
        val tile: Tile,
        /** A small one, for photos and films. */
        val picture: ImageBitmap? = null,
        /** The other app is still being asked for it. */
        val isComing: Boolean = false,
    )
}

/** The chats something can be shared with. */
public data class ShareChats(
    /** In their order. Null while nothing is known, which is never none. */
    val groups: List<Group>? = null,
    /** They couldn't be loaded. What is here is from earlier. */
    val hasFailed: Boolean = false,
    /** They are being loaded, or looked for on the server. */
    val isBusy: Boolean = false,
) {
    /** A workspace. */
    public data class Group(
        val workspace: WorkspaceAddress,
        val name: String,
        val chats: List<Chat>,
    ) {
        public fun address(chat: Chat): ChatAddress = ChatAddress(workspace, chat.id)
    }

    public data class Chat(
        val id: String,
        val title: String,
        /** What was said last, or what the agent does right now. */
        val line: String? = null,
        /** "4m" */
        val time: String? = null,
        /** "4 minutes ago", for a person who listens. */
        val spokenTime: String? = time,
        val sign: Sign = Sign.Quiet,
    )

    public enum class Sign { Working, NeedsYou, Quiet }

    /** Every one of [words] stands in the name of the chat, in its last line or in the name of its workspace. */
    internal fun found(words: String): List<Group>? {
        val parts = words.folded().split(' ').filter { it.isNotBlank() }
        return groups
            ?.map { group ->
                val name = group.name.folded()
                val chats =
                    group.chats.filter { chat ->
                        val text = "$name\n${chat.title.folded()}\n${chat.line.orEmpty().folded()}"
                        parts.all { it in text }
                    }
                group.copy(chats = chats)
            }?.filter { it.chats.isNotEmpty() }
    }
}
