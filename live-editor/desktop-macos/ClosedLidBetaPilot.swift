import CryptoKit
import Darwin
import Foundation

// The ad-hoc test build uses explicit macOS authorization for a local
// session that expires when the desktop heartbeat stops.
struct ClosedLidBetaPilot: Sendable {
    private static let folder = "/private/var/db/io.github.kk12091209.caibo.power-pilot"
    private static let control = folder + "/stop-request"
    private static let pulseFile = folder + "/heartbeat"
    private let directory: URL
    private let scriptHash: String
    private let binaryHash: String

    init?(bundle: Bundle = .main) {
        guard let resources = bundle.resourceURL,
              let scriptHash = bundle.object(forInfoDictionaryKey: "CaiboPowerTestScriptSHA256") as? String,
              let binaryHash = bundle.object(forInfoDictionaryKey: "CaiboPowerTestToolSHA256") as? String,
              [scriptHash, binaryHash].allSatisfy({ $0.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil })
        else { return nil }
        directory = resources.appendingPathComponent("runtime/power-test")
        self.scriptHash = scriptHash
        self.binaryHash = binaryHash
    }

    var active: Bool {
        var info = stat()
        guard lstat(Self.control, &info) == 0, info.st_uid == getuid(), info.st_mode & S_IFMT == S_IFREG,
              let owner = try? String(contentsOfFile: Self.folder + "/owner-pid", encoding: .utf8) else { return false }
        return owner.trimmingCharacters(in: .whitespacesAndNewlines) == String(getpid())
    }

    // Run the exact script bytes verified by the app, never a writable script
    // path chosen at authorization time. The installer verifies the sealed
    // hash again after copying the executable to the root-owned directory.
    func start() async throws {
        try await Task.detached {
            let bytes = try Data(contentsOf: directory.appendingPathComponent("macos-closed-lid-pilot.sh"))
            let hash = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
            guard bytes.count <= 32_768, hash == scriptHash, let script = String(data: bytes, encoding: .utf8) else {
                throw problem("合盖试验组件校验失败。")
            }
            let authorization = """
            on run argv
                set cmd to "/bin/bash -c " & quoted form of (item 1 of argv) & " caibo-power-test start " & quoted form of (item 2 of argv) & " " & quoted form of (item 3 of argv) & " " & quoted form of (item 4 of argv)
                with timeout of 110 seconds
                    do shell script cmd with administrator privileges
                end timeout
            end run
            """
            do {
                let result = try OwnedProcess.command("/usr/bin/osascript",
                    ["-e", authorization, "--", script, directory.path, binaryHash, String(getpid())], timeout: 112)
                guard result.contains("试验保护已生效"), active else { throw problem("系统未确认合盖试验已启动。") }
            } catch {
                throw problem("合盖试验尚未启动。请确认已批准 macOS 管理员授权，且没有其他合盖试验正在运行。")
            }
        }.value
    }

    func heartbeat() throws {
        let fd = Darwin.open(Self.pulseFile, O_WRONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard fd >= 0 else { throw problem("无法续约合盖保护。") }
        defer { Darwin.close(fd) }
        var info = stat()
        var pulse = DispatchTime.now().uptimeNanoseconds
        let size = MemoryLayout.size(ofValue: pulse)
        guard fstat(fd, &info) == 0, info.st_uid == getuid(), info.st_mode & S_IFMT == S_IFREG,
              pwrite(fd, &pulse, size, 0) == size else {
            throw problem("无法续约合盖保护。")
        }
    }

    func stop() async throws {
        guard active else { return }
        let fd = Darwin.open(Self.control, O_WRONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        if fd < 0 && errno == ENOENT { return }
        guard fd >= 0 else { throw problem("未能通知系统结束合盖试验。") }
        defer { Darwin.close(fd) }
        var info = stat(), signal: UInt8 = 1
        guard fstat(fd, &info) == 0, info.st_uid == getuid(), info.st_mode & S_IFMT == S_IFREG,
              Darwin.write(fd, &signal, 1) == 1 else { throw problem("未能通知系统结束合盖试验。") }
        for _ in 0..<16 {
            if !active { return }
            try await Task.sleep(for: .milliseconds(500))
        }
        throw problem("正在等待系统恢复休眠，请再检查一次。")
    }
}
