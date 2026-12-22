// The Android side of session replay for React Native: one method, capture(), that walks the current activity's
// View tree on the main thread and returns a wireframe of the screen (wire contract wv 1): a flat list of boxes,
// back to front, in absolute screen points. It is already masked here, so nothing private reaches JavaScript:
//   - EditText (any editable field) is an "input" box with no text; a password field is a "secure" box.
//   - TextView text is included only when the view or an ancestor carries the unmask marker (a React Native
//     nativeID or testID starting "ms-unmask"); otherwise the label is a "text" box with no text.
//   - A view with the private marker (a nativeID or testID starting "ms-private") is one "grey" box covering
//     everything in it; nothing inside is read, and it wins over the unmask marker.
//   - WebView, SurfaceView, TextureView (video, camera, maps, games) and known map/video/camera views are "grey", and
//     so is a Jetpack Compose area (it draws everything itself). When the walk is stopped by its limit on views, the
//     whole screen is "grey": what wasn't looked at may be private.
//   - ImageView is an "image" box (never its pixels). The keyboard, when shown, is a grey box at the bottom.
//   - Hidden, fully transparent, zero-size and off-screen views (and their children) are skipped.
// The JavaScript replay controller decides when to call this (at most once a second, only with consent) and
// checks the result again before anything is sent.
package com.metricsensei.analytics.reactnative

import android.app.Activity
import android.graphics.RectF
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.text.InputType
import android.text.method.PasswordTransformationMethod
import android.view.SurfaceView
import android.view.TextureView
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.webkit.WebView
import android.widget.EditText
import android.widget.HorizontalScrollView
import android.widget.ImageView
import android.widget.ScrollView
import android.widget.TextView
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.bridge.WritableMap
import com.facebook.react.uimanager.util.ReactFindViewUtil
import java.lang.reflect.Method

/** The React Native module "MsReplayCapture": see the file comment. */
class MsReplayCaptureModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
    /** The name JavaScript finds the module under (NativeModules.MsReplayCapture). */
    override fun getName(): String = "MsReplayCapture"

    /**
     * Resolves with the current screen as a frame ({"at", "s", "n": [node...]}), or null when there is no
     * activity on screen (or a dialog or another app window has the focus, which may hold anything). Never
     * rejects: a failure resolves null so replay simply skips that second.
     */
    @ReactMethod
    fun capture(promise: Promise) {
        val activity = reactApplicationContext.currentActivity
        if (activity == null) {
            promise.resolve(null)
            return
        }
        UiThreadUtil.runOnUiThread {
            try {
                val nodes = WireframeWalker.capture(activity)
                promise.resolve(nodes?.let { toFrame(it) })
            } catch (_: Throwable) {
                promise.resolve(null)
            }
        }
    }

    /** The frame JavaScript receives: the time, an empty screen name (JavaScript knows it) and the nodes. */
    private fun toFrame(nodes: List<WireNode>): WritableMap {
        val list = Arguments.createArray()
        for (n in nodes) {
            val m = Arguments.createMap()
            m.putString("k", n.kind)
            m.putDouble("x", n.x)
            m.putDouble("y", n.y)
            m.putDouble("w", n.w)
            m.putDouble("h", n.h)
            n.bg?.let { m.putString("bg", it) }
            n.fg?.let { m.putString("fg", it) }
            n.r?.let { m.putDouble("r", it) }
            n.fs?.let { m.putDouble("fs", it) }
            n.tx?.let { m.putString("tx", it) }
            list.pushMap(m)
        }
        val frame = Arguments.createMap()
        frame.putDouble("at", System.currentTimeMillis().toDouble())
        frame.putString("s", "")
        frame.putArray("n", list)
        return frame
    }
}

/** One wireframe node (the contract's node fields); sizes and positions in points (dp). */
internal class WireNode(
    val kind: String,
    val x: Double,
    val y: Double,
    val w: Double,
    val h: Double,
    val bg: String? = null,
    val fg: String? = null,
    val r: Double? = null,
    val fs: Double? = null,
    val tx: String? = null,
)

/**
 * Walks a View tree into wireframe nodes. Only plain Android classes are read, plus React Native's nativeID
 * lookup for the unmask marker. Everything runs on the main thread, so it is kept cheap: one pass, no
 * allocations beyond the nodes, positions added up from the parent's instead of asked per view.
 */
internal object WireframeWalker {
    /** The most nodes per frame (contract). */
    const val MAX_NODES = 400
    /** The longest text sent (contract). */
    const val MAX_TEXT = 200
    /** The marker that unmasks a view's text and its descendants'. */
    const val UNMASK = "ms-unmask"
    /** The marker of a private area: one grey box, nothing in it read. */
    const val PRIVATE = "ms-private"
    /** The most views looked at per capture, so a huge tree can't hold the main thread. */
    const val MAX_VISITS = 5000

    /** Simple class names (of a view or any superclass) that are never readable: shown as grey boxes. */
    private val GREY_NAMES = setOf(
        "MapView", "GoogleMap", "PlayerView", "StyledPlayerView", "VideoView", "CameraView", "PreviewView",
        "GLSurfaceView", "AdView", "NativeAdView", "AndroidComposeView",
    )

    /** Per view class: true when the class (or a superclass) is in GREY_NAMES. */
    private val greyCache = HashMap<Class<*>, Boolean>()

    /** Per drawable class: its public no-argument colour getter, or null when it has none. */
    private val colourGetters = HashMap<Class<*>, Method?>()

    /** The state of one walk: the nodes so far, the views looked at and the screen's size in pixels. */
    private class Walk(val density: Float, val screenW: Int, val screenH: Int) {
        val nodes = ArrayList<WireNode>()
        var visits = 0
    }

    /**
     * The nodes of [activity]'s window, or null when the window has no focus (a dialog, a system sheet or another
     * app is in front: React Native Modals are separate windows and are not captured).
     */
    fun capture(activity: Activity): List<WireNode>? {
        val window = activity.window ?: return null
        val root = window.decorView
        if (!root.hasWindowFocus() || root.width == 0 || root.height == 0) return null
        val metrics = activity.resources.displayMetrics
        val walk = Walk(metrics.density, metrics.widthPixels, metrics.heightPixels)
        val loc = IntArray(2)
        root.getLocationOnScreen(loc)
        // The root's own left/top and translation are added back in visit(), so start from its parent's origin.
        visit(walk, root, loc[0] - root.left - root.translationX, loc[1] - root.top - root.translationY, false)
        if (walk.visits >= MAX_VISITS) {
            // What wasn't looked at may be private.
            if (walk.nodes.size >= MAX_NODES) walk.nodes.removeAt(walk.nodes.size - 1)
            add(walk, "grey", 0f, 0f, walk.screenW.toFloat(), walk.screenH.toFloat())
        }
        addKeyboard(walk, root)
        return walk.nodes
    }

    /** Adds [view] (and, unless it is a leaf kind, its children) whose parent's content starts at ([ox], [oy]) px. */
    private fun visit(walk: Walk, view: View, ox: Float, oy: Float, unmaskedAbove: Boolean) {
        if (walk.nodes.size >= MAX_NODES || walk.visits >= MAX_VISITS) return
        walk.visits += 1
        if (view.visibility != View.VISIBLE) return
        if (isPrivate(view)) {
            // Also when it is transparent or has no size of its own: it still takes touches, or its children show.
            val area = areaCovered(walk, view, ox, oy)
            if (area.right > 0 && area.bottom > 0 && area.left < walk.screenW && area.top < walk.screenH) {
                add(walk, "grey", area.left, area.top, area.right, area.bottom)
            }
            return
        }
        if (view.alpha <= 0f || view.width <= 0 || view.height <= 0) return
        val left = ox + view.left + view.translationX
        val top = oy + view.top + view.translationY
        val right = left + view.width * view.scaleX
        val bottom = top + view.height * view.scaleY
        if (right <= 0 || bottom <= 0 || left >= walk.screenW || top >= walk.screenH) return
        val unmasked = unmaskedAbove || hasMarker(view, UNMASK)
        when {
            isGrey(view) -> {
                add(walk, "grey", left, top, right, bottom)
                return
            }
            view is EditText -> {
                // Anything typed is never sent, whatever the marker says.
                add(walk, if (isPassword(view)) "secure" else "input", left, top, right, bottom, bg = colourOf(view.background))
                return
            }
            view is TextView -> {
                val text = if (unmasked) view.text?.toString()?.take(MAX_TEXT)?.takeIf { it.isNotBlank() } else null
                add(
                    walk, "text", left, top, right, bottom,
                    bg = colourOf(view.background),
                    fg = hex(view.currentTextColor),
                    fs = (view.textSize / walk.density).toDouble(),
                    tx = text,
                )
                return
            }
            view is ImageView -> {
                add(walk, "image", left, top, right, bottom)
                return
            }
            else -> {
                val bg = colourOf(view.background)
                if (bg != null) add(walk, "box", left, top, right, bottom, bg = bg, r = radiusOf(view.background, walk.density))
            }
        }
        if (view is ViewGroup) {
            val cx = left - view.scrollX
            val cy = top - view.scrollY
            for (i in 0 until view.childCount) {
                if (walk.nodes.size >= MAX_NODES) return
                visit(walk, view.getChildAt(i), cx, cy, unmasked)
            }
        }
    }

    /**
     * The screen area in pixels that [view] and everything visible in it covers. A child may stick out of its
     * parent, or the parent may have no size of its own, so the view's own box isn't enough to hide a private area.
     */
    private fun areaCovered(walk: Walk, view: View, ox: Float, oy: Float): RectF {
        val left = ox + view.left + view.translationX
        val top = oy + view.top + view.translationY
        val area = RectF(left, top, left + view.width * view.scaleX, top + view.height * view.scaleY)
        // Children can't show outside a view that its parent, or its own scrolling, cuts to its box.
        val cut = (view.parent as? ViewGroup)?.clipChildren == true || view is ScrollView || view is HorizontalScrollView
        if (view !is ViewGroup || cut) return area
        for (i in 0 until view.childCount) {
            val child = view.getChildAt(i)
            if (child.visibility != View.VISIBLE) continue
            if (walk.visits >= MAX_VISITS) return RectF(0f, 0f, walk.screenW.toFloat(), walk.screenH.toFloat())
            walk.visits += 1
            area.union(areaCovered(walk, child, left - view.scrollX, top - view.scrollY))
        }
        return area
    }

    /** Appends one node, turning pixels into points and rounding to one decimal place. */
    private fun add(
        walk: Walk, kind: String, left: Float, top: Float, right: Float, bottom: Float,
        bg: String? = null, fg: String? = null, r: Double? = null, fs: Double? = null, tx: String? = null,
    ) {
        if (walk.nodes.size >= MAX_NODES) return
        val d = walk.density
        walk.nodes.add(
            WireNode(
                kind, round(left / d), round(top / d), round((right - left) / d), round((bottom - top) / d),
                bg, fg, r?.let(::round), fs?.let(::round), tx,
            ),
        )
    }

    /** [v] rounded to one decimal place. */
    private fun round(v: Float): Double = Math.round(v * 10.0) / 10.0

    /** [v] rounded to one decimal place. */
    private fun round(v: Double): Double = Math.round(v * 10.0) / 10.0

    /** True when [view] is marked private. */
    private fun isPrivate(view: View): Boolean = hasMarker(view, PRIVATE)

    /** True when [view] carries [marker] as its React Native nativeID or testID (the view's tag). */
    private fun hasMarker(view: View, marker: String): Boolean {
        val tag = view.tag
        if (tag is String && tag.startsWith(marker)) return true
        val nativeId = try {
            ReactFindViewUtil.getNativeId(view)
        } catch (_: Throwable) {
            null
        }
        return nativeId != null && nativeId.startsWith(marker)
    }

    /** True for views whose content can't be read or may be private: web, video, camera, maps, GL surfaces. */
    private fun isGrey(view: View): Boolean {
        if (view is WebView || view is SurfaceView || view is TextureView) return true
        return greyCache.getOrPut(view.javaClass) {
            var c: Class<*>? = view.javaClass
            var found = false
            while (c != null && c != View::class.java && !found) {
                found = c.simpleName in GREY_NAMES
                c = c.superclass
            }
            found
        }
    }

    /** True when [field] hides what is typed (any password input type, or a password transformation). */
    private fun isPassword(field: EditText): Boolean {
        val type = field.inputType
        val cls = type and InputType.TYPE_MASK_CLASS
        val variation = type and InputType.TYPE_MASK_VARIATION
        if (cls == InputType.TYPE_CLASS_TEXT && (
                variation == InputType.TYPE_TEXT_VARIATION_PASSWORD ||
                    variation == InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD ||
                    variation == InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD
                )
        ) {
            return true
        }
        if (cls == InputType.TYPE_CLASS_NUMBER && variation == InputType.TYPE_NUMBER_VARIATION_PASSWORD) return true
        return field.transformationMethod is PasswordTransformationMethod
    }

    /**
     * The background colour of [d] as "#rrggbb" / "#rrggbbaa", or null when it has none or it can't be read.
     * Plain colours and shapes are read directly; React Native's own background drawables through their public
     * colour getter (its name changed between React Native versions, so it is looked up once per class).
     */
    private fun colourOf(d: Drawable?): String? {
        if (d == null) return null
        val colour: Int? = when {
            d is ColorDrawable -> d.color
            d is GradientDrawable && Build.VERSION.SDK_INT >= 24 -> d.color?.defaultColor
            else -> {
                val getter = colourGetters.getOrPut(d.javaClass) { findColourGetter(d.javaClass) }
                try {
                    getter?.invoke(d) as? Int
                } catch (_: Throwable) {
                    null
                }
            }
        }
        if (colour == null || (colour ushr 24) == 0) return null
        return hex(colour)
    }

    /** The public no-argument getColor() / getBackgroundColor() returning an int of [c], or null. */
    private fun findColourGetter(c: Class<*>): Method? {
        for (name in arrayOf("getColor", "getBackgroundColor")) {
            try {
                val m = c.getMethod(name)
                if (m.returnType == Int::class.javaPrimitiveType) return m
            } catch (_: Throwable) {
            }
        }
        return null
    }

    /** The corner radius of a shape background in points, or null. */
    private fun radiusOf(d: Drawable?, density: Float): Double? {
        if (d !is GradientDrawable || Build.VERSION.SDK_INT < 24) return null
        val r = d.cornerRadius
        return if (r > 0f) (r / density).toDouble() else null
    }

    /** [argb] as "#rrggbb", or "#rrggbbaa" when it is not fully opaque. */
    private fun hex(argb: Int): String {
        val a = (argb ushr 24) and 0xff
        val rgb = String.format("#%06x", argb and 0xffffff)
        return if (a == 0xff) rgb else rgb + String.format("%02x", a)
    }

    /**
     * Adds the on-screen keyboard as a grey box at the bottom when it is shown. The keyboard is another app's
     * window, so it is found from the window's insets (exact from Android 11, a size guess before).
     */
    private fun addKeyboard(walk: Walk, root: View) {
        val insets: WindowInsets = root.rootWindowInsets ?: return
        val height: Int = if (Build.VERSION.SDK_INT >= 30) {
            if (!insets.isVisible(WindowInsets.Type.ime())) return
            insets.getInsets(WindowInsets.Type.ime()).bottom
        } else {
            @Suppress("DEPRECATION")
            val bottom = insets.systemWindowInsetBottom - insets.stableInsetBottom
            if (bottom < walk.screenH * 0.15f) return
            bottom
        }
        if (height <= 0) return
        val h = height.toFloat()
        val w = walk.screenW.toFloat()
        val top = walk.screenH - h
        if (walk.nodes.size >= MAX_NODES) walk.nodes.removeAt(walk.nodes.size - 1)
        add(walk, "grey", 0f, top, w, top + h)
    }
}
