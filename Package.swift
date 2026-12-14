// swift-tools-version: 5.9
import PackageDescription
let package = Package(name: "PasswordSaveRegression",
    platforms: [.macOS(.v13)],
    targets: [.target(name: "Taskdesk"), .testTarget(name: "TaskdeskTests", dependencies: ["Taskdesk"])])
