import Darwin
import Foundation
import IOKit.ps
import Security
import XPC

enum ClosedLidPower {
    static let daemon = "io.github.kk12091209.caibo.power"
    static let desktopID = "io.github.kk12091209.caibo"

    static func sensors() -> ClosedLidSensors {
        var percent: Int?
        var onAC: Bool?
        if let info = IOPSCopyPowerSourcesInfo()?.takeRetainedValue() {
            let source = IOPSGetProvidingPowerSourceType(info)?.takeUnretainedValue() as String?
            if source == kIOPSACPowerValue { onAC = true }
            if source == kIOPSBatteryPowerValue { onAC = false }
            if let sources = IOPSCopyPowerSourcesList(info)?.takeRetainedValue() as? [AnyObject] {
                for source in sources {
                    guard let details = IOPSGetPowerSourceDescription(info, source)?.takeUnretainedValue() as? [String: Any],
                          details[kIOPSTypeKey] as? String == kIOPSInternalBatteryType,
                          details[kIOPSIsPresentKey] as? Bool != false,
                          let current = details[kIOPSCurrentCapacityKey] as? Int,
                          let maximum = details[kIOPSMaxCapacityKey] as? Int,
                          maximum > 0, current >= 0, current <= maximum else { continue }
                    percent = Int(100 * Double(current) / Double(maximum))
                    break
                }
            }
        }
        return ClosedLidSensors(battery: percent, onAC: onAC, thermal: ProcessInfo.processInfo.thermalState)
    }

    static func sleepDisabled(from output: String) -> Bool? {
        let lines = output.split(separator: "\n")
        guard lines.contains(where: { $0.trimmingCharacters(in: .whitespaces) == "System-wide power settings:" }) else { return nil }
        let values = lines.map { $0.split(whereSeparator: \.isWhitespace) }.filter { $0.first == "SleepDisabled" }
        if values.isEmpty { return false }
        guard values.count == 1, let value = values.first, value.count == 2 else { return nil }
        switch value[1] {
        case "1": return true
        case "0": return false
        default: return nil
        }
    }

    static func requirement(for identifier: String) -> String? {
        var dynamic: SecCode?
        var code: SecStaticCode?
        var info: CFDictionary?
        guard SecCodeCopySelf([], &dynamic) == errSecSuccess, let dynamic,
              SecCodeCopyStaticCode(dynamic, [], &code) == errSecSuccess, let code,
              SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
              let team = (info as? [String: Any])?[kSecCodeInfoTeamIdentifier as String] as? String,
              team.range(of: "^[A-Z0-9]{10}$", options: .regularExpression) != nil else { return nil }
        return """
        anchor apple generic and identifier "\(identifier)" and certificate leaf[subject.OU] = "\(team)" and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists
        """
    }
}
