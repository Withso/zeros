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
    fun anUnreadableOrMisdirectedRequestIsNeverRestoredForDelivery() =
        runTest {
            val project = CreateProject(org, "Site", listOf(CreateRepository("sample/site", "main")), "site")
            val selection = CreateDraft(org).choose(project).start("sample/site", CreateStart("topic"))
            val request = selection.request()
            val item =
                PendingCreate(
                    "pending",
                    0,
                    selection,
                    words,
                    emptyList(),
                    CreateStage.Waiting,
                    body = WireJson.encodeToString(request),
                    key = "first",
                )
            val account = HomePhone(this).account

            fun store(pending: PendingCreate) {
                val state = empty.copy(pending = mapOf(pending.id to pending))
                row = SavedCreation("previous", WireJson.encodeToString(state))
            }
            for (bad in listOf(
                item.copy(body = WireJson.encodeToString(request.copy(organizationId = "other"))),
                item.copy(body = WireJson.encodeToString(request.copy(projectId = "other"))),
                item.copy(body = WireJson.encodeToString(request.copy(repository = "sample/other"))),
                item.copy(body = WireJson.encodeToString(request.copy(baseBranch = "other"))),
                item.copy(body = "{"),
                item.copy(key = ""),
                item.copy(key = "not a header"),
                item.copy(selection = CreateDraft(org)),
                item.copy(selection = selection.copy(project = project.copy(repositories = emptyList()))),
            )) {
                store(bad)
                assertNull(row.stateFor(account, org))
                assertNull(retainedDrafts(account))
            }
            val owner = open()
            assertEquals(empty, owner.state.value)
            assertTrue(previousWrites.isEmpty())
            assertTrue(owner.edit { it.copy(field = words) })
            assertEquals(listOf<String?>("previous"), previousWrites)
            assertEquals(
                words,
                open()
                    .state.value
                    ?.draft
                    ?.field,
            )
            assertNull(row.stateFor(account.copy(accountId = "other"), org))
            assertNull(row.stateFor(account.copy(environment = "other"), org))
        }

    @Test
    fun olderRequestsKeepTheirExactContentAndKey() =
        runTest {
            val primary = CreateRepository("sample/site", "main")
            val secondary = CreateRepository("sample/tests", "main")
            val legacy = CreateDraft(org).choose(CreateProject(org, "Site", listOf(primary)))
            val project = CreateProject(org, "Site", listOf(primary, secondary), "site")
            val several = CreateDraft(org).choose(project).start(secondary.repository, CreateStart("stable"))
            val account = HomePhone(this).account
            for (selection in listOf(legacy, several)) {
                val body = WireJson.encodeToString(selection.request()).dropLast(1) + """, "additional": true}"""
                val item =
                    PendingCreate(
                        "pending",
                        0,
                        selection,
                        words,
                        emptyList(),
                        CreateStage.Unknown,
                        body = body,
                        key = "original",
                        dispatched = true,
                    )
                val state = empty.copy(pending = mapOf(item.id to item))
                row = SavedCreation("previous", WireJson.encodeToString(state))
                assertEquals(item, row.stateFor(account, org)?.pending?.get(item.id))
                val owner = open()
                assertTrue(owner.edit { it.copy(field = words) })
                assertEquals(
                    item,
                    open()
                        .state.value
                        ?.pending
                        ?.get(item.id),
                )
                if (selection == several) {
                    val damaged = item.copy(body = body.replace("stable", "other"))
                    row = SavedCreation("previous", WireJson.encodeToString(state.with(damaged)))
                    assertNull(row.stateFor(account, org))
                }
            }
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
