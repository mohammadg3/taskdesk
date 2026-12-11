import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

let args = Array(CommandLine.arguments.dropFirst())
func attribute<T>(_ node: AXUIElement, _ key: CFString) -> T? {
    var result: CFTypeRef?
    guard AXUIElementCopyAttributeValue(node, key, &result) == .success else { return nil }
    return result as? T
}
func xy(_ node: AXUIElement) -> [Double]? {
    guard let position: AXValue = attribute(node, kAXPositionAttribute as CFString),
          let size: AXValue = attribute(node, kAXSizeAttribute as CFString) else { return nil }
    var p = CGPoint.zero
    var s = CGSize.zero
    guard AXValueGetValue(position, .cgPoint, &p), AXValueGetValue(size, .cgSize, &s) else { return nil }
    return [p.x, p.y, s.width, s.height]
}
func snapshot() {
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    let settings = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.systempreferences").first
    var relevant: [[String: Any]] = []
    for info in windows {
        guard let owner = info[kCGWindowOwnerName as String] as? String,
              let pid = info[kCGWindowOwnerPID as String] as? Int32,
              let level = info[kCGWindowLayer as String] as? Int,
              let bounds = info[kCGWindowBounds as String] as? NSDictionary,
              let r = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { continue }
        if pid == settings?.processIdentifier || owner.lowercased().contains("taskdesk") || owner == "Notification Center" {
            relevant.append(["owner": owner, "pid": pid, "level": level, "rect": [r.minX, r.minY, r.width, r.height]])
        }
    }
    var nodes: [[String: Any]] = []
    if let settings = settings, AXIsProcessTrusted(), relevant.contains(where: { ($0["pid"] as? Int32) == settings.processIdentifier }) {
        var left = 750
        func visit(_ node: AXUIElement, _ depth: Int) {
            guard depth < 15, left > 0 else { return }
            left -= 1
            let role: String = attribute(node, kAXRoleAttribute as CFString) ?? ""
            let title: String = attribute(node, kAXTitleAttribute as CFString) ?? ""
            let value: String = attribute(node, kAXValueAttribute as CFString) ?? ""
            let description: String = attribute(node, kAXDescriptionAttribute as CFString) ?? ""
            let label = [title, value, description].joined(separator: " ")
            if ["AXTable", "AXScrollArea", "AXList", "AXOutline"].contains(role) ||
                label.range(of: "Cua ?Driver|accessibility|screen recording|allow the applications", options: [.regularExpression, .caseInsensitive]) != nil {
                nodes.append(["role": role, "label": label, "rect": xy(node) ?? []])
            }
            let children: [AXUIElement] = attribute(node, kAXChildrenAttribute as CFString) ?? []
            for child in children { visit(child, depth + 1) }
        }
        let root = AXUIElementCreateApplication(settings.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.25)
        visit(root, 0)
    }
    let reply: [String: Any] = ["windows": relevant, "nodes": nodes, "axTrusted": AXIsProcessTrusted(),
        "postAllowed": CGPreflightPostEventAccess(), "settingsFrontmost": settings?.isActive ?? false]
    let data = try! JSONSerialization.data(withJSONObject: reply, options: [.sortedKeys])
    print(String(decoding: data, as: UTF8.self))
}
func event(_ type: CGEventType, _ p: CGPoint) {
    guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: p, mouseButton: .left) else { exit(3) }
    if type == .leftMouseDown || type == .leftMouseUp {
        event.setIntegerValueField(.mouseEventClickState, value: 1)
    }
    event.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.04)
}
if args == ["snapshot"] {
    snapshot()
    exit(0)
}
guard args.count == 5, let x = Double(args[1]), let y = Double(args[2]), let dx = Double(args[3]), let dy = Double(args[4]),
      CGPreflightPostEventAccess() else { exit(2) }
let origin = CGPoint(x: x, y: y)
let destination = CGPoint(x: dx, y: dy)
switch args[0] {
case "start":
    event(.mouseMoved, origin)
    event(.leftMouseDown, origin)
    for i in 1...12 {
        let fraction = Double(i) / 12
        event(.leftMouseDragged, CGPoint(x: x + (dx - x) * fraction, y: y + (dy - y) * fraction))
    }
case "cancel":
    for down in [true, false] {
        CGEvent(keyboardEventSource: nil, virtualKey: 53, keyDown: down)?.post(tap: .cghidEventTap)
    }
    Thread.sleep(forTimeInterval: 0.2)
    event(.leftMouseUp, destination)
case "drop":
    event(.leftMouseUp, destination)
default:
    exit(2)
}
