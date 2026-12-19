import Foundation

struct ClosedLidPreference {
    private let file: URL
    private(set) var enabled: Bool
    private(set) var pendingDisable = false

    init(data: URL) {
        file = data.appendingPathComponent("closed-lid-strategy.json")
        enabled = (try? JSONDecoder().decode(Bool.self, from: Data(contentsOf: file))) ?? true
    }

    mutating func save(_ enabled: Bool) throws {
        try JSONEncoder().encode(enabled).write(to: file, options: .atomic)
        self.enabled = enabled
        pendingDisable = false
    }

    mutating func disableForSession() {
        guard enabled else { return }
        enabled = false
        pendingDisable = true
    }
}

struct ClosedLidSensors: Equatable {
    static let stopBatteryPercent = 15
    let battery: Int?
    let onAC: Bool?
    let thermal: ProcessInfo.ThermalState

    func stopReason(starting: Bool) -> String? {
        guard thermal == .nominal || thermal == .fair else { return "thermal" }
        guard let battery, let onAC else { return "sensors" }
        guard onAC || battery > (starting ? 20 : Self.stopBatteryPercent) else { return "battery" }
        return nil
    }

    var permitsWorkAssertion: Bool {
        if thermal == .serious || thermal == .critical { return false }
        return onAC != false || battery.map { $0 > Self.stopBatteryPercent } != false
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
    let deadline: Date?
    let owned: Bool
    private(set) var finishing = false
    private var renewBy: ContinuousClock.Instant
    private let until: ContinuousClock.Instant?
    private var hasRecording: Bool

    init(session: UUID, user: uid_t, wall: Date, now: ContinuousClock.Instant, seconds: Int?,
         owned: Bool, hasRecording: Bool) {
        self.session = session
        self.user = user
        self.deadline = seconds.map { wall.addingTimeInterval(Double($0)) }
        self.until = seconds.map { now.advanced(by: .seconds($0)) }
        self.owned = owned
        self.hasRecording = hasRecording
        self.renewBy = now.advanced(by: .seconds(ClosedLidLimits.heartbeatSeconds))
    }

    mutating func expiry(wall: Date, now: ContinuousClock.Instant) -> String? {
        if now >= renewBy { return "heartbeat" }
        // Continuous mode has a heartbeat expiry and obeys the helper's
        // battery and thermal checks, regardless of the current recording phase.
        guard let until, let deadline else { return nil }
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

enum ClosedLidStage: String {
    case waiting, connecting, recording, finishing, empty

    init(eligible: Int, active: Int, writing: Int, work: Bool) {
        if writing > 0 { self = .recording }
        else if active > 0 { self = .connecting }
        else if work { self = .finishing }
        else { self = eligible > 0 ? .waiting : .empty }
    }
}

struct ClosedLidRooms {
    let online: Bool
    let eligible: Int
    let listening: Int
    let active: Int
    let writing: Int
    let space: Bool
    let stage: ClosedLidStage

    var readyToProtect: Bool { online && eligible > 0 && (listening > 0 || active > 0) }

    init(_ status: [String: Any]) {
        let value = status["closedLid"] as? [String: Any] ?? [:]
        online = value["online"] as? Bool == true
        eligible = value["eligible"] as? Int ?? 0
        listening = value["listening"] as? Int ?? 0
        active = value["active"] as? Int ?? 0
        writing = (value["recordings"] as? [String])?.count ?? 0
        space = value["space"] as? Bool == true
        stage = ClosedLidStage(eligible: eligible, active: active, writing: writing, work: status["sleepWork"] as? Bool == true)
    }
}
