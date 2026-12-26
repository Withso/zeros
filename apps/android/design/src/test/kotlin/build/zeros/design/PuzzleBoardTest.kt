package build.zeros.design

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals

/** The moves that the Mac made for some seeds. The iPhone is tested with the same file. */
class PuzzleBoardTest {
    private fun JsonElement.number(name: String) = jsonObject.getValue(name).jsonPrimitive.int

    private fun JsonElement.text(name: String) = jsonObject.getValue(name).jsonPrimitive.content

    private fun JsonElement.numbers(name: String) = jsonObject.getValue(name).jsonArray.map { it.jsonPrimitive.int }

    @Test
    fun `the tiles move as on the Mac`() {
        val vectors =
            Json
                .parseToJsonElement(
                    File(checkNotNull(System.getProperty("zeros.puzzles"))).readText(),
                ).jsonArray
        for (vector in vectors) {
            val board = PuzzleBoard(vector.text("seed"), vector.text("handSeed"))
            assertEquals(vector.numbers("initial"), board.cells)
            board.start(0.0)
            val beats =
                (0..6_000 step 20)
                    .associateWith { board.step(it.toDouble()) }
                    .filterValues { it.isNotEmpty() }
            val expected =
                vector.jsonObject.getValue("beats").jsonArray.associate { beat ->
                    beat.number("ms") to
                        beat.jsonObject.getValue("moves").jsonArray.map {
                            PuzzleBoard.Move(it.number("tile"), it.number("from"), it.number("to"), it.number("hand"))
                        }
                }
            assertEquals(expected, beats, vector.text("seed"))
            assertEquals(vector.numbers("final"), board.cells)
        }
    }
}
