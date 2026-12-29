import Darwin
import XCTest
@testable import StreamDockHID

/// Runs the real helper in simulator mode, so no device is needed (#61).
final class HelperMemoryTests: XCTestCase {
    func testAcknowledgementsDoNotAccumulateMemory() throws {
        let helper = Bundle(for: Self.self).bundleURL.deletingLastPathComponent().appendingPathComponent("streamdock-hid")
        let process = Process(), input = Pipe(), output = Pipe()
        process.executableURL = helper
        process.arguments = ["--simulate"]
        process.standardInput = input
        process.standardOutput = output
        // A helper that exits early must fail this test, not end the whole run with SIGPIPE.
        _ = fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
        try process.run()
        defer { if process.isRunning { process.terminate() } }
        // Reads below have no deadline of their own: ending a stuck helper ends them.
        let watchdog = DispatchWorkItem { if process.isRunning { kill(process.processIdentifier, SIGKILL) } }
        DispatchQueue.global().asyncAfter(deadline: .now() + 60, execute: watchdog)
        defer { watchdog.cancel() }

        var buffer = Data()
        func readLine() throws -> Data {
            while true {
                if let end = buffer.firstIndex(of: 0x0A) {
                    let line = Data(buffer[buffer.startIndex..<end])
                    buffer = Data(buffer[buffer.index(after: end)...])
                    return line
                }
                let chunk = output.fileHandleForReading.availableData
                guard !chunk.isEmpty else { throw Failure.helperExited }
                buffer.append(chunk)
            }
        }
        let packet = try StreamDockProtocol.command([0x53, 0x54, 0x50]).base64EncodedString()
        var nextID = 0
        func send(_ count: Int) throws {
            for _ in 0..<count {
                try input.fileHandleForWriting.write(contentsOf: Data("{\"id\":\(nextID),\"packet\":\"\(packet)\"}\n".utf8))
                let answer = try JSONSerialization.jsonObject(with: readLine()) as? [String: Any]
                XCTAssertEqual(answer?["id"] as? Int, nextID)
                XCTAssertEqual(answer?["ok"] as? Bool, true)
                nextID += 1
            }
        }

        _ = try readLine() // ready
        try send(200) // Let one-time allocations settle first.
        let before = try footprint(of: process.processIdentifier)
        try send(4000) // The leak kept about 4.5 KB per answer: about 18 MB here.
        let after = try footprint(of: process.processIdentifier)
        XCTAssertLessThan(Int64(after) - Int64(before), 4 * 1024 * 1024)

        try input.fileHandleForWriting.close()
        process.waitUntilExit()
        XCTAssertEqual(process.terminationStatus, 0)
    }

    private enum Failure: Error { case helperExited, footprintUnavailable }

    private func footprint(of pid: pid_t) throws -> UInt64 {
        var info = rusage_info_v4()
        let result = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { proc_pid_rusage(pid, RUSAGE_INFO_V4, $0) }
        }
        guard result == 0 else { throw Failure.footprintUnavailable }
        return info.ri_phys_footprint
    }
}
