import Darwin
import Foundation
import OSLog
import SystemConfiguration
import XPC

private let powerLog = Logger(subsystem: ClosedLidPower.daemon, category: "sleep")

// Only the root daemon may write this directory. The lock also excludes a
// second daemon instance during app replacement or a local power test.
private final class SleepRestoreJournal {
    private let folder = URL(fileURLWithPath: "/var/db/\(ClosedLidPower.daemon)", isDirectory: true)
    private let lockFile: Int32
    private var marker: URL { folder.appendingPathComponent("restore-sleep-v1") }

    init() throws {
        if mkdir(folder.path, 0o700) != 0 && errno != EEXIST { throw JournalError.unavailable }
        var attributes = stat()
        guard lstat(folder.path, &attributes) == 0, attributes.st_uid == 0,
              attributes.st_mode & S_IFMT == S_IFDIR, attributes.st_mode & 0o077 == 0 else {
            throw JournalError.unavailable
        }
        let fd = open(folder.appendingPathComponent("lock").path, O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw JournalError.unavailable }
        guard flock(fd, LOCK_EX | LOCK_NB) == 0 else {
            close(fd); throw JournalError.unavailable
        }
        lockFile = fd
    }

    deinit { close(lockFile) }

    func pending() throws -> Bool {
        var attributes = stat()
        if lstat(marker.path, &attributes) != 0 {
            if errno == ENOENT { return false }
            throw JournalError.unavailable
        }
        guard attributes.st_uid == 0, attributes.st_mode & S_IFMT == S_IFREG,
              attributes.st_size == 2, try Data(contentsOf: marker) == Data("1\n".utf8) else {
            throw JournalError.unavailable
        }
        return true
    }

    func record() throws {
        try Data("1\n".utf8).write(to: marker, options: .atomic)
        let fd = open(marker.path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { throw JournalError.unavailable }
        defer { close(fd) }
        guard fsync(fd) == 0 else { throw JournalError.unavailable }
        try syncFolder()
    }

    func clear() throws {
        if unlink(marker.path) != 0 && errno != ENOENT { throw JournalError.unavailable }
        try syncFolder()
    }

    private func syncFolder() throws {
        let fd = open(folder.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { throw JournalError.unavailable }
        defer { close(fd) }
        guard fsync(fd) == 0 else { throw JournalError.unavailable }
    }

    private enum JournalError: Error { case unavailable }
}

private func readSleep() -> Bool? {
    guard let output = try? OwnedProcess.command("/usr/bin/pmset", ["-g"], timeout: 3) else { return nil }
    return ClosedLidPower.sleepDisabled(from: output)
}

private func setSleepDisabled(_ disabled: Bool) throws {
    _ = try OwnedProcess.command("/usr/bin/pmset", ["-a", "disablesleep", disabled ? "1" : "0"], timeout: 3)
}

private func consoleUID() -> uid_t? {
    var uid: uid_t = 0
    guard SCDynamicStoreCopyConsoleUser(nil, &uid, nil) != nil, uid != 0 else { return nil }
    return uid
}

private final class PowerGuard {
    private let journal: SleepRestoreJournal
    private(set) var lease: ClosedLidLease?
    private(set) var state = "idle"
    private(set) var reason = ""
    private var supply: Bool?
    private var verifySettingAt = ContinuousClock.now

    init() throws {
        journal = try SleepRestoreJournal()
        if (try? journal.pending()) != false { stop("restarted") }
    }

    func start(session: UUID, user: uid_t, seconds: Int?, recording: Bool) -> String? {
        inspect()
        guard lease == nil else { return "busy" }
        guard state != "restoring" else { return "restoreFailed" }
        guard consoleUID() == user else { return "console" }
        let sample = ClosedLidPower.sensors()
        if let reason = sample.stopReason(starting: true) { return reason }
        guard let originallyDisabled = readSleep() else { return "powerRead" }
        if !originallyDisabled {
            do {
                try journal.record()
                guard readSleep() == false else {
                    // The user or another power app has changed the setting.
                    try journal.clear()
                    return "override"
                }
                try setSleepDisabled(true)
                guard readSleep() == true else {
                    stop("powerApply"); return "powerApply"
                }
            } catch {
                stop("powerApply")
                return "powerApply"
            }
        }
        supply = sample.onAC
        verifySettingAt = .now.advanced(by: .seconds(30))
        lease = ClosedLidLease(session: session, user: user, wall: Date(), now: .now, seconds: seconds,
                              owned: !originallyDisabled, hasRecording: recording)
        state = "active"; reason = ""
        powerLog.notice("Closed-lid protection applied, continuous: \(seconds == nil)")
        return nil
    }

    func renew(session: UUID, user: uid_t, recording: Bool) {
        // Validate the old lease before accepting a heartbeat. A suspended or
        // relaunched desktop cannot silently resurrect a timed-out lease.
        inspect()
        guard var value = lease, value.user == user, value.session == session else { return }
        value.renew(now: .now, hasRecording: recording)
        lease = value
        if value.finishing && !recording { stop("expired") }
    }

    func inspect() {
        guard var value = lease else {
            if state == "restoring" { stop(reason) }
            return
        }
        guard consoleUID() == value.user else { stop("console"); return }
        let sample = ClosedLidPower.sensors()
        if let reason = sample.stopReason(starting: false) { stop(reason); return }
        let now = ContinuousClock.now
        if let reason = value.expiry(wall: Date(), now: now) { stop(reason); return }
        if sample.onAC != supply || now >= verifySettingAt {
            guard let disabled = readSleep() else { stop("powerRead"); return }
            if !disabled { stop("override"); return }
            supply = sample.onAC
            verifySettingAt = now.advanced(by: .seconds(30))
        }
        state = value.finishing ? "finishing" : "active"
        lease = value
    }

    func stop(_ reason: String) {
        lease = nil
        self.reason = reason
        let last = state
        do {
            if try journal.pending() {
                guard let disabled = readSleep() else { throw RestoreError.unconfirmed }
                if disabled { try setSleepDisabled(false) }
                guard readSleep() == false else { throw RestoreError.unconfirmed }
                try journal.clear()
            }
            state = "idle"
            if last != state || !reason.isEmpty { powerLog.notice("Sleep restoration verified, reason: \(reason, privacy: .public)") }
        } catch {
            state = "restoring"
            if last != state { powerLog.error("Could not confirm sleep restoration, will retry") }
        }
    }

    func respond(_ request: xpc_object_t, user: uid_t) {
        guard let reply = xpc_dictionary_create_reply(request) else { return }
        var error: String?
        if xpc_dictionary_get_uint64(request, "version") != 1 {
            error = "protocol"
        } else if consoleUID() != user {
            error = "console"
        } else if let action = xpc_dictionary_get_string(request, "action"),
                  let id = xpc_dictionary_get_string(request, "session"),
                  let session = UUID(uuidString: String(cString: id)) {
            switch String(cString: action) {
            case "startContinuous":
                error = start(session: session, user: user, seconds: nil, recording: false)
            case "start":
                let seconds = xpc_dictionary_get_int64(request, "seconds")
                if (Int64(ClosedLidLimits.minimumSeconds)...Int64(ClosedLidLimits.maximumSeconds)).contains(seconds) {
                    error = start(session: session, user: user, seconds: Int(seconds),
                                  recording: xpc_dictionary_get_bool(request, "recording"))
                } else { error = "duration" }
            case "renew":
                renew(session: session, user: user, recording: xpc_dictionary_get_bool(request, "recording"))
            case "extend":
                inspect()
                if let previous = lease, previous.session == session, previous.user == user, let deadline = previous.deadline {
                    let seconds = min(ClosedLidLimits.maximumSeconds,
                                      max(0, Int(deadline.timeIntervalSinceNow.rounded(.up))) + 3600)
                    lease = ClosedLidLease(session: session, user: user, wall: Date(), now: .now, seconds: seconds,
                                           owned: previous.owned, hasRecording: xpc_dictionary_get_bool(request, "recording"))
                    state = "active"
                } else { error = "expired" }
            case "stop":
                if lease?.session == session && lease?.user == user { stop("stopped") }
                else { inspect() }
            case "status":
                inspect()
            default:
                error = "protocol"
            }
            if let value = lease, value.session == session && value.user == user {
                if let deadline = value.deadline {
                    let until = state == "finishing"
                        ? deadline.addingTimeInterval(Double(ClosedLidLimits.finishSeconds)) : deadline
                    xpc_dictionary_set_double(reply, "until", until.timeIntervalSince1970)
                }
                xpc_dictionary_set_bool(reply, "owned", value.owned)
            } else if lease != nil { error = "busy" }
        } else { error = "protocol" }
        xpc_dictionary_set_uint64(reply, "version", 1)
        xpc_dictionary_set_string(reply, "state", state)
        xpc_dictionary_set_string(reply, "reason", reason)
        if let error { xpc_dictionary_set_string(reply, "error", error) }
        if let sender = xpc_dictionary_get_remote_connection(request) { xpc_connection_send_message(sender, reply) }
    }

    private enum RestoreError: Error { case unconfirmed }
}

@main private enum CaiboPowerHelper {
    static func main() throws {
        if Array(CommandLine.arguments.dropFirst()) == ["--preflight"] {
            // Read-only smoke check of the device and native power APIs.
            let sample = ClosedLidPower.sensors()
            print("power=\(sample.onAC.map { $0 ? "AC" : "battery" } ?? "unknown") battery=\(sample.battery ?? -1) thermal=\(sample.thermal.rawValue) disabled=\(readSleep().map(String.init) ?? "unknown")")
            return
        }
        guard getuid() == 0, geteuid() == 0 else { exit(EX_NOPERM) }
        #if CAIBO_POWER_PILOT
        try runPilot()
        #else
        guard CommandLine.arguments.count == 1,
              let requirement = ClosedLidPower.requirement(for: ClosedLidPower.desktopID) else { exit(EX_NOPERM) }
        let queue = DispatchQueue(label: ClosedLidPower.daemon)
        let guardState = try PowerGuard()
        let listener = xpc_connection_create_mach_service(ClosedLidPower.daemon, queue, UInt64(XPC_CONNECTION_MACH_SERVICE_LISTENER))
        guard xpc_connection_set_peer_code_signing_requirement(listener, requirement) == 0 else { exit(EX_CONFIG) }
        xpc_connection_set_event_handler(listener) { peer in
            guard xpc_get_type(peer) == XPC_TYPE_CONNECTION else { return }
            xpc_connection_set_target_queue(peer, queue)
            xpc_connection_set_event_handler(peer) { request in
                guard xpc_get_type(request) == XPC_TYPE_DICTIONARY,
                      let sender = xpc_dictionary_get_remote_connection(request) else { return }
                guardState.respond(request, user: xpc_connection_get_euid(sender))
            }
            xpc_connection_activate(peer)
        }
        xpc_connection_activate(listener)
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + 5, repeating: .seconds(5), leeway: .seconds(1))
        timer.setEventHandler { guardState.inspect() }
        timer.resume()
        signal(SIGTERM, SIG_IGN)
        let termination = DispatchSource.makeSignalSource(signal: SIGTERM, queue: queue)
        termination.setEventHandler {
            guardState.stop("terminated")
            exit(guardState.state == "idle" ? 0 : EX_IOERR)
        }
        termination.resume()
        withExtendedLifetime((listener, timer, termination)) { dispatchMain() }
        #endif
    }

    #if CAIBO_POWER_PILOT
    private static let pilotLabel = "io.github.kk12091209.caibo.power-pilot"
    private static let pilotFolder = "/private/var/db/\(pilotLabel)"

    private struct PilotOwner: Equatable {
        let startSeconds: UInt64
        let startMicros: UInt64
        let executable: String

        static func inspect(pid: Int32, user: uid_t) -> Self? {
            guard pid > 1 else { return nil }
            var info = proc_bsdinfo()
            let bytes = Int32(MemoryLayout<proc_bsdinfo>.size)
            var path = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
            guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, bytes) == bytes, info.pbi_uid == user,
                  proc_pidpath(pid, &path, UInt32(path.count)) > 0 else { return nil }
            return Self(startSeconds: info.pbi_start_tvsec, startMicros: info.pbi_start_tvusec,
                        executable: String(cString: path))
        }
    }

    // Only the job started by the beta uses this control file. Its parent is
    // root-owned. Unprivileged writes can request a stop but cannot rearm it.
    private static func pilotStopRequested(user: uid_t) -> Bool {
        var info = stat()
        return lstat("\(pilotFolder)/stop-request", &info) != 0
            || info.st_uid != user || info.st_mode & S_IFMT != S_IFREG || info.st_size > 0
    }

    private static func pilotHeartbeat(user: uid_t) -> UInt64? {
        let fd = open("\(pilotFolder)/heartbeat", O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        var info = stat()
        var pulse: UInt64 = 0
        let size = MemoryLayout.size(ofValue: pulse)
        guard fstat(fd, &info) == 0, info.st_uid == user, info.st_mode & S_IFMT == S_IFREG,
              info.st_size == size, pread(fd, &pulse, size, 0) == size else { return nil }
        return pulse
    }

    private static func cleanAppPilot() {
        unlink("/Library/LaunchDaemons/\(pilotLabel).plist")
        for name in ["stop-request", "owner-pid", "heartbeat", "stdout.log", "stderr.log", "CaiboPowerPilot"] {
            unlink("\(pilotFolder)/\(name)")
        }
        rmdir(pilotFolder)
    }

    private static func runPilot() throws {
        // The separate pilot binary is launched by a root-owned one-off job.
        // launchd restarts that job on failure so its journal can be recovered.
        let arguments = CommandLine.arguments
        let guardState = try PowerGuard()
        guard guardState.state == "idle" else { exit(EX_IOERR) }
        if arguments.count == 2 && arguments[1] == "--restore" {
            guardState.stop("pilotRestore")
            guard guardState.state == "idle" else { exit(EX_IOERR) }
            return
        }
        let marker = URL(fileURLWithPath: "/var/db/\(ClosedLidPower.daemon)/pilot-started")
        guard arguments.count == 3 || arguments.count == 4, arguments[1] == "--pilot",
              let startBy = TimeInterval(arguments[2]) else { return }
        let ownerPID = arguments.count == 4 ? Int32(arguments[3]) ?? 0 : nil
        let appOwned = ownerPID != nil
        let run = Data(arguments[2].utf8)
        guard let user = consoleUID(), Date().timeIntervalSince1970 >= startBy - 60,
              Date().timeIntervalSince1970 <= startBy, (try? Data(contentsOf: marker)) != run else {
            if appOwned { cleanAppPilot() }
            return
        }
        let owner = ownerPID.flatMap { PilotOwner.inspect(pid: $0, user: user) }
        if appOwned && (owner == nil || pilotStopRequested(user: user)) { cleanAppPilot(); return }
        // Atomic run-once marker prevents a crash/restart from rearming the test.
        try run.write(to: marker, options: .atomic)
        let session = UUID()
        if let error = guardState.start(session: session, user: user, seconds: appOwned ? nil : 900, recording: false) {
            powerLog.error("Pilot not armed: \(error, privacy: .public)")
            exit(guardState.state == "idle" ? EX_UNAVAILABLE : EX_IOERR)
        }
        print("Pilot armed"); fflush(stdout)
        signal(SIGTERM, SIG_IGN)
        let shutdown = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        func finishIfRestored() {
            guard guardState.state == "idle" else { return }
            if appOwned { cleanAppPilot() }
            exit(0)
        }
        shutdown.setEventHandler {
            guardState.stop("pilotStopped")
            finishIfRestored()
            exit(EX_IOERR)
        }
        shutdown.resume()
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + 5, repeating: .seconds(5), leeway: .seconds(1))
        var previousHeartbeat: UInt64 = 0
        timer.setEventHandler {
            if let ownerPID {
                if PilotOwner.inspect(pid: ownerPID, user: user) != owner || pilotStopRequested(user: user) {
                    guardState.stop("pilotOwnerEnded")
                } else if let pulse = pilotHeartbeat(user: user), pulse > previousHeartbeat {
                    previousHeartbeat = pulse
                    guardState.renew(session: session, user: user, recording: false)
                } else {
                    guardState.inspect()
                }
            } else {
                guardState.renew(session: session, user: user, recording: false)
            }
            if guardState.lease == nil { finishIfRestored() }
        }
        timer.resume()
        withExtendedLifetime((timer, shutdown)) { dispatchMain() }
    }
    #endif
}
