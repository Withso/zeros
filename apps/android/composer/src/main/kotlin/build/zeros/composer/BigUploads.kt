package build.zeros.composer

import build.zeros.composer.intake.BackgroundUpload
import build.zeros.composer.intake.BigUpload
import build.zeros.core.WorkspaceAddress
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.ComposerLink
import build.zeros.core.composer.Drafts
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.core.composer.Uploads
import build.zeros.core.composer.WaitsFor
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/**
 * The files that take so long that a person does something else meanwhile. As long as one is on its way, its workspace
 * stays connected and Android shows it in a notification, also when another app is in front.
 */
internal class BigUploads(
    private val android: BackgroundUpload,
    scope: CoroutineScope,
) {
    private data class Big(
        val chat: ChatAddress,
        val id: String,
        val file: TileContent.File,
        val sent: Long,
        val checking: Boolean,
    )

    private val byWorkspace = MutableStateFlow<Map<WorkspaceAddress, List<Big>>>(emptyMap())
    private val names = mutableMapOf<ChatAddress, StateFlow<SessionNews>>()
    private val mutableRunning = MutableStateFlow<Set<String>>(emptySet())

    /** Their tiles. */
    val running: StateFlow<Set<String>> = mutableRunning.asStateFlow()

    init {
        scope.launch {
            try {
                byWorkspace.map { it.values.flatten() }.distinctUntilChanged().collect { all ->
                    mutableRunning.value = all.mapTo(mutableSetOf()) { it.id }
                    android.show(all.firstOrNull()?.upload(all))
                }
            } finally {
                // The person signed out.
                android.show(null)
            }
        }
    }

    /** What the notification calls the chat. */
    fun name(
        chat: ChatAddress,
        news: StateFlow<SessionNews>,
    ) {
        names[chat] = news
    }

    private fun Big.upload(all: List<Big>) =
        BigUpload(
            name = file.name,
            count = all.size,
            checking = all.any { it.checking },
            chat = names[chat]?.value?.title.orEmpty(),
            sent = all.sumOf { it.sent },
            total = all.sumOf { it.file.size },
        )

    @OptIn(ExperimentalCoroutinesApi::class)
    suspend fun follow(
        uploads: Uploads,
        link: ComposerLink,
        workspace: WorkspaceAddress,
        drafts: Drafts,
    ): Unit =
        coroutineScope {
            val found = MutableStateFlow(emptyList<Big>())
            val active = MutableStateFlow(false)
            launch {
                val sent = mutableMapOf<String, Long>()
                combine(drafts.all, uploads.states, uploads.waitsFor, ::Triple).collect { (all, states, waitsFor) ->
                    for ((id, state) in states) if (state is TileState.Uploading) sent[id] = state.sent
                    val big =
                        all
                            .filterKeys { it.workspace == workspace }
                            .flatMap { (chat, draft) -> draft.tiles.mapNotNull { it.big(chat, states[it.id], sent) } }
                    // Once begun it also outlasts a break of the network. Android wouldn't let the app begin again
                    // behind another one. In a workspace that sleeps nothing goes on by itself.
                    val transferring = states.values.any { it is TileState.Uploading }
                    active.value = waitsFor != WaitsFor.Workspace &&
                        (transferring || (active.value && TileState.Waiting in states.values))
                    found.value = if (active.value) big else emptyList()
                }
            }
            launch {
                try {
                    found.collect { big -> byWorkspace.update { it + (workspace to big) } }
                } finally {
                    byWorkspace.update { it - workspace }
                }
            }
            // One connection covers the transfer and the message waiting for it, even after leaving the screen.
            combine(active, drafts.waitingUploads.changes) { transferring, waiting ->
                transferring || waiting.any { it.chat.workspace == workspace }
            }.distinctUntilChanged().collectLatest { if (it) link.stayOpen() }
        }

    private fun Tile.big(
        chat: ChatAddress,
        state: TileState?,
        sent: Map<String, Long>,
    ): Big? {
        val file = (content as? TileContent.File)?.takeIf { it.size >= BIG } ?: return null
        val isOnItsWay = state is TileState.Uploading || state == TileState.Waiting
        return if (isOnItsWay) {
            Big(
                chat,
                id,
                file,
                sent[id] ?: 0,
                (state as? TileState.Uploading)?.checking == true,
            )
        } else {
            null
        }
    }

    private companion object {
        const val BIG = 10L * 1024 * 1024
    }
}
