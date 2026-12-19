import Foundation

@main enum ClosedLidTests {
    static func main() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        var preference = ClosedLidPreference(data: directory)
        precondition(preference.enabled)
        try preference.save(false)
        precondition(!ClosedLidPreference(data: directory).enabled)
        try preference.save(true)
        precondition(ClosedLidPreference(data: directory).enabled)

        let noRoom = ClosedLidRooms(["closedLid": ["online": true]])
        let connectingRoom = ClosedLidRooms(["closedLid": ["online": true, "eligible": 1]])
        let monitoredRoom = ClosedLidRooms(["closedLid": ["online": true, "eligible": 1, "listening": 1]])
        let finishingWork = ClosedLidRooms(["closedLid": ["online": true], "sleepWork": true])
        precondition(!noRoom.readyToProtect && noRoom.stage == .empty)
        precondition(!connectingRoom.readyToProtect)
        precondition(monitoredRoom.readyToProtect && monitoredRoom.stage == .waiting)
        precondition(!finishingWork.readyToProtect && finishingWork.stage == .finishing)

        let start = ContinuousClock.now
        let date = Date(timeIntervalSince1970: 1_000)
        let id = UUID()
        var lease = ClosedLidLease(session: id, user: 501, wall: date, now: start, seconds: 600,
                                   owned: true, hasRecording: false)
        precondition(lease.expiry(wall: date, now: start.advanced(by: .seconds(59))) == nil)
        precondition(lease.expiry(wall: date, now: start.advanced(by: .seconds(60))) == "heartbeat")

        // Wall-clock changes cannot extend the original monotonic deadline.
        lease.renew(now: start.advanced(by: .seconds(590)), hasRecording: true)
        precondition(lease.expiry(wall: date, now: start.advanced(by: .seconds(600))) == nil && lease.finishing)
        lease.renew(now: start.advanced(by: .seconds(610)), hasRecording: false)
        precondition(lease.expiry(wall: date, now: start.advanced(by: .seconds(611))) == "expired")

        var finishing = ClosedLidLease(session: id, user: 501, wall: date, now: start, seconds: 600,
                                       owned: false, hasRecording: true)
        finishing.renew(now: start.advanced(by: .seconds(4190)), hasRecording: true)
        precondition(finishing.expiry(wall: date, now: start.advanced(by: .seconds(4200))) == "expired")

        // A continuous lease survives multiple broadcasts and an arbitrarily
        // long wait while renewed. It cannot be revived by a late heartbeat.
        var continuous = ClosedLidLease(session: id, user: 501, wall: date, now: start, seconds: nil,
                                        owned: true, hasRecording: false)
        precondition(continuous.deadline == nil)
        for elapsed in stride(from: 30, through: 14 * 3600, by: 30) {
            let now = start.advanced(by: .seconds(elapsed))
            precondition(continuous.expiry(wall: date.addingTimeInterval(Double(elapsed)), now: now) == nil)
            continuous.renew(now: now, hasRecording: elapsed % 600 >= 300)
        }
        precondition(continuous.expiry(wall: date, now: start.advanced(by: .seconds(14 * 3600 + 60))) == "heartbeat")

        let cycle: [(Int, Int, Bool, ClosedLidStage)] = [
            (0, 0, false, .waiting),
            (1, 0, true, .connecting),
            (1, 1, true, .recording),
            (0, 0, true, .finishing),
            (0, 0, false, .waiting),
        ]
        for sample in cycle + cycle {
            precondition(ClosedLidStage(eligible: 1, active: sample.0, writing: sample.1, work: sample.2) == sample.3)
        }
        precondition(ClosedLidStage(eligible: 0, active: 0, writing: 0, work: true) == .finishing)
        precondition(ClosedLidStage(eligible: 0, active: 0, writing: 0, work: false) == .empty)

        precondition(ClosedLidSensors(battery: 20, onAC: false, thermal: .nominal).stopReason(starting: true) == "battery")
        precondition(ClosedLidSensors(battery: 20, onAC: false, thermal: .fair).stopReason(starting: false) == nil)
        precondition(ClosedLidSensors(battery: 15, onAC: false, thermal: .fair).stopReason(starting: false) == "battery")
        precondition(!ClosedLidSensors(battery: 15, onAC: false, thermal: .fair).permitsWorkAssertion)
        precondition(ClosedLidSensors(battery: 15, onAC: true, thermal: .fair).permitsWorkAssertion)
        precondition(ClosedLidSensors(battery: 16, onAC: false, thermal: .fair).permitsWorkAssertion)
        precondition(!ClosedLidSensors(battery: 99, onAC: false, thermal: .serious).permitsWorkAssertion)
        precondition(ClosedLidSensors(battery: 80, onAC: true, thermal: .serious).stopReason(starting: false) == "thermal")
        precondition(ClosedLidSensors(battery: 80, onAC: nil, thermal: .nominal).stopReason(starting: false) == "sensors")

        precondition(ClosedLidPower.sleepDisabled(from: "System-wide power settings:\n SleepDisabled 1\nCurrently in use:\n sleep 0\n") == true)
        precondition(ClosedLidPower.sleepDisabled(from: "System-wide power settings:\n SleepDisabled 0\n") == false)
        precondition(ClosedLidPower.sleepDisabled(from: "System-wide power settings:\n") == false)
        precondition(ClosedLidPower.sleepDisabled(from: " SleepDisabled 1\n") == nil)
        precondition(ClosedLidPower.sleepDisabled(from: "System-wide power settings:\n SleepDisabled nope\n") == nil)
        print("PASS closed lid lease and power limits")
    }
}
