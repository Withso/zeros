package build.zeros.core.home

import build.zeros.core.OrderedSaves
import build.zeros.core.SavedReadOwner
import build.zeros.core.SavedReads
import build.zeros.core.auth.AccountKey
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** The View menu of one account, which all its organizations share. It goes when the account signs out. */
internal class HomePreferences(
    account: AccountKey,
    saved: SavedReads,
    private val saves: OrderedSaves,
    scope: CoroutineScope,
) {
    private val mutableView = MutableStateFlow(HomeView())
    val view: StateFlow<HomeView> = mutableView.asStateFlow()

    /** Made before the saved copy was read, to be made on it again. Null from then on. */
    private var early: MutableList<(HomeView) -> HomeView>? = mutableListOf()
    private val restoring =
        scope.launch {
            val copy = saved.read(account, SavedReadOwner.Account, NAME)?.let { HomeView.decoded(it.value) }
            val changes = early.orEmpty()
            early = null
            mutableView.value = changes.fold(copy ?: HomeView()) { view, change -> change(view) }
            if (changes.isNotEmpty()) save()
        }

    suspend fun restored(): Unit = restoring.join()

    fun change(change: (HomeView) -> HomeView) {
        mutableView.value = change(view.value)
        early?.add(change) ?: save()
    }

    private fun save(): Unit = saves.save(SavedReadOwner.Account, NAME, view.value.encoded())

    private companion object {
        const val NAME = "home.view"
    }
}
