package build.zeros.home.create

import androidx.compose.runtime.Composable
import build.zeros.core.Organization
import build.zeros.core.SavedReadChange
import build.zeros.core.SavedReadOwner
import build.zeros.core.SavedReads
import build.zeros.core.WireJson
import build.zeros.core.auth.AccountKey
import build.zeros.core.create.CreateDraft
import build.zeros.core.home.OrganizationHome
import java.time.Instant

public interface WorkspaceStarts {
    @Composable
    public fun Workspace(
        home: OrganizationHome,
        id: String,
        content: @Composable () -> Unit,
    )

    @Composable
    public fun Screen(
        home: OrganizationHome,
        organization: Organization,
        id: String,
        back: () -> Unit,
        draft: () -> Unit,
        open: @Composable (String, () -> Unit) -> Unit,
    )
}

public class ConfirmedStart(
    private val account: AccountKey,
    private val saved: SavedReads,
) {
    private val name = "confirmed-start"

    internal suspend fun read(id: String): String? = saved.read(account, SavedReadOwner.Organization(id), name)?.value

    internal suspend fun save(
        id: String,
        value: String?,
    ) {
        saved.save(account, listOf(SavedReadChange(SavedReadOwner.Organization(id), name, value)), Instant.now())
    }
}

internal fun CreateDraft.confirmation(): String? {
    val chosen = project ?: return null
    val choice = field.choice ?: return null
    return WireJson.encodeToString(chosen) + WireJson.encodeToString(choice)
}
