package build.zeros.cloud

import android.content.Context
import android.database.SQLException
import androidx.room3.Room
import androidx.sqlite.driver.AndroidSQLiteDriver
import build.zeros.core.MeResponse
import build.zeros.core.PersonalFolder
import build.zeros.core.Placement
import build.zeros.core.SavedRead
import build.zeros.core.SavedReadChange
import build.zeros.core.SavedReadOwner
import build.zeros.core.SavedReads
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.AccountData
import build.zeros.core.auth.AccountKey
import build.zeros.core.auth.AuthFailure
import build.zeros.core.chat.ChatAddress
import build.zeros.core.chat.SavedChats
import build.zeros.core.chat.Transcript
import build.zeros.core.composer.DraftMove
import build.zeros.core.composer.SavedDrafts
import build.zeros.core.create.CreateDelivery
import build.zeros.core.create.SavedCreates
import build.zeros.core.create.SavedCreation
import build.zeros.core.send.SavedSendQueue
import build.zeros.core.send.SavedSends
import build.zeros.core.send.SendQueueChange
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerializationException
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.time.Clock
import java.time.Instant

/**
 * One database for each account, each in its own folder outside every backup, so signing out removes all of it at once.
 * The app has one store: only that way can nothing write to a database while it is erased.
 */
public class AccountStore(
    context: Context,
    private val io: CoroutineDispatcher = Dispatchers.IO,
    private val clock: Clock = Clock.systemUTC(),
) : AccountData,
    SavedReads,
    SavedChats,
    SavedDrafts,
    SavedCreates,
    SavedSends {
    private val context = context.applicationContext
    private val folder = context.noBackupFilesDir.resolve("accounts")
    private val lane = Mutex()
    private val databases = mutableMapOf<AccountKey, AccountDatabase>()

    /** Who can save. */
    private var admitted = emptySet<AccountKey>()

    /** The organizations the server last named for an account. Before that, the saved copy may show all it has. */
    private val organizations = mutableMapOf<AccountKey, Set<String>>()

    override suspend fun open(
        account: AccountKey,
        me: MeResponse,
    ): Unit =
        inTurn {
            admitted += account
            val current = me.organizations.mapTo(mutableSetOf()) { it.id.lowercase() }
            organizations[account] = current
            val row = row(SavedReadOwner.Account, ME, WireJson.encodeToString(me), clock.instant())
            ignoringFailure {
                database(account).chats().eraseOrganizationsExcept(current)
                database(account).drafts().eraseOrganizationsExcept(current)
                database(account).sends().eraseOrganizationsExcept(current)
                database(account).sends().eraseCreationsExcept(current)
                database(account).savedReads().openAs(row, current)
            }
        }

    override suspend fun me(account: AccountKey): MeResponse? =
        read(account, SavedReadOwner.Account, ME)?.let {
            try {
                WireJson.decodeFromString<MeResponse>(it.value)
            } catch (_: SerializationException) {
                null
            }
        }

    override suspend fun eraseAll(except: AccountKey?): Unit =
        inTurn {
            admitted = setOfNotNull(except)
            organizations.keys.retainAll(admitted)
            for (account in databases.keys - admitted) databases.remove(account)?.close()
            // They don't say whose they are. Android empties the cache too, so what can't go now goes later.
            if (except == null) PersonalFolder.entries.forEach { context.cacheDir.resolve(it.path).deleteRecursively() }
            if (folder.exists()) {
                val homes = folder.listFiles() ?: throw AuthFailure(AuthFailure.Reason.Storage)
                val others = homes.filter { it.name != except?.folderName }
                // Every folder gets its try, whatever happened to the one before.
                if (others.count { !it.deleteRecursively() } > 0) throw AuthFailure(AuthFailure.Reason.Storage)
            }
        }

    override suspend fun read(
        account: AccountKey,
        owner: SavedReadOwner,
        name: String,
    ): SavedRead? =
        inTurn {
            if (!account.canSee(owner)) return@inTurn null
            val key = row(owner, name)
            ignoringFailure {
                database(account)
                    .savedReads()
                    .find(key.organization, key.placement, key.workspace, name)
                    ?.read
            }
        }

    override suspend fun readWorkspaces(
        account: AccountKey,
        organizationId: String,
        name: String,
    ): Map<WorkspaceAddress, SavedRead> =
        inTurn {
            if (!account.canSee(SavedReadOwner.Organization(organizationId))) return@inTurn emptyMap()
            val rows =
                ignoringFailure {
                    database(account).savedReads().findInWorkspaces(organizationId.lowercase(), name)
                }
            rows.orEmpty().mapNotNull { row -> row.address?.let { it to row.read } }.toMap()
        }

    override suspend fun save(
        account: AccountKey,
        changes: List<SavedReadChange>,
        at: Instant,
    ): Unit =
        inTurn {
            val (erased, saved) = changes.filter { account.canSee(it.owner) }.partition { it.value == null }
            if (erased.isEmpty() && saved.isEmpty()) return@inTurn
            ignoringFailure {
                database(account).savedReads().change(
                    erased = erased.map { row(it.owner, it.name) },
                    saved = saved.map { row(it.owner, it.name, it.value.orEmpty(), at) },
                )
            }
        }

    override suspend fun transcript(
        account: AccountKey,
        chat: ChatAddress,
    ): Transcript? =
        inTurn {
            if (!account.canSee(SavedReadOwner.Workspace(chat.workspace))) return@inTurn null
            try {
                ignoringFailure { database(account).chats().read(chat.name) }
            } catch (_: SerializationException) {
                null
            }
        }

    override suspend fun save(
        account: AccountKey,
        chat: ChatAddress,
        transcript: Transcript,
        last: Transcript?,
    ): Boolean =
        inTurn {
            if (!account.canSee(SavedReadOwner.Workspace(chat.workspace))) return@inTurn false
            ignoringFailure { database(account).chats().save(chat.name, transcript, last) } != null
        }

    override suspend fun erase(
        account: AccountKey,
        chat: ChatAddress,
    ): Unit =
        inTurn {
            if (account !in admitted) return@inTurn
            ignoringFailure { database(account).chats().erase(chat.name) }
        }

    override suspend fun eraseWorkspace(
        account: AccountKey,
        placement: Placement,
        workspaceId: String,
    ): Unit =
        inTurn {
            if (account !in admitted) return@inTurn
            ignoringFailure {
                database(account).chats().eraseWorkspace(placement.wireName, workspaceId.lowercase())
                database(account).drafts().eraseWorkspace(placement.wireName, workspaceId.lowercase())
            }
        }

    override suspend fun eraseOthers(
        account: AccountKey,
        organizationId: String,
        placement: Placement,
        workspaceIds: Set<String>,
    ): Unit =
        inTurn {
            if (account !in admitted) return@inTurn
            val kept = workspaceIds.mapTo(mutableSetOf()) { it.lowercase() }
            ignoringFailure {
                database(account).chats().eraseWorkspacesExcept(organizationId.lowercase(), placement.wireName, kept)
            }
        }

    override suspend fun creations(account: AccountKey): Map<String, SavedCreation> =
        inTurn {
            if (account !in admitted) throw IOException("Not for this account")
            namingFailure {
                database(account)
                    .sends()
                    .creations()
                    .groupBy { it.organization }
                    .filterKeys { account.canSee(SavedReadOwner.Organization(it)) }
                    .mapValues { it.value.whole() }
            }
        }

    override suspend fun saveCreation(
        account: AccountKey,
        organizationId: String,
        previous: String?,
        next: SavedCreation,
        delivery: CreateDelivery?,
    ): Boolean =
        inTurn {
            if (!account.canSee(SavedReadOwner.Organization(organizationId))) return@inTurn false
            val org = organizationId.lowercase()
            if (delivery != null && (
                    delivery.chat.workspace.placement != Placement.Cloud ||
                        delivery.chat.workspace.organizationId
                            .lowercase() != org
                )
            ) {
                return@inTurn false
            }
            ignoringFailure { database(account).sends().replaceCreation(org, previous, next, delivery) } == true
        }

    override suspend fun drafts(account: AccountKey): Map<ChatAddress, String> =
        inTurn {
            if (account !in admitted) return@inTurn emptyMap()
            val all = ignoringFailure { database(account).drafts().read() }
            all.orEmpty().filterKeys { account.canSee(SavedReadOwner.Workspace(it.workspace)) }
        }

    override suspend fun moveDraft(
        account: AccountKey,
        move: DraftMove,
    ): Boolean =
        inTurn {
            if (!account.canSee(SavedReadOwner.Workspace(move.destination.workspace))) return@inTurn false
            ignoringFailure { database(account).drafts().move(move) } != null
        }.also { if (it) move.onStored(move) }

    override suspend fun saveDrafts(
        account: AccountKey,
        changes: Map<ChatAddress, String?>,
    ): Boolean =
        inTurn {
            if (changes.keys.any { !account.canSee(SavedReadOwner.Workspace(it.workspace)) }) return@inTurn false
            ignoringFailure { database(account).drafts().save(changes) } != null
        }

    /** An account that can't see it gets no null, because that would say that nothing waits, now or later. */
    override suspend fun sendQueue(
        account: AccountKey,
        chat: ChatAddress,
    ): SavedSendQueue? =
        inTurn {
            if (!account.canSee(SavedReadOwner.Workspace(chat.workspace))) throw IOException("Not for this account")
            namingFailure { database(account).sends().read(chat.name) }
        }

    override suspend fun save(
        account: AccountKey,
        chat: ChatAddress,
        change: SendQueueChange,
    ): Boolean =
        inTurn {
            if (!account.canSee(SavedReadOwner.Workspace(chat.workspace))) return@inTurn false
            ignoringFailure { database(account).sends().save(chat.name, change) } != null
        }.also { if (it) change.moved?.onStored?.invoke() }

    override suspend fun chatsWithSends(
        account: AccountKey,
        organizationId: String,
    ): List<ChatAddress> =
        inTurn {
            if (!account.canSee(SavedReadOwner.Organization(organizationId))) throw IOException("Not for this account")
            namingFailure { database(account).sends().withMessages(organizationId.lowercase()) }
                .mapNotNull { it.address }
        }

    override suspend fun messages(account: AccountKey): List<String> =
        inTurn {
            if (account !in admitted) throw IOException("Not for this account")
            namingFailure { database(account).sends().everything() }
        }

    override suspend fun eraseSends(
        account: AccountKey,
        placement: Placement,
        workspaceId: String,
    ): Unit =
        inTurn {
            if (account !in admitted) return@inTurn
            ignoringFailure { database(account).sends().eraseWorkspace(placement.wireName, workspaceId.lowercase()) }
        }

    private fun AccountKey.canSee(owner: SavedReadOwner): Boolean {
        val organization =
            when (owner) {
                SavedReadOwner.Account -> null
                is SavedReadOwner.Organization -> owner.id
                is SavedReadOwner.Workspace -> owner.address.organizationId
            }
        if (this !in admitted) return false
        return organization == null || organizations[this]?.contains(organization.lowercase()) ?: true
    }

    /** Called only from [inTurn]. */
    private fun database(account: AccountKey): AccountDatabase =
        databases.getOrPut(account) {
            val home = folder.resolve(account.folderName).apply { mkdirs() }
            Room
                .databaseBuilder<AccountDatabase>(context, File(home, "saved.db").path)
                .setDriver(AndroidSQLiteDriver())
                .setQueryCoroutineContext(io)
                .addCallback(WaitForDisk)
                .build()
        }

    /** For copies of what a person attaches. They go with everything else of the account. */
    public fun files(account: AccountKey): File = folder.resolve(account.folderName).resolve("files")

    private suspend fun <T> inTurn(work: suspend () -> T): T = withContext(io) { lane.withLock { work() } }

    private inline fun <T> ignoringFailure(work: () -> T): T? =
        try {
            namingFailure(work)
        } catch (_: IOException) {
            null
        }

    /** Every failure of the storage is an [IOException]. Room has another one for a folder it can't write to. */
    private inline fun <T> namingFailure(work: () -> T): T =
        try {
            work()
        } catch (failure: SQLException) {
            throw IOException(failure)
        } catch (failure: IllegalStateException) {
            throw if (failure is CancellationException) failure else IOException(failure)
        }

    private companion object {
        const val ME = "me"
    }
}

/** A hash, because an id from the server must never name a folder by itself. */
private val AccountKey.folderName: String
    get() =
        MessageDigest
            .getInstance("SHA-256")
            .digest(WireJson.encodeToString(listOf(environment, accountId)).encodeToByteArray())
            .joinToString("") { "%02x".format(it) }

private fun row(
    owner: SavedReadOwner,
    name: String,
    value: String = "",
    at: Instant = Instant.EPOCH,
): SavedReadRow {
    val address = (owner as? SavedReadOwner.Workspace)?.address
    val organization = address?.organizationId ?: (owner as? SavedReadOwner.Organization)?.id
    return SavedReadRow(
        organization = organization.orEmpty().lowercase(),
        placement = address?.placement?.wireName.orEmpty(),
        workspace = address?.workspaceId.orEmpty().lowercase(),
        name = name,
        value = value,
        savedAt = at.toEpochMilli(),
    )
}

private val SavedReadRow.read: SavedRead get() = SavedRead(value, Instant.ofEpochMilli(savedAt))

private val SavedReadRow.address: WorkspaceAddress?
    get() =
        Placement.entries
            .find { it.wireName == placement }
            ?.let { WorkspaceAddress(it, organization, workspace) }
