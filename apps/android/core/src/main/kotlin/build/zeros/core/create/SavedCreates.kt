package build.zeros.core.create

import build.zeros.core.WireJson
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.Draft
import build.zeros.core.send.SendQueueChange
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.IOException

public class SavedCreation(
    public val revision: String,
    public val text: String,
)

public class CreateDelivery(
    public val chat: ChatAddress,
    public val change: SendQueueChange,
)

public interface SavedCreates {
    /** Throws [IOException] when the set of files still needed isn't known. */
    public suspend fun creations(account: AccountKey): Map<String, SavedCreation>

    /** Compare the revision and replace it together with the first queue and its unsent draft. */
    public suspend fun saveCreation(
        account: AccountKey,
        organizationId: String,
        previous: String?,
        next: SavedCreation,
        delivery: CreateDelivery?,
    ): Boolean
}

public suspend fun SavedCreates.retainedDrafts(account: AccountKey): List<Draft>? =
    try {
        withContext(Dispatchers.Default) {
            creations(account).values.flatMap { saved ->
                val state = WireJson.decodeFromString<CreateState>(saved.text)
                listOf(state.draft.field) +
                    state.pending.values.flatMap { item ->
                        item.messages.map { it.field } + item.field
                    }
            }
        }
    } catch (_: IOException) {
        null
    } catch (_: IllegalArgumentException) {
        null
    }
