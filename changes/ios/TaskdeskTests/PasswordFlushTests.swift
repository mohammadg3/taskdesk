import Foundation
import XCTest
@testable import Taskdesk

final class PasswordFlushTests: XCTestCase {
    func testTwoFlushesDoNotDropAnUnsentSave() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let pending = directory.appendingPathComponent("pending.json")

        // Separate queue instances use the same backing store and kernel locks, like the app and extension.
        func queue() -> PasswordSaveQueue {
            PasswordSaveQueue(directory: directory, read: {
                try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: pending)) as? [[String: Any]])
            }, write: {
                try JSONSerialization.data(withJSONObject: $0).write(to: pending, options: .atomic)
            })
        }
        let app = queue()
        let autoFill = queue()
        // Use old queue entries as well as a save enqueued during the in-flight request.
        try app.write([["id": "save-A", "vault": "personal"], ["id": "save-B", "vault": "personal"]])

        let started = expectation(description: "App sent A and is waiting for the server")
        let gate = FlushGate()
        let first = Task {
            await app.flush(for: "server-A") { body in
                if body["id"] as? String == "save-A" {
                    started.fulfill()
                    await gate.wait()
                    return .sent
                }
                return .offline
            }
        }
        await fulfillment(of: [started], timeout: 5)
        let second = await autoFill.flush(for: "server-A") { _ in
            XCTFail("AutoFill must not start another send during the app's flush")
            return .offline
        }
        XCTAssertEqual(second, 0)
        do {
            try autoFill.append(["id": "save-C", "vault": "personal"], server: "server-B")
        } catch {
            await gate.open()
            _ = await first.value
            throw error
        }
        await gate.open()
        let sent = await first.value
        XCTAssertEqual(sent, 1)
        XCTAssertEqual(try app.read().compactMap { $0["id"] as? String }, ["save-B", "save-C"])

        let retry = await autoFill.flush(for: "server-A") { body in
            XCTAssertEqual(body["id"] as? String, "save-B")
            return .sent
        }
        XCTAssertEqual(retry, 1)
        let remaining = await app.flush(for: "server-B") { body in
            XCTAssertEqual(Set(body.keys), ["id", "vault"])
            XCTAssertEqual(body["id"] as? String, "save-C")
            return .sent
        }
        XCTAssertEqual(remaining, 1)
        XCTAssertTrue(try app.read().isEmpty)
    }
}

private actor FlushGate {
    private var opened = false
    private var waiter: CheckedContinuation<Void, Never>?

    func wait() async {
        guard !opened else { return }
        await withCheckedContinuation { waiter = $0 }
    }

    func open() {
        opened = true
        waiter?.resume()
        waiter = nil
    }
}
