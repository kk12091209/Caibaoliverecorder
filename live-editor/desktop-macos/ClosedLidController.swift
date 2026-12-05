import AppKit
import ServiceManagement
import XPC

private struct PowerReply: Sendable {
    let state: String
    let reason: String
    let error: String?
    let until: Date?

    init?(_ message: xpc_object_t) {
        guard xpc_get_type(message) == XPC_TYPE_DICTIONARY,
              xpc_dictionary_get_uint64(message, "version") == 1,
              let state = xpc_dictionary_get_string(message, "state"),
              let reason = xpc_dictionary_get_string(message, "reason") else { return nil }
        self.state = String(cString: state)
        self.reason = String(cString: reason)
        self.error = xpc_dictionary_get_string(message, "error").map { String(cString: $0) }
        let timestamp = xpc_dictionary_get_double(message, "until")
        self.until = timestamp > 0 && timestamp.isFinite ? Date(timeIntervalSince1970: timestamp) : nil
    }
}

struct ClosedLidRooms {
    let online: Bool
    let eligible: Int
    let listening: Int
    let connecting: Int
    let recordings: Set<String>
    let space: Bool

    init(_ status: [String: Any]) {
        let value = status["closedLid"] as? [String: Any] ?? [:]
        online = value["online"] as? Bool == true
        eligible = value["eligible"] as? Int ?? 0
        listening = value["listening"] as? Int ?? 0
        connecting = value["connecting"] as? Int ?? 0
        recordings = Set(value["recordings"] as? [String] ?? [])
        space = value["space"] as? Bool == true
    }
}

@MainActor final class ClosedLidController {
    private let service = SMAppService.daemon(plistName: ClosedLidPower.daemon + ".plist")
    private let requirement = ClosedLidPower.requirement(for: ClosedLidPower.daemon)
    private let betaPilot = ClosedLidBetaPilot()
    private let queue = DispatchQueue(label: "caibo.power.client")
    private let localPilot = ProcessInfo.processInfo.environment["CAIBO_CLOSED_LID_PILOT"] == "1"
    private let session = UUID()
    private var nextRequest = ContinuousClock.now
    private var lastOnline = ContinuousClock.now
    private var deadline: Date?
    private var finishTasks: Set<String>?
    private var rooms = ClosedLidRooms([:])
    private var inFlight = false
    private var ownsSession = false
    private var processActivity: NSObjectProtocol?
    private(set) var phase = "idle"
    private(set) var notice = ""

    var onChange: (() -> Void)?
    var available: Bool {
        betaPilot != nil || requirement != nil && FileManager.default.isExecutableFile(atPath: Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/CaiboPowerHelper").path)
    }
    var watching: Bool { phase == "active" || phase == "pilot" }
    var canStop: Bool { ownsSession || phase == "restoring" }
    var isPilot: Bool { localPilot }

    private func request(_ action: String, seconds: Int = 0, recording: Bool = false) async -> PowerReply? {
        guard let requirement else { return nil }
        let id = session.uuidString
        let queue = self.queue
        return await withCheckedContinuation { continuation in
            queue.async {
                let peer = xpc_connection_create_mach_service(ClosedLidPower.daemon, queue, UInt64(XPC_CONNECTION_MACH_SERVICE_PRIVILEGED))
                guard xpc_connection_set_peer_code_signing_requirement(peer, requirement) == 0 else {
                    continuation.resume(returning: nil); return
                }
                xpc_connection_set_event_handler(peer) { _ in }
                xpc_connection_activate(peer)
                let request = xpc_dictionary_create(nil, nil, 0)
                xpc_dictionary_set_uint64(request, "version", 1)
                xpc_dictionary_set_string(request, "session", id)
                xpc_dictionary_set_string(request, "action", action)
                xpc_dictionary_set_int64(request, "seconds", Int64(seconds))
                xpc_dictionary_set_bool(request, "recording", recording)
                // Both completions run on this serial XPC reply queue.
                let completion = PowerCompletion(peer, continuation)
                xpc_connection_send_message_with_reply(peer, request, queue) { completion.resolve(PowerReply($0)) }
                queue.asyncAfter(deadline: .now() + 8) { completion.resolve(nil) }
            }
        }
    }

    private func change(_ value: String, message: String = "", expiration: Date? = nil) {
        let changed = phase != value || notice != message || deadline != expiration
        phase = value; notice = message; deadline = expiration
        let maintainingGuard = watching || phase == "finishing"
        if maintainingGuard && processActivity == nil {
            processActivity = ProcessInfo.processInfo.beginActivity(options: .userInitiatedAllowingIdleSystemSleep,
                                                                    reason: "维持合盖守播的后台监控")
        } else if !maintainingGuard, let activity = processActivity {
            ProcessInfo.processInfo.endActivity(activity)
            processActivity = nil
        }
        if changed { onChange?() }
    }

    private func update(_ response: PowerReply, initial: Bool = false) {
        if response.state == "restoring" {
            ownsSession = true
            change("restoring", message: "系统仍在恢复休眠设置，辅助程序会继续重试。")
        } else if let until = response.until, ["active", "finishing"].contains(response.state) {
            ownsSession = true
            if response.state == "finishing", finishTasks == nil { finishTasks = rooms.recordings }
            change(response.state, expiration: until)
        } else {
            ownsSession = false
            finishTasks = nil
            let message = initial && response.reason.isEmpty ? "" : Self.message(response.reason)
            change("idle", message: message)
        }
    }

    func start(seconds: Int, status: ClosedLidRooms) async throws {
        guard available else { throw problem("此测试包缺少正式签名的系统辅助程序。") }
        guard !inFlight, !canStop else { throw problem("已有守播任务或正在确认系统状态。") }
        guard status.online, status.eligible > 0 else { throw problem("请先启用至少一个 B 站直播间的自动录制，等待录制核心连接。") }
        guard status.space else { throw problem("请先确认原片存储可用且至少有 2 GB 剩余空间。") }
        guard status.listening > 0 || !status.recordings.isEmpty else { throw problem("录制核心正在连接 B 站，连接后再开始守播。") }
        guard (ClosedLidLimits.minimumSeconds...ClosedLidLimits.maximumSeconds).contains(seconds) else { throw problem(Self.message("duration")) }
        let sample = ClosedLidPower.sensors()
        if let reason = sample.stopReason(starting: true) { throw problem(Self.message(reason)) }
        inFlight = true
        defer { inFlight = false }

        if let betaPilot {
            guard seconds == ClosedLidBetaPilot.duration else { throw problem("此测试版每次可守播 15 分钟。") }
            do { try await betaPilot.start() }
            catch {
                try? await betaPilot.stop()
                throw error
            }
            rooms = status
            ownsSession = true
            change("active", message: "合盖试验已开始，最长 15 分钟。",
                   expiration: Date().addingTimeInterval(Double(seconds)))
            nextRequest = .now
            lastOnline = .now
            return
        }
        if service.status == .notRegistered { try service.register() }
        if service.status == .requiresApproval {
            SMAppService.openSystemSettingsLoginItems()
            throw problem("请在系统设置批准录包机的后台辅助程序，然后再次开始守播。")
        }
        guard service.status == .enabled else { throw problem("系统辅助程序不可用，请检查安装和后台权限。") }
        rooms = status
        let response = await request("start", seconds: seconds, recording: !status.recordings.isEmpty)
        guard let response else {
            ownsSession = true
            nextRequest = .now
            change("unconfirmed", message: "系统回复超时，正在确认休眠设置。")
            throw problem(notice)
        }
        if response.state == "restoring" { update(response) }
        if let error = response.error { throw problem(Self.message(error)) }
        update(response)
        guard phase == "active" else { throw problem("系统未确认守播已经开启。") }
        nextRequest = .now
        lastOnline = .now
        UserDefaults.standard.set(seconds, forKey: "closedLidSeconds")
    }

    func extend() async throws {
        guard betaPilot == nil else { throw problem("此试验 15 分钟后自动结束。") }
        guard canStop, !inFlight, phase == "active" || phase == "finishing" else { throw problem("当前没有可以延长的守播任务。") }
        inFlight = true
        defer { inFlight = false }
        guard let response = await request("extend", recording: !rooms.recordings.isEmpty) else { throw problem("延长守播未确认。") }
        if let error = response.error { throw problem(Self.message(error)) }
        finishTasks = nil
        update(response)
    }

    func stop() async throws {
        guard canStop else { return }
        guard !inFlight else { throw problem("正在检查守播状态，请重试。") }
        inFlight = true
        defer { inFlight = false }
        change("unconfirmed", message: "正在恢复系统休眠…")
        if let betaPilot {
            try await betaPilot.stop()
            ownsSession = false
            finishTasks = nil
            change("idle", message: "试验已结束，已恢复原休眠设置。")
            return
        }
        guard let response = await request("stop"), response.error == nil else {
            throw problem("尚未确认休眠恢复，辅助程序会在守播心跳超时后回收。")
        }
        update(response)
        guard !canStop else { throw problem(notice) }
    }

    func removeHelper() async throws {
        try await stop()
        guard available, betaPilot == nil else { return }
        if service.status == .enabled {
            guard let response = await request("status"), response.error == nil, response.state == "idle" else {
                throw problem("尚未确认辅助程序已恢复系统休眠。")
            }
        }
        if service.status == .enabled || service.status == .requiresApproval { try await service.unregister() }
    }

    func heartbeat(_ status: ClosedLidRooms) async {
        rooms = status
        if status.online { lastOnline = .now }
        if phase == "active", let deadline, deadline <= Date(), finishTasks == nil { finishTasks = status.recordings }
        guard !inFlight, .now >= nextRequest else { return }
        nextRequest = .now.advanced(by: .seconds(12))
        if localPilot {
            inFlight = true
            let sleep = await Task.detached {
                let output = try? OwnedProcess.command("/usr/bin/pmset", ["-g"], timeout: 3)
                return output.flatMap(ClosedLidPower.sleepDisabled(from:))
            }.value
            inFlight = false
            change(sleep == true ? "pilot" : "idle", message: sleep == true
                ? "限时测试已确认系统休眠保护。请保持录包机后台运行。"
                : "等待本机限时测试开启系统保护。")
            return
        }
        if let betaPilot {
            guard ownsSession else { return }
            if !betaPilot.active {
                ownsSession = false
                finishTasks = nil
                change("idle", message: "合盖试验已结束，已恢复原休眠设置。")
            } else if phase == "unconfirmed" || status.online && status.eligible == 0
                        || ContinuousClock.now - lastOnline >= .seconds(25) {
                try? await stop()
            }
            return
        }
        let approved = available && service.status == .enabled
        if !approved {
            if ownsSession {
                ownsSession = false
                change("idle", message: "系统辅助程序不可用，合盖保护已失效。请检查后台权限和系统休眠设置。")
            }
            return
        }
        if status.online && status.eligible == 0 && (phase == "active" || phase == "finishing") {
            try? await stop()
            return
        }
        inFlight = true
        defer { inFlight = false }
        let action: String
        if phase == "unconfirmed" || ContinuousClock.now - lastOnline >= .seconds(25) && ownsSession { action = "stop" }
        else { action = ownsSession ? "renew" : "status" }
        let recording = finishTasks.map { !$0.isDisjoint(with: status.recordings) } ?? !status.recordings.isEmpty
        if let response = await request(action, recording: recording), response.error == nil {
            update(response, initial: !ownsSession)
        } else if ownsSession {
            change("unconfirmed", message: "系统未确认合盖保护，将停止守播并核查休眠。")
        }
    }

    func snapshot() -> [String: Any] {
        let sample = ClosedLidPower.sensors()
        let saved = UserDefaults.standard.integer(forKey: "closedLidSeconds")
        let maintainingGuard = watching || phase == "finishing"
        return [
            "available": available, "phase": phase, "notice": notice, "pilot": localPilot,
            "betaPilot": betaPilot != nil,
            "seconds": betaPilot != nil ? ClosedLidBetaPilot.duration :
                (saved >= ClosedLidLimits.minimumSeconds && saved <= ClosedLidLimits.maximumSeconds ? saved : 14400),
            "until": deadline.map { ISO8601DateFormatter.caibo.string(from: $0) as Any } ?? NSNull(),
            "battery": sample.battery.map { $0 as Any } ?? NSNull(),
            "onAC": sample.onAC.map { $0 as Any } ?? NSNull(),
            "waiting": max(0, rooms.eligible - rooms.recordings.count - rooms.connecting),
            "listening": rooms.listening,
            "recording": rooms.recordings.count,
            "connecting": rooms.connecting,
            "watching": maintainingGuard,
        ]
    }

    private static func message(_ reason: String) -> String {
        switch reason {
        case "battery": return "电池电量不足，已停止或暂停开启合盖守播。"
        case "thermal": return "系统温度升高，已停止或暂停开启合盖守播。"
        case "sensors": return "无法确认电池或供电状态。"
        case "console": return "当前用户会话已切换。"
        case "heartbeat": return "守播后台失去连接，已恢复休眠。"
        case "expired": return "守播时段已结束。"
        case "override": return "系统休眠设置发生变化，合盖保护已停止。"
        case "powerApply", "powerRead": return "系统未确认合盖保护，请检查诊断日志。"
        case "restoreFailed": return "辅助程序正在恢复系统休眠设置。"
        case "busy": return "已有另一项合盖守播任务。"
        case "duration": return "守播时长须在 10 分钟至 12 小时之间。"
        case "restarted", "terminated": return "辅助程序已退出或重新启动，休眠设置已恢复。"
        case "stopped": return "守播已结束，已核对系统休眠设置。"
        case "": return ""
        default: return "系统辅助程序未确认操作。"
        }
    }
}

private final class PowerCompletion {
    private let peer: xpc_connection_t
    private var continuation: CheckedContinuation<PowerReply?, Never>?

    init(_ peer: xpc_connection_t, _ continuation: CheckedContinuation<PowerReply?, Never>) {
        self.peer = peer
        self.continuation = continuation
    }

    func resolve(_ result: PowerReply?) {
        guard let continuation else { return }
        self.continuation = nil
        xpc_connection_cancel(peer)
        continuation.resume(returning: result)
    }
}
