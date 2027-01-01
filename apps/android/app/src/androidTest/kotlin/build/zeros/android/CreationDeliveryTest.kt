package build.zeros.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.cloud.AccountStore
import build.zeros.core.WireJson
import build.zeros.core.auth.AccountKey
import build.zeros.core.create.CreateDraft
import build.zeros.core.create.CreateProject
import build.zeros.core.create.CreateRepository
import build.zeros.core.create.CreateStage
import build.zeros.core.create.CreateState
import build.zeros.core.create.PendingCreate
import build.zeros.core.create.SavedCreation
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class CreationDeliveryTest {
    @Test
    fun theAccountStoreAloneFollowsTheRollout() =
        runBlocking {
            val store = AccountStore(InstrumentationRegistry.getInstrumentation().targetContext)
            var scheduled = 0
            val work = DeliveryWork(store) { scheduled++ }
            val enabled = BuildConfig.NEW_SESSION && BuildConfig.SENDS
            assertEquals(enabled, work.admit { true } == true)
            assertEquals(if (enabled) 1 else 0, scheduled)
        }

    @Test
    fun withoutACreationStoreOnlyTheOrdinarySenderIsAvailable() =
        runBlocking {
            val store = AccountStore(InstrumentationRegistry.getInstrumentation().targetContext)
            var scheduled = 0
            val work = DeliveryWork(store, starts = null) { scheduled++ }
            val admitted = work.admit { true }
            assertNull(admitted)
            assertEquals(0, scheduled)
        }

    @Test
    fun cancellingAdmissionBeforeSchedulingDoesNotStartCreation() =
        runBlocking {
            val store = AccountStore(InstrumentationRegistry.getInstrumentation().targetContext)
            val scheduling = CompletableDeferred<Unit>()
            val work =
                DeliveryWork(store, store) {
                    scheduling.complete(Unit)
                    awaitCancellation()
                }
            var submitted = false
            val admission = launch { work.admit { submitted = true } }
            scheduling.await()
            admission.cancelAndJoin()
            assertTrue(!submitted)
        }

    @Test
    fun leavingAnOfflineCreationSchedulesDeliveryEvenBeforeThereIsAChat() =
        runBlocking {
            val account = AccountKey("alpha", "member")
            val store = AccountStore(InstrumentationRegistry.getInstrumentation().targetContext)
            store.eraseAll()
            store.open(account, me(account, "org"))
            val draft =
                CreateDraft(
                    "org",
                ).choose(CreateProject("org", "Site", listOf(CreateRepository("sample/site", "main"))))
            val item =
                PendingCreate(
                    "pending",
                    0,
                    draft,
                    draft.field,
                    emptyList(),
                    CreateStage.Waiting,
                    body = """{"organizationId":"org","repository":"sample/site"}""",
                    key = "first",
                )
            val state = CreateState(draft, mapOf(item.id to item))
            val row = SavedCreation("one", WireJson.encodeToString(state))
            assertTrue(store.saveCreation(account, "org", null, row, null))
            var scheduled = 0
            val worker = DeliveryWork(store, store) { scheduled++ }
            worker.leaving(account, "other")
            assertEquals(0, scheduled)
            worker.leaving(account, "org")
            assertEquals(1, scheduled)
            store.eraseAll()
        }
}
