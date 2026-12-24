package build.zeros.core

import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.descriptors.PrimitiveKind
import kotlinx.serialization.descriptors.PrimitiveSerialDescriptor
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.CompositeDecoder
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonEncoder
import kotlinx.serialization.json.JsonPrimitive

/**
 * A value from a list the server can extend. One this version doesn't know is kept as sent, so it can't make a whole
 * reply unreadable. Only replies use it: a request names known values.
 */
@Serializable(with = ServerValueSerializer::class)
public sealed interface ServerValue<out T : Any> {
    public data class Known<out T : Any>(
        public val value: T,
    ) : ServerValue<T>

    public data class Unknown(
        public val raw: String,
    ) : ServerValue<Nothing>
}

public val <T : Any> ServerValue<T>.known: T?
    get() = (this as? ServerValue.Known)?.value

@OptIn(ExperimentalSerializationApi::class)
internal class ServerValueSerializer<T : Any>(
    private val values: KSerializer<T>,
) : KSerializer<ServerValue<T>> {
    override val descriptor: SerialDescriptor =
        PrimitiveSerialDescriptor("ServerValue<${values.descriptor.serialName}>", PrimitiveKind.STRING)

    override fun deserialize(decoder: Decoder): ServerValue<T> {
        val raw = decoder.decodeString()
        if (values.descriptor.getElementIndex(raw) == CompositeDecoder.UNKNOWN_NAME) return ServerValue.Unknown(raw)
        val json = (decoder as JsonDecoder).json
        return ServerValue.Known(json.decodeFromJsonElement(values, JsonPrimitive(raw)))
    }

    override fun serialize(
        encoder: Encoder,
        value: ServerValue<T>,
    ) {
        when (value) {
            is ServerValue.Known -> (encoder as JsonEncoder).encodeSerializableValue(values, value.value)
            is ServerValue.Unknown -> encoder.encodeString(value.raw)
        }
    }
}
