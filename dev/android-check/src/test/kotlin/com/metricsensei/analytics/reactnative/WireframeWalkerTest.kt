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
