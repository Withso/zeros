package build.zeros.core.create

import build.zeros.core.CloudClient
import build.zeros.core.Placement
import build.zeros.core.WireJson
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.Draft
import build.zeros.core.composer.Drafts
import build.zeros.core.composer.SavedDrafts
import build.zeros.core.composer.Words
import build.zeros.core.home.HomePhone
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class CreationRestoreTest :
    SavedCreates,
    SavedDrafts {
    private val org = "org"
    private val empty = CreateState(CreateDraft(org))
    private val words = Draft(Words("New words"))
    private var row = SavedCreation("original", "{")
    private var full = false
    private var unavailable = false
    private val previousWrites = mutableListOf<String?>()

    override suspend fun creations(account: AccountKey): Map<String, SavedCreation> {
        if (unavailable) throw IOException()
        return mapOf(org to row)
    }

    override suspend fun saveCreation(
        account: AccountKey,
        organizationId: String,
        previous: String?,
        next: SavedCreation,
        delivery: CreateDelivery?,
    ): Boolean {
        assertEquals(org, organizationId)
        assertNull(delivery)
        previousWrites += previous
        if (full || previous != row.revision) return false
        row = next
        return true
    }

    override suspend fun drafts(account: AccountKey): Map<ChatAddress, String> = emptyMap()

    override suspend fun saveDrafts(
        account: AccountKey,
        changes: Map<ChatAddress, String?>,
    ): Boolean = error("No chat")

    override suspend fun eraseWorkspace(
        account: AccountKey,
        placement: Placement,
        workspaceId: String,
    ) = Unit

    private fun TestScope.open(): WorkspaceCreates {
        val home = HomePhone(this)
        val store = this@CreationRestoreTest
        return WorkspaceCreates(
            home.account,
            org,
            CloudClient("https://api.example.com") { error("No request") },
            store,
            home.hasNetwork,
            backgroundScope,
            home.clock,
            Drafts(home.account, store, backgroundScope, StandardTestDispatcher(testScheduler)),
            { error("No workspace") },
        ) { error("No delivery") }.also { runCurrent() }
    }

    @Test
    fun unreadableRowIsReplacedOnlyByASuccessfulEditAtItsOwnRevision() =
        runTest {
            val before = row
            val first = open()
            assertEquals(empty, first.state.value)
            assertFalse(first.storageFailed.value)
            assertTrue(previousWrites.isEmpty())
            assertNull(retainedDrafts(HomePhone(this).account))
            full = true
            assertFalse(first.edit { it.copy(field = words) })
            assertSame(before, row)
            val second = open()
            full = false
            assertTrue(second.edit { it.copy(field = words) })
            assertEquals(listOf<String?>("original", "original"), previousWrites)
            assertFalse(first.edit { it.copy(field = Draft()) })
            assertEquals(
                words,
                open()
                    .state.value
                    ?.draft
                    ?.field,
            )
            assertEquals<List<Draft>?>(listOf(words), retainedDrafts(HomePhone(this).account))
        }

    @Test
    fun anotherOrganizationsDraftCannotBeRestoredOrDispatched() =
        runTest {
            val other = CreateDraft("other", field = words)
            val item =
                PendingCreate(
                    "pending",
                    0,
                    other,
                    Draft(),
                    emptyList(),
                    CreateStage.Creating,
                    body = "request",
                    key = "first",
                )
            row = SavedCreation("foreign", WireJson.encodeToString(CreateState(other, mapOf(item.id to item))))
            val owner = open()
            assertEquals(empty, owner.state.value)
            assertNull(retainedDrafts(HomePhone(this).account))
            assertTrue(owner.edit { it.copy(field = words) })
            assertEquals(listOf<String?>("foreign"), previousWrites)
            assertEquals(
                words,
                open()
                    .state.value
                    ?.draft
                    ?.field,
            )
        }

    @Test
    fun temporaryReadFailureDoesNotReplaceAnExistingDraft() =
        runTest {
            val saved = CreateState(CreateDraft(org, field = words))
            row = SavedCreation("good", WireJson.encodeToString(saved))
            unavailable = true
            val owner = open()
            assertTrue(owner.storageFailed.value)
            assertNull(owner.state.value)
            unavailable = false
            advanceTimeBy(5000)
            runCurrent()
            assertEquals(saved, owner.state.value)
            assertTrue(previousWrites.isEmpty())
        }
}
