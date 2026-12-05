import Foundation

@main enum ClosedLidTests {
    static func main() {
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

        precondition(ClosedLidSensors(battery: 20, onAC: false, thermal: .nominal).stopReason(starting: true) == "battery")
        precondition(ClosedLidSensors(battery: 20, onAC: false, thermal: .fair).stopReason(starting: false) == nil)
        precondition(ClosedLidSensors(battery: 15, onAC: false, thermal: .fair).stopReason(starting: false) == "battery")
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
