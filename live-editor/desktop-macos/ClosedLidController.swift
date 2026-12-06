import AppKit
import ServiceManagement
import XPC

private struct PowerReply: Sendable {
    let state: String
    let reason: String
    let error: String?

    init?(_ message: xpc_object_t) {
        guard xpc_get_type(message) == XPC_TYPE_DICTIONARY,
              xpc_dictionary_get_uint64(message, "version") == 1,
              let state = xpc_dictionary_get_string(message, "state"),
              let reason = xpc_dictionary_get_string(message, "reason") else { return nil }
        self.state = String(cString: state)
        self.reason = String(cString: reason)
        self.error = xpc_dictionary_get_string(message, "error").map { String(cString: $0) }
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
    private var rooms = ClosedLidRooms([:])
    private var inFlight = false
    private var ownsSession = false
    private var stopNotice: String?
    private var processActivity: NSObjectProtocol?
    private var preference: ClosedLidPreference?
    private(set) var phase = "idle"
    private(set) var notice = ""
    private(set) var needsActivation = false
    private(set) var hasTargets = false

    var onChange: (() -> Void)?
    var available: Bool {
        betaPilot != nil || requirement != nil && FileManager.default.isExecutableFile(atPath: Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/CaiboPowerHelper").path)
    }
    var watching: Bool {
        ["waiting", "connecting", "recording", "finishing", "reconnecting", "pilot"].contains(phase)
    }
    var quietWaiting: Bool { phase == "waiting" }
    var canStop: Bool { ownsSession || phase == "restoring" }
    var canSetStrategy: Bool { available && !localPilot }
    var strategyEnabled: Bool { localPilot ? watching : preference?.enabled ?? true }

    func loadStrategy(data: URL) {
        preference = ClosedLidPreference(data: data)
    }

    func setStrategyEnabled(_ enabled: Bool) async throws {
        guard canSetStrategy, var preference else { throw problem("当前无法保存防休眠电源策略。") }
        guard !inFlight else { throw problem("正在检查系统休眠，请稍后重试。") }
        if enabled {
            guard !preference.enabled else { return }
            try preference.save(true)
            self.preference = preference
            _ = refreshActivation()
            onChange?()
            return
        }

        // Never depend on writable storage to release an active power lease.
        if preference.enabled {
            preference.disableForSession()
            self.preference = preference
            _ = refreshActivation()
            onChange?()
        }
        var restoreError: Error?
        do { try await stop() } catch { restoreError = error }
        if preference.pendingDisable {
            do {
                try preference.save(false)
                self.preference = preference
            } catch {
                let result = restoreError?.localizedDescription ?? "本次已关闭防休眠电源策略。"
                throw problem(result + "关闭选择未能保存，下次启动时可能仍会开启。")
            }
        }
        if let restoreError { throw restoreError }
    }

    private func refreshActivation() -> Bool {
        let next = strategyEnabled && !localPilot && !canStop && rooms.readyToProtect && available
            && ClosedLidPower.sensors().stopReason(starting: true) == nil
        // A disconnected core cannot confirm that monitoring was disabled.
        let targets = rooms.online ? rooms.eligible > 0 : hasTargets
        let changed = needsActivation != next || targets != hasTargets
        hasTargets = targets
        needsActivation = next
        return changed
    }

    private func request(_ action: String) async -> PowerReply? {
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
                // Both completions run on this serial XPC reply queue.
                let completion = PowerCompletion(peer, continuation)
                xpc_connection_send_message_with_reply(peer, request, queue) { completion.resolve(PowerReply($0)) }
                queue.asyncAfter(deadline: .now() + 8) { completion.resolve(nil) }
            }
        }
    }

    private func change(_ value: String, message: String = "") {
        let changed = phase != value || notice != message
        phase = value; notice = message
        if watching && processActivity == nil {
            processActivity = ProcessInfo.processInfo.beginActivity(options: .userInitiatedAllowingIdleSystemSleep,
                                                                    reason: "维持合盖守播的后台监控")
        } else if !watching, let activity = processActivity {
            ProcessInfo.processInfo.endActivity(activity)
            processActivity = nil
        }
        let activationChanged = refreshActivation()
        if changed || activationChanged { onChange?() }
    }

    private func finish(message: String) {
        ownsSession = false
        let message = stopNotice ?? message
        stopNotice = nil
        change("idle", message: message)
    }

    private func showStage() {
        if !rooms.online { change("reconnecting", message: "正在重连 B 站录制核心。"); return }
        if rooms.stage != .empty { change(rooms.stage.rawValue) }
    }

    private func update(_ response: PowerReply) {
        if response.state == "restoring" {
            ownsSession = true
            change("restoring", message: "系统仍在恢复休眠设置，辅助程序会继续重试。")
        } else if response.state == "active" {
            ownsSession = true
            showStage()
        } else {
            finish(message: Self.message(response.reason))
        }
    }

    func start(status: ClosedLidRooms) async throws {
        guard available else { throw problem("此测试包缺少合盖守播辅助程序。") }
        guard strategyEnabled, !localPilot else { throw problem("请先开启防休眠电源策略。") }
        guard !inFlight, !canStop else { throw problem("已有守播任务或正在确认系统状态。") }
        guard status.online, status.eligible > 0 else { throw problem("请先启用至少一个 B 站直播间的自动录制，等待录制核心连接。") }
        guard status.space else { throw problem("请先确认原片存储可用且至少有 2 GB 剩余空间。") }
        guard status.listening > 0 || status.active > 0 else { throw problem("录制核心正在连接 B 站，连接后再开始守播。") }
        if let reason = ClosedLidPower.sensors().stopReason(starting: true) { throw problem(Self.message(reason)) }

        inFlight = true
        defer { inFlight = false }
        rooms = status
        if let betaPilot {
            do {
                try await betaPilot.start()
                try betaPilot.heartbeat()
            } catch {
                try? await betaPilot.stop()
                throw error
            }
            ownsSession = true
            showStage()
        } else {
            if service.status == .notRegistered { try service.register() }
            if service.status == .requiresApproval {
                SMAppService.openSystemSettingsLoginItems()
                throw problem("请在系统设置批准录包机的后台辅助程序，然后再次开启守播。")
            }
            guard service.status == .enabled else { throw problem("系统辅助程序不可用，请检查安装和后台权限。") }
            guard let response = await request("startContinuous") else {
                ownsSession = true
                nextRequest = .now
                change("unconfirmed", message: "系统回复超时，正在确认休眠设置。")
                throw problem(notice)
            }
            if response.state == "restoring" { update(response) }
            if let error = response.error { throw problem(Self.message(error)) }
            update(response)
            guard watching else { throw problem("系统未确认守播已经开启。") }
        }
        nextRequest = .now
        lastOnline = .now
    }

    func stop(message: String? = nil) async throws {
        guard canStop else { return }
        guard !inFlight else { throw problem("正在检查守播状态，请重试。") }
        inFlight = true
        defer { inFlight = false }
        if let message { stopNotice = message }
        change("unconfirmed", message: "正在恢复系统休眠…")
        if let betaPilot {
            try await betaPilot.stop()
            finish(message: "守播已结束，已恢复原休眠设置。")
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
        let now = ContinuousClock.now
        if status.online { lastOnline = now }
        guard !inFlight else { return }

        if localPilot {
            guard now >= nextRequest else { return }
            nextRequest = now.advanced(by: .seconds(12))
            inFlight = true
            let sleep = await Task.detached {
                let output = try? OwnedProcess.command("/usr/bin/pmset", ["-g"], timeout: 3)
                return output.flatMap(ClosedLidPower.sleepDisabled(from:))
            }.value
            inFlight = false
            change(sleep == true ? "pilot" : "idle", message: sleep == true
                ? "本机测试已确认系统休眠保护。"
                : "等待本机测试开启系统保护。")
            return
        }

        guard ownsSession else {
            if refreshActivation() { onChange?() }
            return
        }
        let stopReason = ClosedLidPower.sensors().stopReason(starting: false)
        if let betaPilot, !betaPilot.active {
            let reason = stopReason.map(Self.message) ?? "合盖守播已结束。"
            finish(message: reason + "已恢复原休眠设置。")
            return
        }
        if phase == "unconfirmed" || phase == "restoring" {
            guard now >= nextRequest else { return }
            nextRequest = now.advanced(by: .seconds(12))
            try? await stop()
            return
        }
        if let stopReason {
            try? await stop(message: Self.message(stopReason) + "已恢复原休眠设置。")
            return
        }
        if status.online && status.stage == .empty {
            try? await stop(message: "已无待播房间和处理任务，已恢复原休眠设置。")
            return
        }
        if now - lastOnline >= .seconds(45) {
            try? await stop(message: "录制后台中断，已恢复原休眠设置。")
            return
        }
        showStage()
        guard now >= nextRequest else { return }
        nextRequest = now.advanced(by: .seconds(12))
        if let betaPilot {
            do { try betaPilot.heartbeat() }
            catch { try? await stop(message: "守播连接失效，已恢复原休眠设置。") }
        } else {
            inFlight = true
            defer { inFlight = false }
            if let response = await request("renew"), response.error == nil {
                update(response)
            } else {
                change("unconfirmed", message: "系统未确认合盖保护，将核查休眠设置。")
            }
        }
    }

    func snapshot() -> [String: Any] {
        let sample = ClosedLidPower.sensors()
        return [
            "available": available, "enabled": strategyEnabled, "needsActivation": needsActivation,
            "phase": phase, "notice": notice, "pilot": localPilot, "betaPilot": betaPilot != nil,
            "eligible": rooms.eligible,
            "battery": sample.battery.map { $0 as Any } ?? NSNull(),
            "onAC": sample.onAC.map { $0 as Any } ?? NSNull(),
            "waiting": max(0, rooms.eligible - rooms.active), "listening": rooms.listening,
            "recording": rooms.writing, "connecting": max(0, rooms.active - rooms.writing), "watching": watching,
        ]
    }

    private static func message(_ reason: String) -> String {
        switch reason {
        case "battery": return "电量不足，无法继续合盖守播。"
        case "thermal": return "系统温度升高，无法继续合盖守播。"
        case "sensors": return "无法确认电池或供电状态。"
        case "console": return "当前用户会话已切换。"
        case "heartbeat": return "守播后台失去连接，已恢复休眠。"
        case "expired": return "旧版守播时段已结束。"
        case "override": return "系统休眠设置发生变化，合盖保护已停止。"
        case "powerApply", "powerRead": return "系统未确认合盖保护，请检查诊断日志。"
        case "restoreFailed": return "辅助程序正在恢复系统休眠设置。"
        case "busy": return "已有另一项合盖守播任务。"
        case "protocol": return "辅助程序版本不匹配，请重新安装当前 Mac 版。"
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
