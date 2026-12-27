package build.zeros.composer.intake

import androidx.annotation.StringRes
import build.zeros.composer.R

/** What the glass over the chat says. Null if there is no glass. */
@get:StringRes
public val Held.words: Int?
    get() =
        when (this) {
            Held.Nothing -> {
                null
            }

            Held.Welcome -> {
                R.string.composer_drop
            }

            is Held.Refused -> {
                when (why) {
                    Held.Refused.Why.Zip -> R.string.composer_drop_zip
                    Held.Refused.Why.Other -> R.string.composer_drop_other
                }
            }
        }
