package build.zeros.android.cloud

import build.zeros.core.MeResponse
import build.zeros.core.Placement
import build.zeros.core.SavedRead
import build.zeros.core.SavedReadChange
import build.zeros.core.SavedReadOwner
import build.zeros.core.SavedReads
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.AccountData
import build.zeros.core.auth.AccountKey
import build.zeros.core.auth.AuthRecord
import build.zeros.core.auth.AuthVault
import build.zeros.core.chat.ChatAddress
import build.zeros.core.chat.SavedChats
import build.zeros.core.chat.Transcript
import build.zeros.core.composer.SavedDrafts
import java.time.Instant

/** What the phone saves, in memory. It knows who is signed in from an earlier start of the app, and nothing else yet. */
internal class SampleStore :
    AuthVault,
    AccountData,
    SavedReads,
    SavedChats,
    SavedDrafts {
    private var record: AuthRecord? = WireJson.decodeFromString(AuthRecord.serializer(), SIGNED_IN)
    private var me: MeResponse? = WireJson.decodeFromJsonElement(MeResponse.serializer(), SampleAccount.me())
    private val reads = mutableMapOf<Pair<SavedReadOwner, String>, SavedRead>()

    /** The person signs in once more, on a phone that kept nothing. */
    fun signIn() {
        record = WireJson.decodeFromString(AuthRecord.serializer(), SIGNED_IN)
    }

    fun forgetRooms(id: String) {
        reads.keys.removeAll { (owner, name) ->
            name == "rooms" && (owner as? SavedReadOwner.Workspace)?.address?.workspaceId == id
        }
    }

    val creations = SampleCreates()
    private val chats = mutableMapOf<ChatAddress, Transcript>()
    private val drafts = mutableMapOf<ChatAddress, String>()

    override fun read(): AuthRecord? = record

    override fun write(record: AuthRecord?) {
        this.record = record
    }

    override fun reset() {
        record = null
    }

    override suspend fun open(
        account: AccountKey,
        me: MeResponse,
    ) {
        this.me = me
    }

    override suspend fun me(account: AccountKey): MeResponse? = me

    override suspend fun eraseAll(except: AccountKey?) {
        if (except != null) return
        me = null
        reads.clear()
        chats.clear()
        drafts.clear()
        creations.clear()
    }

    override suspend fun read(
        account: AccountKey,
        owner: SavedReadOwner,
        name: String,
    ): SavedRead? = reads[owner to name]

    override suspend fun readWorkspaces(
        account: AccountKey,
        organizationId: String,
        name: String,
    ): Map<WorkspaceAddress, SavedRead> =
        buildMap {
            for ((key, read) in reads) {
                val address = (key.first as? SavedReadOwner.Workspace)?.address
                if (address?.organizationId == organizationId && key.second == name) put(address, read)
            }
        }

    override suspend fun save(
        account: AccountKey,
        changes: List<SavedReadChange>,
        at: Instant,
    ) {
        for ((owner, name, value) in changes) {
            if (value == null) reads -= owner to name else reads[owner to name] = SavedRead(value, at)
        }
    }

    var blockDraftClear = false
    var beforeDraftMove: (suspend () -> Unit)? = null

    override suspend fun drafts(account: AccountKey): Map<ChatAddress, String> = drafts.toMap()

    override suspend fun saveDrafts(
        account: AccountKey,
        changes: Map<ChatAddress, String?>,
    ): Boolean {
        if (changes.size > 1) beforeDraftMove?.invoke()
        if (blockDraftClear && changes.values.any { it == null }) kotlinx.coroutines.awaitCancellation()
        for ((chat, draft) in changes) replace(chat, draft)
        return true
    }

    fun replace(
        chat: ChatAddress,
        draft: String?,
    ) {
        if (draft == null) drafts -= chat else drafts[chat] = draft
    }

    override suspend fun transcript(
        account: AccountKey,
        chat: ChatAddress,
    ): Transcript? = chats[chat]

    override suspend fun save(
        account: AccountKey,
        chat: ChatAddress,
        transcript: Transcript,
        last: Transcript?,
    ): Boolean {
        chats[chat] = transcript
        return true
    }

    override suspend fun erase(
        account: AccountKey,
        chat: ChatAddress,
    ) {
        chats -= chat
    }

    override suspend fun eraseWorkspace(
        account: AccountKey,
        placement: Placement,
        workspaceId: String,
    ) {
        for (saved in listOf(chats, drafts)) {
            saved.keys.removeAll { it.workspace.placement == placement && it.workspace.workspaceId == workspaceId }
        }
    }

    override suspend fun eraseOthers(
        account: AccountKey,
        organizationId: String,
        placement: Placement,
        workspaceIds: Set<String>,
    ) {
        chats.keys.removeAll {
            val workspace = it.workspace
            workspace.organizationId == organizationId &&
                workspace.placement == placement &&
                workspace.workspaceId !in workspaceIds
        }
    }

    private companion object {
        const val SIGNED_IN =
            """{"active":{"account":{"environment":"alpha","accountId":"${SampleAccount.ID}"},"session":{""" +
                """"subject":"${SampleAccount.SUBJECT}","sessionId":"${SampleAccount.SESSION}","refresh":"sample"}}}"""
    }
}
