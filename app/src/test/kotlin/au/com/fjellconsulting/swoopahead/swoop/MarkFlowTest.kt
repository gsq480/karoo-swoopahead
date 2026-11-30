package au.com.fjellconsulting.swoopahead.swoop

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MarkFlowTest {
    private val t0 = 1_000_000L
    private val ask = 15_000L // when the question starts
    private val end = 35_000L // when the question ends

    @Test fun `the first press starts a mark and opens the cancel window`() {
        val f = MarkFlow()
        assertEquals(MarkFlow.Press.STARTED, f.press(t0))
        assertTrue(f.cancelOpen(t0 + 1))
        assertEquals(15, f.cancelSecondsLeft(t0))
        assertEquals(1, f.cancelSecondsLeft(t0 + 14_999))
        assertFalse(f.asking(t0 + 14_999))
    }

    @Test fun `a second press inside the window cancels it`() {
        val f = MarkFlow()
        f.press(t0)
        assertEquals(MarkFlow.Press.CANCELLED, f.press(t0 + 6_000))
        assertFalse(f.cancelOpen(t0 + 6_001))
        assertFalse(f.asking(t0 + ask))
        assertNull("a cancelled mark is never kept", f.due(t0 + 60_000))
    }

    @Test fun `after the cancel window it asks, and silence means no`() {
        val f = MarkFlow()
        f.press(t0)
        assertNull(f.cancelSecondsLeft(t0 + ask))
        assertTrue(f.asking(t0 + ask))
        assertEquals(20, f.askSecondsLeft(t0 + ask))
        assertNull(f.due(t0 + end - 1))
        assertEquals(false, f.due(t0 + end))
        assertNull("kept once only", f.due(t0 + end + 1))
    }

    @Test fun `a press while asking means aggressive, and is kept at once`() {
        val f = MarkFlow()
        f.press(t0)
        assertEquals(MarkFlow.Press.YES, f.press(t0 + 20_000))
        assertFalse(f.asking(t0 + 20_001))
        assertNull("the caller keeps it on YES, so nothing is left due", f.due(t0 + end))
    }

    @Test fun `the Mark aggressive button skips the question`() {
        val f = MarkFlow()
        assertEquals(MarkFlow.Press.STARTED, f.press(t0, aggressive = true))
        assertFalse(f.asking(t0 + ask))
        assertEquals(true, f.due(t0 + ask))
    }

    @Test fun `a second press of Mark aggressive cancels it`() {
        val f = MarkFlow()
        f.press(t0, aggressive = true)
        assertEquals(MarkFlow.Press.CANCELLED, f.press(t0 + 3_000, aggressive = true))
        assertNull(f.due(t0 + end))
    }

    @Test fun `a press after the question has run out starts a new mark`() {
        val f = MarkFlow()
        f.press(t0)
        assertEquals(false, f.due(t0 + end))
        assertEquals(MarkFlow.Press.STARTED, f.press(t0 + end + 1_000))
    }

    @Test fun `press, cancel, press again marks`() {
        val f = MarkFlow()
        f.press(t0)
        f.press(t0 + 2_000)
        assertEquals(MarkFlow.Press.STARTED, f.press(t0 + 4_000))
        assertEquals(t0 + 4_000, f.startedMs)
        assertEquals(false, f.due(t0 + 4_000 + end))
    }

    @Test fun `nothing is due or asked before any press`() {
        assertNull(MarkFlow().due(t0))
        assertFalse(MarkFlow().cancelOpen(t0))
        assertFalse(MarkFlow().asking(t0))
    }
}
