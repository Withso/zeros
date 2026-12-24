package build.zeros.core

import kotlinx.serialization.json.Json

/** Reads what a newer server may send: unknown fields are skipped, and an absent field equals null. */
public val WireJson: Json =
    Json {
        ignoreUnknownKeys = true
        explicitNulls = false
    }
