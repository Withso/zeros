package build.zeros.core.relay

import kotlinx.serialization.json.JsonObject

internal class RelayPass private constructor(
    val pin: RelayPin,
    val scope: String,
    val epoch: Long,
    val exp: Long,
    @Transient val id: String,
    @Transient private val signature: String,
) {
    companion object {
        // Only a sealed pairing or a verified welcome supplies passes. The room verifies its own signature.
        fun read(
            pin: RelayPin,
            input: JsonObject,
            now: Long,
        ): RelayPass =
            checkedRelay {
                input.fields("roomId", "scope", "epoch", "exp", "passId", "signature")
                check(input.text("roomId") == pin.roomId)
                val scope = input.text("scope")
                check(scope in setOf("session", "reentry", "recovery"))
                val epoch = input.number("epoch")
                val exp = input.number("exp")
                check(epoch > 0 && now in 0 until exp)
                val id = input.text("passId")
                decoded(id, 16)
                val signature = input.text("signature")
                decoded(signature, 64)
                RelayPass(pin, scope, epoch, exp, id, signature)
            }
    }
}
