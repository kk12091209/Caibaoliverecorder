import AppKit
import Foundation

guard CommandLine.arguments.count == 3,
      let pid = Int32(CommandLine.arguments[1]),
      let app = NSRunningApplication(processIdentifier: pid),
      let executable = app.executableURL?.resolvingSymlinksInPath().standardizedFileURL.path,
      executable == URL(fileURLWithPath: CommandLine.arguments[2]).resolvingSymlinksInPath().standardizedFileURL.path
else {
    fputs("Candidate executable and PID did not match.\n", stderr)
    exit(2)
}
guard app.terminate() else {
    fputs("AppKit declined termination.\n", stderr)
    exit(3)
}
