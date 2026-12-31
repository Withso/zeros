package build.zeros.cloud

import androidx.room3.Entity
import build.zeros.core.create.SavedCreation
import java.io.IOException

@Entity(tableName = "workspace_create", primaryKeys = ["organization", "part"])
internal data class CreationRow(
    val organization: String,
    val revision: String,
    val part: Int,
    val partCount: Int,
    val text: String,
)

internal fun List<CreationRow>.whole(): SavedCreation {
    val first = first()
    if (size != first.partCount ||
        withIndex().any { (index, row) ->
            row.part != index || row.revision != first.revision || row.partCount != size
        }
    ) {
        throw IOException("Incomplete workspace draft")
    }
    return SavedCreation(first.revision, joinToString("") { it.text })
}
