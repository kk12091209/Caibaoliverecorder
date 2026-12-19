import Foundation

// Compile the real controller without linking the privileged pilot, system
// sensors or command runner. No test can ask for authorization or change power.
func problem(_ message: String) -> NSError {
    NSError(domain: "ClosedLidTest", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
}

enum ClosedLidPower {
    static let daemon = "local.caibo.closed-lid-test"
    static func requirement(for identifier: String) -> String? { nil }
    static func sensors() -> ClosedLidSensors {
        ClosedLidSensors(battery: 80, onAC: false, thermal: .nominal)
    }
    static func sleepDisabled(from output: String) -> Bool? { fatalError("unexpected power read") }
}

enum OwnedProcess {
    static func command(_ executable: String, _ arguments: [String], timeout: Int) throws -> String {
        fatalError("unexpected system command")
    }
}

@MainActor final class ClosedLidBetaPilot {
    static var failStop = false
    static var stops = 0
    static var pulses = 0
    var active = false
    init?() {}
    func start() async throws { active = true }
    func heartbeat() throws { Self.pulses += 1 }
    func stop() async throws {
        Self.stops += 1
        if Self.failStop { throw problem("模拟恢复失败。") }
        active = false
    }
}

@main enum ClosedLidControllerTests {
    @MainActor static func main() async throws {
        let directory = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let destination = directory.appendingPathComponent("closed-lid-strategy.json")
        let room = ClosedLidRooms(["closedLid": ["online": true, "eligible": 1, "listening": 1, "space": true]])
        let connecting = ClosedLidRooms(["closedLid": ["online": true, "eligible": 1, "listening": 0]])
        let offline = ClosedLidRooms(["closedLid": ["online": false, "eligible": 0]])
        let empty = ClosedLidRooms(["closedLid": ["online": true, "eligible": 0]])
        let controller = ClosedLidController()
        controller.loadStrategy(data: directory)
        var changes = 0
        controller.onChange = { changes += 1 }
        await controller.heartbeat(connecting)
        await controller.heartbeat(connecting)
        precondition(controller.hasTargets && !controller.needsActivation && changes == 1)
        await controller.heartbeat(room)
        await controller.heartbeat(offline)
        await controller.heartbeat(offline)
        precondition(controller.hasTargets && !controller.needsActivation && changes == 3)
        await controller.heartbeat(empty)
        precondition(!controller.hasTargets && changes == 4)

        for failStop in [false, true] {
            try await controller.start(status: room)
            precondition(controller.watching && controller.hasTargets)
            let stops = ClosedLidBetaPilot.stops, pulses = ClosedLidBetaPilot.pulses
            ClosedLidBetaPilot.failStop = failStop
            // A directory at the preference path fails an atomic file write
            // even when the test is run by a user with elevated permissions.
            try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: false)
            do {
                try await controller.setStrategyEnabled(false)
                fatalError("missing preference warning")
            } catch {
                precondition(error.localizedDescription.contains("下次启动"))
                precondition(error.localizedDescription.hasPrefix("模拟恢复失败") == failStop)
            }
            precondition(ClosedLidBetaPilot.stops == stops + 1)
            precondition(!controller.strategyEnabled && !controller.needsActivation && controller.canStop == failStop)
            ClosedLidBetaPilot.failStop = false
            await controller.heartbeat(room)
            precondition(!controller.canStop && !controller.watching && ClosedLidBetaPilot.pulses == pulses)
            precondition(ClosedLidBetaPilot.stops == stops + (failStop ? 2 : 1))
            try FileManager.default.removeItem(at: destination)
            try await controller.setStrategyEnabled(false)
            precondition(!ClosedLidPreference(data: directory).enabled)
            try await controller.setStrategyEnabled(true)
            precondition(controller.needsActivation && ClosedLidPreference(data: directory).enabled)
            try FileManager.default.removeItem(at: destination)
        }
        print("PASS closed lid controller")
    }
}
