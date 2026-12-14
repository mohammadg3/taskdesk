import Darwin
import Foundation

/// Both the app and AutoFill use the same two lock files. Queue changes are short and can run while a send is in flight.
struct PasswordSaveQueue {
    private static let queueID = "_queueID"
    static let serverID = "_sid"

    let directory: URL
    let read: () throws -> [[String: Any]]
    let write: ([[String: Any]]) throws -> Void

    func append(_ body: [String: Any], server: String?) throws {
        try withLock("pending-password-saves.lock") {
            var entry = body
            entry[Self.serverID] = server
            entry[Self.queueID] = UUID().uuidString
            try write(read() + [entry])
        }
    }

    func clear() throws {
        try withLock("pending-password-saves.lock") { try write([]) }
    }

    enum Delivery { case sent, refused, offline }

    func flush(for server: String?, send: ([String: Any]) async -> Delivery) async -> Int {
        // The other process owns the flush, including any saves queued while it is sending.
        guard let descriptor = try? lock("flush-password-saves.lock", nonblocking: true) else { return 0 }
        defer { close(descriptor) }

        var sent = 0
        do {
            while let entry = try read().first(where: {
                guard let tag = $0[Self.serverID] as? String else { return true }
                return server == nil || tag == server
            }) {
                var body = entry
                body[Self.serverID] = nil
                body[Self.queueID] = nil
                let delivery = await send(body)
                if delivery == .offline { break }
                if delivery == .sent { sent += 1 }

                try withLock("pending-password-saves.lock") {
                    var entries = try read()
                    let index = entries.firstIndex { candidate in
                        if let id = entry[Self.queueID] as? String { return candidate[Self.queueID] as? String == id }
                        // Older queued saves have no queue ID. Match the original body, including its server tag.
                        return NSDictionary(dictionary: candidate).isEqual(NSDictionary(dictionary: entry))
                    }
                    if let index {
                        entries.remove(at: index)
                        try write(entries)
                    }
                }
            }
        } catch {
            // A failed Keychain or lock operation leaves any unacknowledged save for a later flush.
        }
        return sent
    }

    private func withLock(_ name: String, _ operation: () throws -> Void) throws {
        let descriptor = try lock(name)
        defer { close(descriptor) }
        try operation()
    }

    private func lock(_ name: String, nonblocking: Bool = false) throws -> Int32 {
        let descriptor = open(directory.appendingPathComponent(name).path, O_CREAT | O_RDWR, 0o600)
        guard descriptor >= 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        while flock(descriptor, LOCK_EX | (nonblocking ? LOCK_NB : 0)) != 0 {
            let code = errno
            if code == EINTR { continue }
            close(descriptor)
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(code))
        }
        return descriptor
    }
}
