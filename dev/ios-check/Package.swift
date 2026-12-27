// swift-tools-version:5.7
// Builds the package's iOS code by itself, so its screen walk can be tested in an iPhone simulator without an app:
//   cd dev/ios-check && xcodebuild test -scheme MsReplayCapture -destination "platform=iOS Simulator,name=iPhone 16"
// It isn't part of the published package.
import PackageDescription

let package = Package(
    name: "MsReplayCapture",
    platforms: [.iOS(.v15)],
    products: [.library(name: "MsReplayCapture", targets: ["MsReplayCapture"])],
    targets: [
        .target(name: "MsReplayCapture"), // a link to ios/MsReplayCapture.swift
        .testTarget(name: "MsReplayCaptureTests", dependencies: ["MsReplayCapture"]),
    ]
)
