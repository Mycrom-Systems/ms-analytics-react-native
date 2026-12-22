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
//   - Hidden, zero-size and off-screen views are skipped, and so are transparent ones, but those still take touches: what
//     is in them, and any big view that draws itself in a way that can't be told, counts when a tap is judged.
//   - A screen with too much on it is one grey box.
// The JavaScript replay controller decides when to call this (at most once a second, only with consent) and
// checks the result again before anything is sent.
package com.metricsensei.analytics.reactnative

import android.app.Activity
import android.graphics.Matrix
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
import com.facebook.react.R as ReactR
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.bridge.WritableArray
import com.facebook.react.bridge.WritableMap
import com.facebook.react.uimanager.RootView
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
                promise.resolve(WireframeWalker.capture(activity)?.let { toFrame(it) })
            } catch (_: Throwable) {
                promise.resolve(null)
            }
        }
    }

    /**
     * The frame JavaScript receives: the time, an empty screen name (JavaScript knows it), the nodes ("n") and, only to
     * judge taps, what takes touches without being seen ("u"), whether everything was looked at ("whole") and where the
     * React root is ("ox", "oy"; left out when that isn't sure).
     */
    private fun toFrame(screen: WireScreen): WritableMap {
        val frame = Arguments.createMap()
        frame.putDouble("at", System.currentTimeMillis().toDouble())
        frame.putString("s", "")
        frame.putArray("n", toList(screen.nodes))
        frame.putArray("u", toList(screen.unseen))
        frame.putBoolean("whole", screen.whole)
        screen.root?.let { (x, y) ->
            frame.putDouble("ox", x)
            frame.putDouble("oy", y)
        }
        return frame
    }

    /** [nodes] as JavaScript objects. */
    private fun toList(nodes: List<WireNode>): WritableArray {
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
        return list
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
 * One screen: its nodes, what takes touches without being seen, whether everything was looked at, and the left top
 * corner of the React root in points (null when there isn't exactly one).
 */
internal class WireScreen(
    val nodes: List<WireNode>, val unseen: List<WireNode>, val whole: Boolean, val root: Pair<Double, Double>?,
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
    /** The most views looked at outside the window (a long list that isn't clipped). */
    private const val MAX_OUTSIDE = 3000
    /** A view that draws itself and is bigger than this both ways, in points, could hold a keypad. */
    private const val CANVAS = 100f
    /** Packages whose views show everything they are through their type: never an unknown drawing. */
    private val KNOWN_PACKAGES = listOf("android.", "androidx.", "com.google.android.material.", "com.facebook.react.")

    /** Simple class names (of a view or any superclass) that are never readable: shown as grey boxes. */
    private val GREY_NAMES = setOf(
        "MapView", "GoogleMap", "PlayerView", "StyledPlayerView", "VideoView", "CameraView", "PreviewView",
        "GLSurfaceView", "AdView", "NativeAdView", "AndroidComposeView", "KeyboardView",
    )

    /** Per view class: true when the class (or a superclass) is in GREY_NAMES. */
    private val greyCache = HashMap<Class<*>, Boolean>()

    /** Per drawable class: its public no-argument colour getter, or null when it has none. */
    private val colourGetters = HashMap<Class<*>, Method?>()

    /** The state of one walk of a window of [width] x [height] pixels: the nodes so far and the views looked at. */
    private class Walk(val density: Float, val width: Int, val height: Int) {
        val nodes = ArrayList<WireNode>()
        /** What isn't drawn but still takes touches; only used to judge taps. */
        val unseen = ArrayList<WireNode>()
        var visits = 0
        /** Views looked at outside the window. */
        var outside = 0
        /** React Native's root view in this window; null when there is none, or more than one. */
        var root: RectF? = null
        var rootsSeen = 0

        /** True once a limit stopped the walk. */
        val full: Boolean
            get() = nodes.size >= MAX_NODES || unseen.size >= MAX_NODES || visits >= MAX_VISITS || outside >= MAX_OUTSIDE
    }

    /**
     * Where a view puts its children, in the window's pixels: at an offset, or by a matrix once a view above is scaled,
     * turned or moved by an animation.
     */
    private class Place(val x: Float, val y: Float, val matrix: Matrix?) {
        /** The box of [view], a child of this place. */
        fun boxOf(view: View): RectF {
            val box = RectF(0f, 0f, view.width.toFloat(), view.height.toFloat())
            if (!view.matrix.isIdentity) view.matrix.mapRect(box)
            box.offset(view.left.toFloat(), view.top.toFloat())
            if (matrix != null) matrix.mapRect(box) else box.offset(x, y)
            return box
        }

        /** Where [view], a child of this place, puts its own children. */
        fun inside(view: View): Place {
            if (matrix == null && view.matrix.isIdentity) {
                return Place(x + view.left - view.scrollX, y + view.top - view.scrollY, null)
            }
            val m = if (matrix != null) Matrix(matrix) else Matrix().apply { setTranslate(x, y) }
            m.preTranslate(view.left.toFloat(), view.top.toFloat())
            m.preConcat(view.matrix)
            m.preTranslate(-view.scrollX.toFloat(), -view.scrollY.toFloat())
            return Place(0f, 0f, m)
        }
    }

    /**
     * The wireframe of [activity]'s window, or null when the window has no focus (a dialog, a system sheet or another
     * app is in front: React Native Modals are separate windows and are not captured). Everything is in the window's own
     * coordinates, as touches are, so it also holds in split screen.
     */
    fun capture(activity: Activity): WireScreen? {
        val window = activity.window ?: return null
        val root = window.decorView
        if (!root.hasWindowFocus() || root.width == 0 || root.height == 0) return null
        val density = activity.resources.displayMetrics.density.takeIf { it > 0f } ?: 1f
        val walk = Walk(density, root.width, root.height)
        visit(walk, root, Place(-root.left.toFloat(), -root.top.toFloat(), null), false, false)
        val whole = !walk.full
        if (!whole) {
            // What wasn't looked at may be private, and half a keypad can't be recognised.
            walk.nodes.clear()
            add(walk, "grey", RectF(0f, 0f, walk.width.toFloat(), walk.height.toFloat()))
        }
        addKeyboard(walk, root)
        val d = walk.density
        return WireScreen(walk.nodes, walk.unseen, whole, walk.root?.let { round(it.left / d) to round(it.top / d) })
    }

    /**
     * Adds [view] (and, unless it is a leaf kind, its children), a child of [at]. [hidden] is true inside a transparent
     * view: nothing there is drawn, but it takes touches.
     */
    private fun visit(walk: Walk, view: View, at: Place, unmaskedAbove: Boolean, hidden: Boolean) {
        if (walk.full) return
        walk.visits += 1
        if (view.visibility != View.VISIBLE) return
        if (isPrivate(view)) {
            // Also when it is transparent or has no size of its own: it still takes touches, or its children show.
            val area = areaCovered(walk, view, at)
            if (shows(walk, area)) add(walk, "grey", area)
            countRoots(walk, view)
            return
        }
        val box = at.boxOf(view)
        val unmasked = unmaskedAbove || hasMarker(view, UNMASK)
        val unseen = hidden || view.alpha <= 0f
        if (view is RootView) walk.root = if (walk.rootsSeen++ == 0) box else null
        if (view.width <= 0 || view.height <= 0 || !shows(walk, box)) {
            // Its children may stick out of it, and into the window.
            if (view is ViewGroup && !view.clipChildren && !isGrey(view)) {
                walk.visits -= 1
                walk.outside += 1
                visitChildren(walk, view, at, unmasked, unseen)
            }
            return
        }
        when {
            isGrey(view) -> {
                add(walk, "grey", box, unseen = unseen)
                countRoots(walk, view)
                return
            }
            view is EditText -> {
                // Anything typed is never sent, whatever the marker says.
                add(walk, if (isPassword(view)) "secure" else "input", box, bg = colourOf(view.background), unseen = unseen)
                return
            }
            view is TextView -> {
                val text = if (unmasked) view.text?.toString()?.take(MAX_TEXT)?.takeIf { it.isNotBlank() } else null
                add(
                    walk, "text", box,
                    bg = colourOf(view.background),
                    fg = hex(view.currentTextColor),
                    fs = (view.textSize / walk.density).toDouble(),
                    tx = text,
                    unseen = unseen,
                )
                return
            }
            view is ImageView -> {
                add(walk, "image", box, unseen = unseen)
                return
            }
            else -> {
                val bg = colourOf(view.background)
                if (bg != null) {
                    add(walk, "box", box, bg = bg, r = radiusOf(view.background, walk.density), unseen = unseen)
                }
                if (drawsItself(view) && box.width() > CANVAS * walk.density && box.height() > CANVAS * walk.density) {
                    add(walk, "grey", box, unseen = true)
                } else if (bg == null && (drawsItself(view) || (isLeaf(view) && view.background != null))) {
                    // Something is drawn here that has no colour to send. It could be one key of a keypad.
                    add(walk, "box", box, unseen = true)
                }
            }
        }
        if (view is ViewGroup) visitChildren(walk, view, at, unmasked, unseen)
    }

    /** Visits the children of [group], itself a child of [at]. */
    private fun visitChildren(walk: Walk, group: ViewGroup, at: Place, unmasked: Boolean, hidden: Boolean) {
        val inside = at.inside(group)
        for (i in 0 until group.childCount) visit(walk, group.getChildAt(i), inside, unmasked, hidden)
    }

    /** True when some of [box] is in the window. */
    private fun shows(walk: Walk, box: RectF): Boolean =
        box.right > 0 && box.bottom > 0 && box.left < walk.width && box.top < walk.height

    /**
     * True for the app's own view that draws itself and has nothing in it: what it shows can't be told, and it could be a
     * keypad. Also what a Compose area looks like when its class was renamed after all.
     */
    private fun drawsItself(view: View): Boolean =
        !view.willNotDraw() && isLeaf(view) && KNOWN_PACKAGES.none { view.javaClass.name.startsWith(it) }

    /** True when [view] has nothing in it. */
    private fun isLeaf(view: View): Boolean = view !is ViewGroup || view.childCount == 0

    /**
     * Counts the React roots in [view], whose inside isn't read (a private area). Touches in them are told from their own
     * corner, so with one of these beside the app's own root a touch can't be placed.
     */
    private fun countRoots(walk: Walk, view: View) {
        if (view is RootView && walk.rootsSeen++ > 0) walk.root = null
        if (view !is ViewGroup) return
        for (i in 0 until view.childCount) {
            if (walk.full) return
            walk.visits += 1
            countRoots(walk, view.getChildAt(i))
        }
    }

    /**
     * The screen area in pixels that [view] and everything visible in it covers. A child may stick out of its
     * parent, or the parent may have no size of its own, so the view's own box isn't enough to hide a private area.
     */
    private fun areaCovered(walk: Walk, view: View, at: Place): RectF {
        val area = at.boxOf(view)
        // Children can't show outside a view that its parent, or its own scrolling, cuts to its box.
        val cut = (view.parent as? ViewGroup)?.clipChildren == true || view is ScrollView || view is HorizontalScrollView
        if (view !is ViewGroup || cut) return area
        val inside = at.inside(view)
        for (i in 0 until view.childCount) {
            val child = view.getChildAt(i)
            if (child.visibility != View.VISIBLE) continue
            if (walk.visits >= MAX_VISITS) return RectF(0f, 0f, walk.width.toFloat(), walk.height.toFloat())
            walk.visits += 1
            area.union(areaCovered(walk, child, inside))
        }
        return area
    }

    /** Appends one node, turning pixels into points and rounding to one decimal place. */
    private fun add(
        walk: Walk, kind: String, box: RectF, bg: String? = null, fg: String? = null, r: Double? = null,
        fs: Double? = null, tx: String? = null, unseen: Boolean = false,
    ) {
        val list = if (unseen) walk.unseen else walk.nodes
        if (list.size >= MAX_NODES) return
        val d = walk.density
        list.add(
            WireNode(
                kind, round(box.left / d), round(box.top / d), round(box.width() / d), round(box.height() / d),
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
        // Where React Native keeps a view's nativeID.
        val nativeId = view.getTag(ReactR.id.view_tag_native_id)
        return nativeId is String && nativeId.startsWith(marker)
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
            if (bottom < walk.height * 0.15f) return
            bottom
        }
        if (height <= 0) return
        val h = height.toFloat()
        val w = walk.width.toFloat()
        val top = walk.height - h
        if (walk.nodes.size >= MAX_NODES) walk.nodes.removeAt(walk.nodes.size - 1)
        add(walk, "grey", RectF(0f, top, w, top + h))
    }
}
