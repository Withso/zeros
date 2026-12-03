// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "ZerosCore",
    platforms: [.iOS("26.0"), .macOS(.v13)],
    products: [.library(name: "ZerosCore", targets: ["ZerosCore"])],
    dependencies: [.package(url: "https://github.com/groue/GRDB.swift", exact: "7.12.1")],
    targets: [
        .target(name: "ZerosCore", dependencies: [.product(name: "GRDB", package: "GRDB.swift")]),
        .testTarget(name: "ZerosCoreTests", dependencies: ["ZerosCore"], resources: [.copy("Fixtures")]),
    ]
)
