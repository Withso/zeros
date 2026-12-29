package build.zeros.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.cloud.AccountStore
import build.zeros.core.AccountUser
import build.zeros.core.MeResponse
import build.zeros.core.Organization
import build.zeros.core.OrganizationWorkspaceCapabilities
import build.zeros.core.PersonalFolder
import build.zeros.core.Placement
import build.zeros.core.SavedRead
import build.zeros.core.SavedReadChange
import build.zeros.core.SavedReadOwner
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.AccountKey
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.time.Instant

/** On a phone, because its own SQLite runs here. */
@RunWith(AndroidJUnit4::class)
class AccountStoreTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val folder = context.noBackupFilesDir.resolve("accounts")
    private val dana = AccountKey("alpha", "dana")
    private val eli = AccountKey("alpha", "eli")
    private val time = Instant.ofEpochMilli(1_766_000_000_123)
    private val first = SavedReadOwner.Organization("org-1")
    private val second = SavedReadOwner.Organization("org-2")
    private val workspace = WorkspaceAddress(Placement.Cloud, "org-1", "workspace-1")

    @Before
    @After
    fun forgetEverything() {
        folder.deleteRecursively()
    }

    @Test
    fun aLaterStartOfTheAppReadsWhatWasSaved() =
        runBlocking {
            val store = AccountStore(context)
            store.open(dana, me(dana, "org-1"))
            store.save(dana, listOf(change(first), change(SavedReadOwner.Workspace(workspace), "row")), time)

            val later = AccountStore(context)
            later.eraseAll(except = dana)

            assertEquals(me(dana, "org-1"), later.me(dana))
            assertEquals(SavedRead("list", time), later.read(dana, first, "list"))
            assertEquals(mapOf(workspace to SavedRead("row", time)), later.readWorkspaces(dana, "org-1", "row"))
            assertNull(later.read(dana, first, "row"))

            later.save(dana, listOf(SavedReadChange(first, "list", value = null)), time)
            assertNull(later.read(dana, first, "list"))
        }

    @Test
    fun signingOutLeavesNothingAndLetsNothingBackIn() =
        runBlocking {
            val store = AccountStore(context)
            for (account in listOf(dana, eli)) {
                store.open(account, me(account, "org-1"))
                store.save(account, listOf(change(first)), time)
            }
            store.eraseAll(except = eli)

            store.save(dana, listOf(change(first)), time)
            assertNull(store.me(dana))
            assertNull(store.read(dana, first, "list"))
            assertEquals(SavedRead("list", time), store.read(eli, first, "list"))
            assertEquals(1, folder.list()?.size)

            store.eraseAll()
            assertEquals(0, folder.list()?.size)

            store.open(dana, me(dana, "org-1"))
            assertNull(store.read(dana, first, "list"))
        }

    @Test
    fun signingOutTakesWhatWasSharedAndPhotographedWithIt() =
        runBlocking {
            val store = AccountStore(context)
            val files = PersonalFolder.entries.map { context.cacheDir.resolve("${it.path}/one/file.txt") }
            val other = context.cacheDir.resolve("other.txt")
            for (file in files + other) {
                file.parentFile?.mkdirs()
                file.writeText("words")
            }
            store.eraseAll(except = dana)
            assertEquals(files, files.filter { it.exists() })

            store.eraseAll()
            assertEquals(emptyList<File>(), files.filter { it.exists() })
            assertTrue("it belongs to somebody else", other.delete())
        }

    @Test
    fun anOrganizationThePersonLeftTakesItsReadsWithIt() =
        runBlocking {
            val store = AccountStore(context)
            store.open(dana, me(dana, "org-1", "org-2"))
            store.save(dana, listOf(change(first), change(SavedReadOwner.Workspace(workspace)), change(second)), time)

            store.open(dana, me(dana, "org-2"))
            store.save(dana, listOf(change(first)), time)
            assertNull(store.read(dana, first, "list"))
            assertEquals(SavedRead("list", time), store.read(dana, second, "list"))

            store.open(dana, me(dana, "org-1", "org-2"))
            assertNull(store.read(dana, first, "list"))
            assertTrue(store.readWorkspaces(dana, "org-1", "list").isEmpty())
        }

    @Test
    fun theLettersOfAnIdCanBeLargeOrSmall() =
        runBlocking {
            val store = AccountStore(context)
            store.open(dana, me(dana, "ORG-1"))
            store.save(
                dana,
                listOf(change(SavedReadOwner.Workspace(workspace.copy(workspaceId = "WORKSPACE-1")))),
                time,
            )

            assertEquals(SavedRead("list", time), store.read(dana, SavedReadOwner.Workspace(workspace), "list"))
            assertEquals(setOf(workspace), store.readWorkspaces(dana, "Org-1", "list").keys)
        }

    @Test
    fun aDamagedDatabaseStartsAgain() =
        runBlocking {
            AccountStore(context).open(dana, me(dana, "org-1"))
            // New files, because the first store still has the old ones open, and writing into those can end the process.
            for (file in folder.walk().filter { it.isFile }.toList()) {
                file.delete()
                file.writeText("x".repeat(8192))
            }

            val store = AccountStore(context)
            store.eraseAll(except = dana)
            assertNull(store.me(dana))
            store.open(dana, me(dana, "org-1"))
            assertEquals(me(dana, "org-1"), store.me(dana))
        }

    private fun change(
        owner: SavedReadOwner,
        name: String = "list",
    ) = SavedReadChange(owner, name, value = name)
}

/** What the server says about an account in these organizations. */
internal fun me(
    account: AccountKey,
    vararg organizations: String,
) = MeResponse(
    user = AccountUser(account.accountId, "${account.accountId}@example.com", displayName = null, avatarUrl = null),
    organizations =
        organizations.map {
            Organization(
                id = it,
                name = it,
                logo = null,
                role = "member",
                isPersonal = false,
                workspaceCapabilities = OrganizationWorkspaceCapabilities(local = false, cloud = true),
                seat = null,
            )
        },
)
