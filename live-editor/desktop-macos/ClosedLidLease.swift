import Foundation

struct ClosedLidSensors: Equatable {
    let battery: Int?
    let onAC: Bool?
    let thermal: ProcessInfo.ThermalState

    func stopReason(starting: Bool) -> String? {
        guard thermal == .nominal || thermal == .fair else { return "thermal" }
        guard let battery, let onAC else { return "sensors" }
        guard onAC || battery > (starting ? 20 : 15) else { return "battery" }
        return nil
    }
}

enum ClosedLidLimits {
    static let minimumSeconds = 600
    static let maximumSeconds = 12 * 3600
    static let finishSeconds = 3600
    static let heartbeatSeconds: Int64 = 60
}

struct ClosedLidLease {
    let session: UUID
    let user: uid_t
    let deadline: Date
    let owned: Bool
    private(set) var finishing = false
    private var renewBy: ContinuousClock.Instant
    private let until: ContinuousClock.Instant
    private var hasRecording: Bool

    init(session: UUID, user: uid_t, wall: Date, now: ContinuousClock.Instant, seconds: Int,
         owned: Bool, hasRecording: Bool) {
        self.session = session
        self.user = user
        self.deadline = wall.addingTimeInterval(Double(seconds))
        self.until = now.advanced(by: .seconds(seconds))
        self.owned = owned
        self.hasRecording = hasRecording
        self.renewBy = now.advanced(by: .seconds(ClosedLidLimits.heartbeatSeconds))
    }

    mutating func expiry(wall: Date, now: ContinuousClock.Instant) -> String? {
        if now >= renewBy { return "heartbeat" }
        if now < until && wall < deadline && !finishing { return nil }
        if !hasRecording || now >= until.advanced(by: .seconds(ClosedLidLimits.finishSeconds))
            || wall >= deadline.addingTimeInterval(Double(ClosedLidLimits.finishSeconds)) { return "expired" }
        finishing = true
        return nil
    }

    mutating func renew(now: ContinuousClock.Instant, hasRecording: Bool) {
        renewBy = now.advanced(by: .seconds(ClosedLidLimits.heartbeatSeconds))
        self.hasRecording = hasRecording
    }
}
