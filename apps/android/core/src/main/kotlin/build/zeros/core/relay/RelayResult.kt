package build.zeros.core.relay

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

internal sealed interface RelayResult {
    class Ended(
        val reason: String,
    ) : RelayResult

    class Welcome(
        val session: RelayPass,
        val reentry: RelayPass,
        val epoch: Long,
        val expiresAt: Long?,
        val repositories: Map<String, List<String>>,
    ) : RelayResult

    companion object {
        private val capabilities =
            setOf("read", "edit", "create-workspace", "commit-local", "push-publish", "run-agent", "terminal")

        fun read(
            pin: RelayPin,
            body: JsonObject,
            now: Long,
        ): RelayResult {
            if (body.text("type") == "access-ended") {
                body.fields("type", "reason")
                val reason = body.text("reason")
                check(reason in setOf("expired", "revoked", "grant-changed"))
                return Ended(reason)
            }
            body.fields("type", "controllerId", "grant", "session", "reentry")
            check(body.text("type") == "welcome" && body.text("controllerId") == pin.controllerId)
            val session = RelayPass.read(pin, body.getValue("session").jsonObject, now)
            val reentry = RelayPass.read(pin, body.getValue("reentry").jsonObject, now)
            check(session.scope == "session" && reentry.scope == "reentry")
            check(session.epoch == reentry.epoch && session.id != reentry.id)
            val grant = body.getValue("grant").jsonObject
            val expiry = if ("expiresAt" in grant) grant.number("expiresAt") else null
            JsonObject(grant - "expiresAt").fields("grantEpoch", "repositories")
            val epoch = grant.number("grantEpoch")
            check(epoch > 0)
            if (expiry != null) check(session.exp <= expiry && reentry.exp <= expiry)
            val repositories =
                grant.getValue("repositories").jsonObject.mapValues { (key, value) ->
                    check(key.length in 1..256 && value.jsonArray.size in 1..7)
                    value.jsonArray.map {
                        val item = it.jsonPrimitive
                        check(item.isString && item.content in capabilities)
                        item.content
                    }
                }
            return Welcome(session, reentry, epoch, expiry, repositories)
        }
    }
}
