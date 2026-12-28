package build.zeros.android

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.await
import build.zeros.core.auth.AccountKey
import build.zeros.core.auth.AuthFailure
import build.zeros.core.auth.SignInState
import build.zeros.core.chat.ChatAddress
import build.zeros.core.home.AccountHome
import build.zeros.core.home.AccountPlace
import build.zeros.core.send.SavedSends
import build.zeros.core.send.SendQueueChange
import build.zeros.core.send.needsDelivery
import build.zeros.session.SessionFields
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.IOException
import kotlin.time.Duration.Companion.minutes

/** Schedule before committing. Even a worker that starts immediately must see the result of the save. */
internal class DeliveryWork(
    private val saved: SavedSends,
    private val schedule: suspend () -> Unit,
) : SavedSends by saved {
    constructor(context: Context, saved: SavedSends) : this(saved, {
        val request =
            OneTimeWorkRequestBuilder<DeliveryWorker>()
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build()
        WorkManager
            .getInstance(context)
            .enqueueUniqueWork("delivery", ExistingWorkPolicy.REPLACE, request)
            .await()
    })

    private val writes = Mutex()
    private val revision = MutableStateFlow(0L)

    override suspend fun save(
        account: AccountKey,
        chat: ChatAddress,
        change: SendQueueChange,
    ): Boolean =
        writes.withLock {
            if (change.schedule && BuildConfig.SENDS) {
                try {
                    schedule()
                } catch (_: Exception) {
                    currentCoroutineContext().ensureActive()
                    return@withLock false
                }
            }
            saved.save(account, chat, change).also { if (it) revision.value++ }
        }

    override suspend fun leaving(
        account: AccountKey,
        organizationId: String,
    ) {
        if (!BuildConfig.SENDS) return
        try {
            if (writes.withLock { saved.needsDelivery(account, organizationId) }) schedule()
        } catch (_: Exception) {
            currentCoroutineContext().ensureActive()
            // The work scheduled at admission still owns the saved queue.
        }
    }

    /** A long turn in one organization must not use up every worker run. */
    suspend fun drainAll(
        account: AccountKey,
        home: AccountHome,
        fields: SessionFields,
    ): Boolean {
        var complete = true
        val pending =
            home.organizations.value.filter { organization ->
                writes.withLock { saved.needsDelivery(account, organization.id) }
            }
        for (organization in pending) {
            val id = organization.id
            val done =
                withTimeoutOrNull(3.minutes / pending.size) {
                    home.deliver(id) { serving ->
                        fields.deliver(serving) { drain(account, id) }
                    }
                }
            if (done == null) complete = false
        }
        return complete
    }

    suspend fun drain(
        account: AccountKey,
        organization: String,
    ) {
        while (true) {
            val before = revision.value
            if (!writes.withLock { saved.needsDelivery(account, organization) }) return
            revision.first { it != before }
        }
    }
}

/** The account owns the only senders. WorkManager only gives them time, including after a reboot. */
class DeliveryWorker(
    context: Context,
    parameters: WorkerParameters,
) : CoroutineWorker(context, parameters) {
    override suspend fun doWork(): Result {
        if (!BuildConfig.SENDS) return Result.success()
        val app = applicationContext as ZerosApp
        return try {
            withTimeoutOrNull(4.minutes) {
                val auth = app.session.restore()
                if (auth is SignInState.Closed) return@withTimeoutOrNull Result.retry()
                if (auth !is SignInState.SignedIn) return@withTimeoutOrNull Result.success()
                val id = auth.me.user.id
                val signedIn = app.account.first { it?.home?.accountId == id }!!
                val home = signedIn.home
                home.place.first { it !is AccountPlace.Opening }
                val fields = withContext(Dispatchers.Main.immediate) { signedIn.fields }
                val updates = launch { home.stayLive() }
                try {
                    val done = app.delivery.drainAll(AccountKey(app.config.environment, id), home, fields)
                    if (done) Result.success() else Result.retry()
                } finally {
                    updates.cancel()
                }
            } ?: Result.retry()
        } catch (_: AuthFailure) {
            Result.retry()
        } catch (_: IOException) {
            Result.retry()
        }
    }
}
