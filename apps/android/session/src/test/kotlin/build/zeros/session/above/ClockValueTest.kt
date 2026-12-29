package build.zeros.session.above

import kotlin.test.Test
import kotlin.test.assertEquals

class ClockValueTest {
    @Test
    fun changingTheMinuteKeepsTheRestOfTheValue() {
        assertEquals("09:10:47.125+05:30", clockValue("09:15:47.125+05:30", 9, 10, "Z"))
        assertEquals("13:15:59.123Z", clockValue("09:15:59.123Z", 13, 15, "-03:00"))
        assertEquals("00:00:40.000+00:00", clockValue("22:55:40.000+00:00", 0, 0, "Z"))
        assertEquals("09:10:00-08:00", clockValue("", 9, 10, "-08:00"))
    }
}
