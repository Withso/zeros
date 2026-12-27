package build.zeros.android.session.composer

import android.app.Activity
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.ActivityResultRegistryOwner
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.contract.ActivityResultContracts.RequestPermission
import androidx.core.app.ActivityOptionsCompat

/** The windows of Android that open over the app, and what a person does in them. */
internal class FakeWindows(
    private val context: Context,
) : ActivityResultRegistry(),
    ActivityResultRegistryOwner {
    /** What each of them was opened for, or the right that was asked for. */
    val opened = mutableListOf<String?>()

    /** What is chosen there. Null if the person only closes the window. */
    var chosen: List<Uri>? = null

    /** Whether the person gives the right. */
    var allows = false

    override val activityResultRegistry: ActivityResultRegistry get() = this

    override fun <I, O> onLaunch(
        requestCode: Int,
        contract: ActivityResultContract<I, O>,
        input: I,
        options: ActivityOptionsCompat?,
    ) {
        if (contract is RequestPermission) {
            opened += "$input"
            dispatchResult(requestCode, allows)
            return
        }
        opened += contract.createIntent(context, input).action
        val result = chosen?.let { Intent().apply { clipData = clip(it) } }
        dispatchResult(requestCode, if (result == null) Activity.RESULT_CANCELED else Activity.RESULT_OK, result)
    }

    private fun clip(uris: List<Uri>): ClipData? =
        uris.firstOrNull()?.let { first ->
            ClipData.newRawUri(null, first).apply { uris.drop(1).forEach { addItem(ClipData.Item(it)) } }
        }
}
