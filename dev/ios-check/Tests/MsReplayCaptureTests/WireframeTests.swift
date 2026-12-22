// Tests for the iOS screen walk (ios/MsReplayCapture.swift) on real UIKit views in a window of the test's own.
import UIKit
import XCTest
@testable import MsReplayCapture

/// Stands in for the touch handler React Native puts on each of its root views; the walk knows it by its name.
@objc(RCTSurfaceTouchHandler)
private final class FakeTouchHandler: UIGestureRecognizer {}

/// A view that draws itself, as an app's own PIN pad or one key of it.
private final class DrawnView: UIView {
  override func draw(_ rect: CGRect) {}
}

final class WireframeTests: XCTestCase {
  private var window: UIWindow!

  override func setUp() {
    super.setUp()
    window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
    window.rootViewController = UIViewController()
    window.isHidden = false
  }

  override func tearDown() {
    window.isHidden = true
    window = nil
    super.tearDown()
  }

  /// The view everything is added to.
  private var content: UIView { window.rootViewController!.view }

  /// What the window shows, laid out first.
  private func read() -> [String: Any] {
    window.layoutIfNeeded()
    return Wireframe.read(window: window, keyboard: .zero)
  }

  /// The kinds and tops of the nodes in `list` ("n" or "u").
  private func nodes(_ list: String) -> [(kind: String, y: Double)] {
    (read()[list] as? [[String: Any]] ?? []).map { ($0["k"] as? String ?? "", $0["y"] as? Double ?? -1) }
  }

  /// Adds a view at `frame` to `parent`.
  private func add(_ view: UIView, _ frame: CGRect, to parent: UIView? = nil) -> UIView {
    view.frame = frame
    (parent ?? content).addSubview(view)
    return view
  }

  /// Adds one of React Native's root views at `frame`.
  private func addRoot(_ frame: CGRect, to parent: UIView? = nil) {
    add(UIView(), frame, to: parent).addGestureRecognizer(FakeTouchHandler(target: nil, action: nil))
  }

  func testTouchesAreMeasuredFromTheOneRoot() {
    XCTAssertNil(read()["oy"])
    addRoot(CGRect(x: 0, y: 100, width: 390, height: 500))
    XCTAssertEqual(read()["oy"] as? Double, 100)
    addRoot(CGRect(x: 0, y: 600, width: 390, height: 100))
    XCTAssertNil(read()["oy"]) // two: which one was touched isn't known
  }

  func testARootInAPrivateAreaCountsToo() {
    addRoot(CGRect(x: 0, y: 100, width: 390, height: 500))
    let area = add(UIView(), CGRect(x: 0, y: 600, width: 390, height: 100))
    area.accessibilityIdentifier = "ms-private"
    XCTAssertEqual(read()["oy"] as? Double, 100)
    addRoot(area.bounds, to: area)
    XCTAssertNil(read()["oy"])
  }

  func testWhatTheAppDrawsItselfIsListedApart() {
    _ = add(DrawnView(), CGRect(x: 0, y: 100, width: 80, height: 80))
    _ = add(DrawnView(), CGRect(x: 0, y: 300, width: 390, height: 400))
    _ = add(UIView(), CGRect(x: 0, y: 200, width: 390, height: 90))
    let unseen = nodes("u")
    XCTAssertEqual(unseen.map { $0.kind }, ["box", "grey"])
    XCTAssertEqual(unseen.map { $0.y }, [100, 300])
    XCTAssertFalse(nodes("n").contains { $0.y >= 100 })
  }

  func testTooMuchThatIsNotSeenMakesTheScreenNotWhole() {
    let clear = add(UIView(), content.bounds)
    clear.alpha = 0
    XCTAssertEqual(read()["whole"] as? Bool, true)
    for _ in 0..<Wireframe.maxNodes { _ = add(UILabel(), CGRect(x: 0, y: 0, width: 9, height: 9), to: clear) }
    XCTAssertEqual(read()["whole"] as? Bool, false)
  }

  func testATransparentPrivateViewIsSeen() {
    let area = add(UIView(), CGRect(x: 0, y: 100, width: 390, height: 100))
    area.accessibilityIdentifier = "ms-private"
    area.alpha = 0
    XCTAssertTrue(nodes("n").contains { $0.kind == "grey" && $0.y == 100 })
  }

  func testATransparentPasswordFieldKeepsNoTap() {
    for (top, secure) in [(100, true), (200, false)] {
      let field = UITextField()
      field.isSecureTextEntry = secure
      _ = add(field, CGRect(x: 0, y: top, width: 390, height: 50))
      field.alpha = 0
    }
    XCTAssertEqual(nodes("u").map { $0.kind }, ["secure", "box"])
  }
}
