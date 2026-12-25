import Foundation

@main
enum LoginAgentTest {
    static func main() throws {
        let manager = FileManager.default
        let root = manager.temporaryDirectory.resolvingSymlinksInPath()
            .appendingPathComponent("ipab-tray-test-" + UUID().uuidString)
        try manager.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? manager.removeItem(at: root) }
        let directory = root.appendingPathComponent("LaunchAgents")
        let scope = root.appendingPathComponent("工作 台").path
        let executable = root.appendingPathComponent("IPAB Tray.app/Contents/MacOS/ipab-tray").path
        let agent = try LoginAgent(executable: executable, workbench: scope, directory: directory)
        let initiallyEnabled = try agent.enabled()
        precondition(!initiallyEnabled)
        let registered = try agent.toggle()
        precondition(registered)
        let entry = try Data(contentsOf: agent.url)
        let plist = try PropertyListSerialization.propertyList(from: entry, format: nil) as? [String: Any]
        precondition(plist?["ProgramArguments"] as? [String] == [executable, "--state-dir", scope])
        precondition(plist?["LimitLoadToSessionType"] as? String == "Aqua")
        precondition(plist?["RunAtLoad"] as? Bool == true && plist?["KeepAlive"] == nil)
        let lint = Process()
        lint.executableURL = URL(fileURLWithPath: "/usr/bin/plutil")
        lint.arguments = ["-lint", agent.url.path]
        try lint.run()
        lint.waitUntilExit()
        precondition(lint.terminationStatus == 0)
        let removed = try agent.toggle()
        precondition(!removed && !manager.fileExists(atPath: agent.url.path))
        let conflict = Data("conflict".utf8)
        try conflict.write(to: agent.url)
        do {
            _ = try agent.toggle()
            preconditionFailure("Replaced a conflicting LaunchAgent")
        } catch let error as CocoaError where error.code == .fileWriteFileExists {
            let unchanged = try Data(contentsOf: agent.url)
            precondition(unchanged == conflict)
        }
    }
}
