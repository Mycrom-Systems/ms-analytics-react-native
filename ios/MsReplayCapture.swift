// The iOS side of session replay for React Native: one method, capture(), that walks the key window's UIView tree
// on the main thread and returns a wireframe of the screen (wire contract wv 1): a flat list of boxes, back to
// front, in absolute screen points. It is already masked here, so nothing private reaches JavaScript:
//   - UITextField and editable UITextView are "input" boxes with no text; secure entry fields are "secure" boxes.
//   - Label text (UILabel, React Native's Text views, read-only UITextView) is included only when the view or an
//     ancestor carries the unmask marker: a React Native nativeID or testID (accessibilityIdentifier) starting
//     "ms-unmask". Otherwise the label is a "text" box with no text.
//   - A view with the private marker (a nativeID or testID starting "ms-private") is one "grey" box covering
//     everything in it; nothing inside is read, and it wins over the unmask marker.
//   - WKWebView, maps, video and camera layers, Metal/GL views and remote views (system sheets) are "grey".
//   - A SwiftUI area is "grey" too (it can't be read); UIKit views inside it are still walked and drawn on top.
//   - When the walk is stopped by a limit, the frame is one "grey" box: what wasn't looked at may be private.
//   - UIImageView is an "image" box (never its pixels). The keyboard, when shown, is a grey box.
//   - Hidden and off-screen views are skipped, and so are transparent ones, but those still take touches in React
//     Native: what is in them is listed apart ("u"), only to judge taps, and is never sent.
// Taps are measured from React Native's root view, so its place in the window goes along ("ox", "oy"); it is left out
// when there isn't exactly one root (a Modal in front has its own), and then no tap is kept.
// The JavaScript replay controller decides when to call this (at most once a second, only with consent) and checks
// the result again before anything is sent.

import Foundation
import UIKit

/// The React Native module "MsReplayCapture" (registered by MsReplayCapture.m).
@objc(MsReplayCapture)
final class MsReplayCapture: NSObject {
  /// The keyboard's frame in screen coordinates while it is shown, else .zero.
  private var keyboardFrame: CGRect = .zero

  /// Created on the main thread, because it watches keyboard notifications from the start.
  @objc static func requiresMainQueueSetup() -> Bool { true }

  /// Every call of this module runs on the main thread, where UIKit may be read.
  @objc var methodQueue: DispatchQueue { DispatchQueue.main }

  /// Starts watching the keyboard (it lives in a system window the walk can't see).
  override init() {
    super.init()
    let center = NotificationCenter.default
    center.addObserver(
      self, selector: #selector(keyboardChanged(_:)),
      name: UIResponder.keyboardWillChangeFrameNotification, object: nil)
    center.addObserver(
      self, selector: #selector(keyboardHidden(_:)),
      name: UIResponder.keyboardWillHideNotification, object: nil)
  }

  /// Stops watching the keyboard.
  deinit {
    NotificationCenter.default.removeObserver(self)
  }

  /// Notes where the keyboard is going to be.
  @objc private func keyboardChanged(_ note: Notification) {
    if let frame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect {
      keyboardFrame = frame
    }
  }

  /// Notes that the keyboard is gone.
  @objc private func keyboardHidden(_ note: Notification) {
    keyboardFrame = .zero
  }

  /// Resolves with the current screen as a frame (["at", "s", "n"]), or nil when the app isn't active or has no
  /// key window. Never rejects: a failure resolves nil so replay simply skips that second.
  @objc(capture:rejecter:)
  func capture(
    _ resolve: @escaping (Any?) -> Void,
    rejecter reject: @escaping (String?, String?, Error?) -> Void
  ) {
    let work: () -> Void = { [weak self] in
      if let frame = Wireframe.capture(keyboard: self?.keyboardFrame ?? .zero) {
        resolve(frame)
      } else {
        resolve(nil)
      }
    }
    if Thread.isMainThread {
      work()
    } else {
      DispatchQueue.main.async(execute: work)
    }
  }
}

/// Walks a UIView tree into wireframe nodes. Main thread only; kept cheap (one pass, cached class checks, a cap on
/// the views visited).
enum Wireframe {
  /// The most nodes per frame (contract).
  static let maxNodes = 400
  /// The longest text sent (contract).
  static let maxText = 200
  /// The most views looked at per capture, so a huge tree can't hold the main thread.
  static let maxVisits = 5000
  /// The marker that unmasks a view's text and its subviews' text.
  static let marker = "ms-unmask"
  /// The marker of a private area: one grey box, nothing in it read.
  static let privateMarker = "ms-private"
  /// A view that draws itself and is bigger than this both ways, in points, could hold a keypad.
  private static let canvas: CGFloat = 100

  /// Class names (of a view or a superclass) that can't be read or may be private: shown as grey boxes.
  private static let greyViews: Set<String> = [
    "WKWebView", "UIWebView", "MKMapView", "GMSMapView", "MGLMapView", "MTKView", "GLKView", "SCNView",
    "ARSCNView", "AVPlayerView", "_UIRemoteView", "PKPaymentAuthorizationView",
  ]
  /// Layer class names that mean video, camera or GPU drawing: grey boxes.
  private static let greyLayers: Set<String> = [
    "AVPlayerLayer", "AVCaptureVideoPreviewLayer", "AVSampleBufferDisplayLayer", "CAMetalLayer", "CAEAGLLayer",
  ]
  /// React Native's own text views (old and new architecture); their text is their accessibilityLabel.
  private static let reactTextViews: Set<String> = ["RCTTextView", "RCTParagraphComponentView", "RCTParagraphTextView"]

  /// Per class: the answer of `isGrey` / `isReactText`, so each class's names are looked at once.
  private static var greyCache: [ObjectIdentifier: Bool] = [:]
  private static var reactTextCache: [ObjectIdentifier: Bool] = [:]

  /// Per class: the answer of `drawsItself`.
  private static var drawsCache: [ObjectIdentifier: Bool] = [:]

  /// Per class: the answer of `isSwiftUIHost`.
  private static var swiftUICache: [ObjectIdentifier: Bool] = [:]

  /// The state of one walk: the nodes so far, the views looked at and the window being walked.
  private final class Walk {
    var nodes: [[String: Any]] = []
    /// What isn't drawn but still takes touches; only used to judge taps.
    var unseen: [[String: Any]] = []
    var visits = 0
    /// Where React Native's root views are.
    var roots: [CGPoint] = []
    let window: UIWindow
    init(window: UIWindow) { self.window = window }
    /// True once a limit stopped the walk.
    var full: Bool {
      nodes.count >= Wireframe.maxNodes || unseen.count >= Wireframe.maxNodes || visits >= Wireframe.maxVisits
    }
  }

  /// The frame of the key window, or nil when the app isn't in the foreground.
  static func capture(keyboard: CGRect) -> [String: Any]? {
    guard UIApplication.shared.applicationState == .active, let window = keyWindow() else { return nil }
    return read(window: window, keyboard: keyboard)
  }

  /// What `window` shows; separate from `capture` so tests can pass a window of their own.
  static func read(window: UIWindow, keyboard: CGRect) -> [String: Any] {
    let walk = Walk(window: window)
    visit(window, walk: walk, unmaskedAbove: false, hiddenAbove: false)
    let whole = !walk.full
    if !whole {
      walk.nodes.removeAll()
      add(walk, "grey", window.bounds)
    }
    if !keyboard.isEmpty {
      let rect = window.convert(keyboard, from: window.screen.coordinateSpace)
      if rect.intersects(window.bounds) {
        add(walk, "grey", rect)
      }
    }
    var frame: [String: Any] = [
      "at": (Date().timeIntervalSince1970 * 1000).rounded(), "s": "", "n": walk.nodes, "u": walk.unseen,
      "whole": whole,
    ]
    if walk.roots.count == 1 {
      frame["ox"] = round1(walk.roots[0].x)
      frame["oy"] = round1(walk.roots[0].y)
    }
    return frame
  }

  /// The window the person sees: the key window of the foreground scene.
  private static func keyWindow() -> UIWindow? {
    if #available(iOS 13.0, *) {
      for scene in UIApplication.shared.connectedScenes where scene.activationState == .foregroundActive {
        if let windows = (scene as? UIWindowScene)?.windows, let key = windows.first(where: { $0.isKeyWindow }) {
          return key
        }
      }
    }
    return UIApplication.shared.windows.first(where: { $0.isKeyWindow })
  }

  /// Adds `view` (and, unless it is a leaf kind, its subviews in drawing order: back to front).
  /// `hiddenAbove` is true inside a transparent view.
  private static func visit(_ view: UIView, walk: Walk, unmaskedAbove: Bool, hiddenAbove: Bool) {
    if walk.full { return }
    walk.visits += 1
    if view.isHidden { return }
    if isReactRoot(view) { walk.roots.append(view.convert(view.bounds.origin, to: walk.window)) }
    let unseen = hiddenAbove || view.alpha < 0.01
    if hasMarker(view, privateMarker) {
      let area = areaCovered(by: view, walk: walk)
      if area.intersects(walk.window.bounds) { add(walk, "grey", area) }
      for sub in view.subviews { countRoots(in: sub, walk: walk) }
      return
    }
    let rect = view.convert(view.bounds, to: walk.window)
    let unmasked = unmaskedAbove || hasMarker(view, marker)
    if rect.isEmpty || !rect.intersects(walk.window.bounds) {
      // Nothing of it shows, but its subviews may stick out of it.
      if !view.clipsToBounds && !isGrey(view) && !isLeaf(view) {
        visitSubviews(of: view, walk: walk, unmasked: unmasked, unseen: unseen)
      }
      return
    }
    if isGrey(view) {
      add(walk, "grey", rect, unseen: unseen)
      for sub in view.subviews { countRoots(in: sub, walk: walk) }
      return
    }
    if drawsItself(view) {
      // One key of a keypad, or a whole one: what it shows can't be told. Only to judge taps, never sent.
      let big = rect.width > canvas && rect.height > canvas
      add(walk, big ? "grey" : "box", rect, unseen: true)
    }
    if unseen {
      // Nothing of it is read; a box is enough to judge a tap by. On a password field no tap is kept, seen or not.
      let secure = (view as? UITextField)?.isSecureTextEntry ?? (view as? UITextView)?.isSecureTextEntry ?? false
      if secure || isLeaf(view) || colour(of: view) != nil {
        add(walk, secure ? "secure" : "box", rect, unseen: true)
      }
      if !isLeaf(view) { visitSubviews(of: view, walk: walk, unmasked: false, unseen: true) }
      return
    }
    if let field = view as? UITextField {
      // Anything typed is never sent, whatever the marker says.
      add(walk, field.isSecureTextEntry ? "secure" : "input", rect, bg: colour(of: view))
      return
    }
    if let textView = view as? UITextView {
      if textView.isSecureTextEntry {
        add(walk, "secure", rect, bg: colour(of: view))
      } else if textView.isEditable {
        add(walk, "input", rect, bg: colour(of: view))
      } else {
        add(
          walk, "text", rect, bg: colour(of: view), fg: hex(textView.textColor),
          fs: textView.font.map { Double($0.pointSize) }, tx: unmasked ? textView.text : nil)
      }
      return
    }
    if isSwiftUIHost(view) { add(walk, "grey", rect) }
    if let label = view as? UILabel {
      add(
        walk, "text", rect, bg: colour(of: view), fg: hex(label.textColor), fs: Double(label.font.pointSize),
        tx: unmasked ? label.text : nil)
      return
    }
    if isReactText(view) {
      add(walk, "text", rect, bg: colour(of: view), tx: unmasked ? view.accessibilityLabel : nil)
      return
    }
    if view is UIImageView {
      add(walk, "image", rect, r: radius(of: view))
      return
    }
    let bg = colour(of: view)
    let border = view.layer.borderWidth > 0 && (view.layer.borderColor.map { $0.alpha > 0 } ?? false)
    if bg != nil || border {
      add(walk, "box", rect, bg: bg, r: radius(of: view))
    }
    visitSubviews(of: view, walk: walk, unmasked: unmasked, unseen: false)
  }

  /// Visits `view`'s subviews in drawing order, stopping at the limits.
  private static func visitSubviews(of view: UIView, walk: Walk, unmasked: Bool, unseen: Bool) {
    for sub in view.subviews {
      if walk.full { return }
      visit(sub, walk: walk, unmaskedAbove: unmasked, hiddenAbove: unseen)
    }
  }

  /// True for a view that is one node by itself: what is inside it is never looked at.
  private static func isLeaf(_ view: UIView) -> Bool {
    view is UITextField || view is UITextView || view is UILabel || view is UIImageView || isReactText(view)
  }

  /// True for the view React Native measures touches from: the one its touch handler watches (old or new
  /// architecture).
  private static func isReactRoot(_ view: UIView) -> Bool {
    guard let watchers = view.gestureRecognizers else { return false }
    return watchers.contains { ["RCTTouchHandler", "RCTSurfaceTouchHandler"].contains(NSStringFromClass(type(of: $0))) }
  }

  /// Counts the React roots in `view`, inside something that isn't read (a private area). Touches in them are told from
  /// their own corner, so with one of these beside the app's own root a touch can't be placed.
  private static func countRoots(in view: UIView, walk: Walk) {
    if walk.full { return }
    walk.visits += 1
    if isReactRoot(view) { walk.roots.append(.zero) }
    for sub in view.subviews { countRoots(in: sub, walk: walk) }
  }

  /// The window area `view` and everything visible in it covers. A child may stick out of its parent, or the parent
  /// may have no size of its own, so the view's own box isn't enough to hide a private area.
  private static func areaCovered(by view: UIView, walk: Walk) -> CGRect {
    var area = view.convert(view.bounds, to: walk.window)
    if view.clipsToBounds { return area }
    for sub in view.subviews where !sub.isHidden {
      if walk.visits >= maxVisits { return walk.window.bounds }
      walk.visits += 1
      let inner = areaCovered(by: sub, walk: walk)
      if inner.isEmpty { continue }
      area = area.isEmpty ? inner : area.union(inner)
    }
    return area
  }

  /// Appends one node, rounding numbers to one decimal place and cutting text to the contract's length.
  private static func add(
    _ walk: Walk, _ kind: String, _ rect: CGRect, bg: String? = nil, fg: String? = nil, r: Double? = nil,
    fs: Double? = nil, tx: String? = nil, unseen: Bool = false
  ) {
    if (unseen ? walk.unseen : walk.nodes).count >= maxNodes { return }
    var node: [String: Any] = [
      "k": kind, "x": round1(rect.minX), "y": round1(rect.minY), "w": round1(rect.width), "h": round1(rect.height),
    ]
    if let bg = bg { node["bg"] = bg }
    if let fg = fg { node["fg"] = fg }
    if let r = r, r > 0 { node["r"] = round1(r) }
    if let fs = fs, fs > 0 { node["fs"] = round1(fs) }
    if let tx = tx, !tx.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      node["tx"] = String(tx.prefix(maxText))
    }
    if unseen {
      walk.unseen.append(node)
    } else {
      walk.nodes.append(node)
    }
  }

  /// `v` rounded to one decimal place.
  private static func round1(_ v: CGFloat) -> Double { round1(Double(v)) }

  /// `v` rounded to one decimal place.
  private static func round1(_ v: Double) -> Double { (v * 10).rounded() / 10 }

  /// True when the view's testID (accessibilityIdentifier) or React Native nativeID starts with `marker`.
  private static func hasMarker(_ view: UIView, _ marker: String) -> Bool {
    if let id = view.accessibilityIdentifier, id.hasPrefix(marker) { return true }
    // React Native keeps nativeID on its views: `nativeID` (old architecture, a UIView category) or `nativeId`
    // (new architecture component views). Asked only when the view answers, so other views are never touched.
    for name in ["nativeID", "nativeId"] {
      let selector = NSSelectorFromString(name)
      if view.responds(to: selector), let id = view.perform(selector)?.takeUnretainedValue() as? String,
        id.hasPrefix(marker)
      {
        return true
      }
    }
    return false
  }

  /// True for views that can't be read or may be private (web, maps, video, camera, GPU drawing, system sheets).
  private static func isGrey(_ view: UIView) -> Bool {
    let key = ObjectIdentifier(type(of: view))
    if let known = greyCache[key] { return known }
    var found = classNames(of: type(of: view)).contains { greyViews.contains($0) }
    if !found { found = classNames(of: type(of: view.layer)).contains { greyLayers.contains($0) } }
    greyCache[key] = found
    return found
  }

  /// True for a view with nothing in it whose class, not one of the phone's or React Native's own, draws it.
  private static func drawsItself(_ view: UIView) -> Bool {
    guard view.subviews.isEmpty else { return false }
    let cls: AnyClass = type(of: view)
    let key = ObjectIdentifier(cls)
    if let known = drawsCache[key] { return known }
    var found = false
    if !NSStringFromClass(cls).hasPrefix("RCT"), Bundle(for: cls).bundleIdentifier?.hasPrefix("com.apple.") != true {
      let own = [#selector(UIView.draw(_:)), #selector(UIView.draw(_:in:)), #selector(CALayerDelegate.display(_:))]
      found = own.contains {
        class_getMethodImplementation(cls, $0) != class_getMethodImplementation(UIView.self, $0)
      }
    }
    drawsCache[key] = found
    return found
  }

  /// True for a view that hosts SwiftUI content, which can't be read (its class name holds "UIHostingView").
  private static func isSwiftUIHost(_ view: UIView) -> Bool {
    let key = ObjectIdentifier(type(of: view))
    if let known = swiftUICache[key] { return known }
    let found = classNames(of: type(of: view)).contains { $0.contains("UIHostingView") }
    swiftUICache[key] = found
    return found
  }

  /// True for React Native's own text views.
  private static func isReactText(_ view: UIView) -> Bool {
    let key = ObjectIdentifier(type(of: view))
    if let known = reactTextCache[key] { return known }
    let found = classNames(of: type(of: view)).contains { reactTextViews.contains($0) }
    reactTextCache[key] = found
    return found
  }

  /// The names of `cls` and its superclasses (without a Swift module prefix), up to NSObject.
  private static func classNames(of cls: AnyClass) -> [String] {
    var names: [String] = []
    var current: AnyClass? = cls
    while let c = current, c != NSObject.self {
      let name = NSStringFromClass(c)
      names.append(name.split(separator: ".").last.map(String.init) ?? name)
      current = class_getSuperclass(c)
    }
    return names
  }

  /// The view's background colour as "#rrggbb" / "#rrggbbaa", or nil when it has none (or it is transparent).
  private static func colour(of view: UIView) -> String? {
    if let c = view.backgroundColor { return hex(c) }
    if let cg = view.layer.backgroundColor { return hex(UIColor(cgColor: cg)) }
    return nil
  }

  /// The view's corner radius in points, or nil.
  private static func radius(of view: UIView) -> Double? {
    let r = view.layer.cornerRadius
    return r > 0 ? Double(r) : nil
  }

  /// `colour` as "#rrggbb", or "#rrggbbaa" when it is not fully opaque; nil when transparent or unreadable.
  private static func hex(_ colour: UIColor?) -> String? {
    guard let colour = colour else { return nil }
    var r: CGFloat = 0
    var g: CGFloat = 0
    var b: CGFloat = 0
    var a: CGFloat = 0
    guard colour.getRed(&r, green: &g, blue: &b, alpha: &a), a > 0.004 else { return nil }
    let byte = { (v: CGFloat) -> Int in max(0, min(255, Int((v * 255).rounded()))) }
    let rgb = String(format: "#%02x%02x%02x", byte(r), byte(g), byte(b))
    return byte(a) >= 255 ? rgb : rgb + String(format: "%02x", byte(a))
  }
}
