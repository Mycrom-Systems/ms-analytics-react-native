// Tests for the Android screen walk (MsReplayCaptureModule.kt) on real Views, run on the JVM with Robolectric:
//   gradle -p dev/android-check testDebugUnitTest
package com.metricsensei.analytics.reactnative

import android.app.Activity
import android.content.Context
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.TextView
import com.facebook.react.uimanager.RootView
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowLooper
import org.robolectric.util.ReflectionHelpers

/** Stands in for React Native's root view, which needs React Native running. */
private class FakeRoot(context: Context) : FrameLayout(context), RootView {
    override fun onChildStartedNativeGesture(childView: View?, ev: MotionEvent) = Unit
    override fun onChildEndedNativeGesture(childView: View, ev: MotionEvent) = Unit
    override fun handleException(t: Throwable) = Unit
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-mdpi")
class WireframeWalkerTest {
    private lateinit var activity: Activity
    /** The view everything is added to; it lets children stick out of their parents. */
    private lateinit var content: FrameLayout

    @Before
    fun setUp() {
        activity = Robolectric.buildActivity(Activity::class.java).setup().windowFocusChanged(true).get()
        content = FrameLayout(activity).apply { clipChildren = false }
        activity.setContentView(content)
    }

    /** Puts [view] at ([x], [y]) with size [w] x [h] in [parent]. */
    private fun <V : View> place(view: V, x: Int, y: Int, w: Int, h: Int, parent: ViewGroup = content): V {
        parent.addView(view, FrameLayout.LayoutParams(w, h).apply { leftMargin = x; topMargin = y })
        return view
    }

    /** What the screen shows, laid out first. */
    private fun read(): WireScreen {
        ShadowLooper.idleMainLooper()
        return WireframeWalker.capture(activity)!!
    }

    /** The top of [content] in the window (below the title bar), in points. */
    private val top: Double get() = IntArray(2).also(content::getLocationInWindow)[1].toDouble()

    @Test
    fun `React Native's root is where touches are measured from, in split screen too`() {
        assertNull(read().root)
        place(FakeRoot(activity), 0, 100, 390, 500)
        assertEquals(0.0 to top + 100, read().root)
        // The lower half of a split screen: the window starts further down the screen.
        val decor = activity.window.decorView
        ReflectionHelpers.setField(ReflectionHelpers.getField<Any>(decor, "mAttachInfo"), "mWindowTop", 422)
        assertEquals(422, IntArray(2).also(decor::getLocationOnScreen)[1])
        assertEquals(0.0 to top + 100, read().root)
        place(FakeRoot(activity), 0, 600, 390, 100)
        assertNull(read().root) // two: which one was touched isn't known
    }

    @Test
    fun `private wins over unmask on any level, and covers what sticks out`() {
        val outer = place(FrameLayout(activity).apply { tag = "ms-unmask" }, 0, 0, 300, 300)
        val inner = place(FrameLayout(activity), 0, 0, 100, 100, outer)
        place(TextView(activity).apply { text = "Diagnosis" }, 0, 0, 100, 50, inner)
        assertTrue(read().nodes.any { it.tx == "Diagnosis" })
        inner.tag = "ms-private"
        assertTrue(read().nodes.none { it.tx == "Diagnosis" })
        outer.tag = "ms-private"
        inner.tag = "ms-unmask"
        assertTrue(read().nodes.none { it.tx == "Diagnosis" })
        assertEquals(300.0, read().nodes.single { it.kind == "grey" }.w, 0.0)
    }

    @Test
    fun `what is transparent or draws itself is listed apart`() {
        val clear = place(FrameLayout(activity).apply { alpha = 0f }, 0, 0, 390, 200)
        place(Button(activity).apply { text = "1" }, 0, 0, 80, 80, clear)
        place(object : View(activity) {}, 0, 300, 200, 200)
        val screen = read()
        assertTrue(screen.nodes.none { it.y >= top })
        assertEquals(listOf(0.0 to 80.0, 300.0 to 200.0), screen.unseen.map { it.y - top to it.h })
        assertEquals("grey", screen.unseen.last().kind)
    }

    @Test
    fun `a root in a private area counts, so no touch is placed by the wrong one`() {
        place(FakeRoot(activity), 0, 100, 390, 500)
        val area = place(FrameLayout(activity).apply { tag = "ms-private" }, 0, 600, 390, 100)
        assertEquals(0.0 to top + 100, read().root)
        place(FakeRoot(activity), 0, 0, 390, 100, area)
        assertNull(read().root)
    }

    @Test
    fun `keys the app draws one by one are listed apart, and Android's keypad view is grey`() {
        for (i in 0 until 9) place(object : View(activity) {}, 45 + i % 3 * 110, 300 + i / 3 * 90, 80, 80)
        assertEquals(List(9) { "box" }, read().unseen.map { it.kind })
        assertTrue(read().nodes.none { it.y >= top })
        @Suppress("DEPRECATION")
        val keypad = place(android.inputmethodservice.KeyboardView(activity, null), 0, 0, 390, 80)
        read()
        keypad.layout(0, 0, 390, 80) // without keys it asks for no size
        assertEquals(1, read().nodes.count { it.kind == "grey" })
    }

    @Test
    fun `too much that isn't seen makes the screen not whole`() {
        val clear = place(FrameLayout(activity).apply { alpha = 0f }, 0, 0, 390, 800)
        repeat(400) { place(TextView(activity), it % 300, 0, 10, 10, clear) }
        assertFalse(read().whole)
    }

    @Test
    fun `a private area without a size, or one that starts off the window, is seen where its children show`() {
        val empty = place(FrameLayout(activity).apply { clipChildren = false; tag = "ms-private" }, 0, 0, 0, 0)
        val inside = View(activity).apply { layoutParams = FrameLayout.LayoutParams(100, 100) }
        empty.addView(inside)
        val off = place(FrameLayout(activity).apply { clipChildren = false }, -200, 300, 100, 100)
        val shown = place(View(activity).apply { tag = "ms-private" }, 0, 0, 50, 50, off)
        read()
        inside.layout(0, 0, 100, 100)
        shown.translationX = 250f
        val greys = WireframeWalker.capture(activity)!!.nodes.filter { it.kind == "grey" }
        assertEquals(listOf(0.0 to 100.0, 50.0 to 50.0), greys.map { it.x to it.w })
    }

    @Test
    fun `too many views outside the window make the screen not whole`() {
        val list = place(FrameLayout(activity).apply { clipChildren = false }, 0, 0, 390, 100)
        repeat(3000) { place(FrameLayout(activity).apply { clipChildren = false }, 0, 5000, 10, 10, list) }
        assertFalse(read().whole)
    }

    @Test
    fun `a scaled view is where it shows`() {
        val scaled = place(FrameLayout(activity).apply { scaleX = 2f; scaleY = 2f }, 100, 100, 100, 100)
        place(View(activity).apply { tag = "ms-private" }, 50, 50, 50, 50, scaled)
        val grey = read().nodes.single { it.kind == "grey" }
        assertEquals(listOf(150.0, top + 150, 100.0, 100.0), listOf(grey.x, grey.y, grey.w, grey.h))
    }

    @Test
    fun `typed text is never read`() {
        place(EditText(activity).apply { tag = "ms-unmask"; setText("4111 1111"); hint = "Card" }, 0, 0, 300, 50)
        assertEquals(1, read().nodes.count { it.kind == "input" })
        assertTrue(read().nodes.none { it.tx?.contains("4111") == true || it.tx == "Card" })
    }

    @Test
    fun `a screen with too much on it is one grey box`() {
        repeat(400) { place(TextView(activity), it % 300, it, 10, 10) }
        val screen = read()
        assertFalse(screen.whole)
        assertEquals(listOf("grey"), screen.nodes.map { it.kind })
    }
}
