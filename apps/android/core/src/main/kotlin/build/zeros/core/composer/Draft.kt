package build.zeros.core.composer

import build.zeros.core.chat.CutHistory
import build.zeros.core.transcripts.Handoff
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** What stands in the message field of one chat until it is sent: the words, and the tiles above them. */
@Serializable
public data class Draft(
    val words: Words = Words(),
    val tiles: List<Tile> = emptyList(),
    val handoff: Handoff? = null,
    /** A saved message never borrows another chat's newer default. */
    val choice: AgentChoice? = null,
    val revision: DraftRevision? = null,
    /** The mirror version, used only on the phone for older workers. */
    val expectedRevision: Long? = null,
    /** The worker compares this pair atomically with the cut. */
    val expectedHistory: CutHistory? = null,
    /** On this phone only, until send. Clearing the text keeps the same draft. */
    val wokeAtMillis: Long? = null,
    /** Only an explicitly opened new chat returns to another chat in the same workspace. */
    val newChatFrom: String? = null,
) {
    /** Spaces and empty lines alone are no message, as on the Mac. */
    public val isEmpty: Boolean
        get() = words.isBlank && tiles.isEmpty()
}

/** The edit and the ordinary draft coexist until Save or Cancel. */
@Serializable
public data class DraftRevision(
    val id: String,
    val isInSession: Boolean,
    val message: Draft,
    val choice: AgentChoice? = null,
)

/**
 * Words as they stand in the field. A pill is one character of [text], so it can only be chosen, copied and deleted as a
 * whole, and [pills] says what it is. A pill stays in the list after it was deleted, because undo can bring it back.
 */
@Serializable
public data class Words(
    val text: String = "",
    val pills: Map<Char, Pill> = emptyMap(),
) {
    public val isBlank: Boolean
        get() = text.isBlank()

    public companion object {
        /** The characters that stand for pills. No keyboard writes them. */
        public val Marks: CharRange = '\uE000'..'\uF8FF'
    }
}

/** What a person names inside a sentence. */
@Serializable
public sealed interface Pill {
    @Serializable
    @SerialName("file")
    public data class File(
        /** From the top of the repository. */
        val path: String,
    ) : Pill

    @Serializable
    @SerialName("folder")
    public data class Folder(
        /** From the top of the repository, without a slash at the end. */
        val path: String,
    ) : Pill

    @Serializable
    @SerialName("command")
    public data class Command(
        /** Without the slash. */
        val name: String,
    ) : Pill

    @Serializable
    @SerialName("skill")
    public data class Skill(
        /** Without the slash. */
        val name: String,
        val label: String,
        val path: String?,
    ) : Pill

    @Serializable
    @SerialName("pull_request")
    public data class PullRequest(
        val number: Int,
        val title: String,
        val url: String,
    ) : Pill
}

/** What a person brings to a message. It stands above the words and has its own ×. */
@Serializable
public data class Tile(
    /** The workspace keeps a file under this name too. */
    val id: String,
    val content: TileContent,
    val state: TileState = TileState.Waiting,
    /** A provider can be asked again only while this launch still holds its URI. */
    @kotlinx.serialization.Transient val retryImport: Boolean = false,
)

@Serializable
public sealed interface TileContent {
    /** A photo, a film or any other file. Its copy on this phone stays until it is in the workspace. */
    @Serializable
    @SerialName("file")
    public data class File(
        val name: String,
        val mimeType: String,
        val size: Long,
        /** Where the copy lies on this phone. */
        val place: String,
        /** Where a small picture of it lies on this phone, for photos and films. */
        val preview: String? = null,
        /** The length of a film. */
        val seconds: Int? = null,
    ) : TileContent

    /** More pasted text than fits into a sentence. It goes to the workspace as a file. */
    @Serializable
    @SerialName("text")
    public data class PastedText(
        val text: String,
        /** Of the file in the workspace. */
        val name: String = "Pasted text.txt",
    ) : TileContent

    @Serializable
    @SerialName("chat")
    public data class Chat(
        val workspaceId: String,
        val chatId: String,
        val title: String,
    ) : TileContent

    /** Older drafts omit the chat when the answer is in the same session. */
    @Serializable
    @SerialName("quote")
    public data class Quote(
        val messageId: String,
        val text: String,
        val chatId: String? = null,
    ) : TileContent

    /** A comment from the review of a pull request. */
    @Serializable
    @SerialName("comment")
    public data class Comment(
        val id: String,
        val author: String,
        val text: String,
        val path: String?,
        val line: Int?,
        val url: String?,
        val source: CommentSource? = null,
    ) : TileContent
}

/** The draft keeps the attachment as it was picked, even if the review changes before Send. */
@Serializable
public data class CommentSource(
    val repository: String,
    val number: Int,
    val document: String,
    /** Boundaries in the original document, since a comment can itself contain Markdown that looks like a reply. */
    val replyStarts: List<Int> = emptyList(),
    val bodyStart: Int? = null,
)

/** How far a tile is. Only files and pasted text travel; everything else is ready at once. */
@Serializable
public sealed interface TileState {
    /** For its turn, for a connection or for the workspace. */
    @Serializable
    @SerialName("waiting")
    public data object Waiting : TileState

    @Serializable
    @SerialName("uploading")
    public data class Uploading(
        val sent: Long,
        val checking: Boolean = false,
    ) : TileState

    @Serializable
    @SerialName("ready")
    public data class Ready(
        /** The file in the workspace, from the top of the repository. Null for a tile that is no file. */
        val path: String? = null,
        /** The same from the top of the machine. An agent may start in another folder than the repository. */
        val absolutePath: String? = null,
    ) : TileState

    /** It could still arrive, so the message waits until a person tries again or takes it away. */
    @Serializable
    @SerialName("failed")
    public data object Failed : TileState

    @Serializable
    @SerialName("too_large")
    public data object TooLarge : TileState

    @Serializable
    @SerialName("not_allowed")
    public data object NotAllowed : TileState

    /** Its copy on this phone is gone. */
    @Serializable
    @SerialName("not_found")
    public data object NotFound : TileState

    /** Never part of a message. It stays behind in the field and doesn't hold the message back. */
    public val isFaulty: Boolean
        get() = this == TooLarge || this == NotAllowed || this == NotFound
}

public fun Draft.fromChat(chatId: String): Draft =
    copy(
        tiles =
            tiles.map { tile ->
                val quote = tile.content as? TileContent.Quote
                if (quote != null && quote.chatId == null) tile.copy(content = quote.copy(chatId = chatId)) else tile
            },
    )
