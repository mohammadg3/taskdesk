import AppKit
import CoreGraphics

guard CommandLine.arguments.count == 4,
      let x = Double(CommandLine.arguments[1]),
      let y = Double(CommandLine.arguments[2]),
      let pid = Int32(CommandLine.arguments[3]),
      let app = NSRunningApplication(processIdentifier: pid) else {
    fatalError("expected coordinates and a running app PID")
}
let point = CGPoint(x: x, y: y)
let onscreen = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
let covering = onscreen.filter { info in
    guard let level = info[kCGWindowLayer as String] as? Int, level == 0,
          let bounds = info[kCGWindowBounds as String] as? NSDictionary,
          let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return false }
    return rect.contains(point)
}
let coveringPID = covering.first?[kCGWindowOwnerPID as String] as? Int32
print("WindowServer displays=\(NSScreen.screens.count) eventPostingPreflight=\(CGPreflightPostEventAccess()) frontmost=\(NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? "unknown") targetFrontmost=\(app.isActive) targetOwnsPoint=\(coveringPID == pid)")
guard coveringPID == pid else { exit(3) }
guard !app.isActive, NSWorkspace.shared.frontmostApplication?.bundleIdentifier == "com.apple.finder" else {
    fputs("Probe requires Finder frontmost and Taskdesk inactive before posting\n", stderr)
    exit(4)
}
for type in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
    guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left) else {
        fatalError("could not create native mouse event")
    }
    if type != .mouseMoved { event.setIntegerValueField(.mouseEventClickState, value: 1) }
    event.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.045)
}

