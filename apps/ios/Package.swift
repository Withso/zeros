// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "ZerosCore",
    platforms: [.iOS(.v17), .macOS(.v13)],
    products: [.library(name: "ZerosCore", targets: ["ZerosCore"])],
    targets: [
        .target(name: "ZerosCore"),
        .testTarget(name: "ZerosCoreTests", dependencies: ["ZerosCore"]),
    ]
)
