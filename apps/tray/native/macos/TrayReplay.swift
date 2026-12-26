import AppKit
import Darwin

@MainActor
func runTrayReplay() throws {
    _ = NSApplication.shared
    let manager = FileManager.default
    let root = manager.homeDirectoryForCurrentUser.resolvingSymlinksInPath()
        .appendingPathComponent("ipab-tray-replay-" + UUID().uuidString)
    try manager.createDirectory(at: root, withIntermediateDirectories: false,
                                attributes: [.posixPermissions: 0o700])
    defer { try? manager.removeItem(at: root) }
    let workbench = root.appendingPathComponent("workbench")
    let otherWorkbench = root.appendingPathComponent("other")
    let locks = root.appendingPathComponent("locks")
    let diagnostics = root.appendingPathComponent("diagnostics")
    let logs = workbench.appendingPathComponent("logs")
    for directory in [workbench, otherWorkbench, locks, diagnostics] {
        try manager.createDirectory(at: directory, withIntermediateDirectories: false,
                                    attributes: [.posixPermissions: 0o700])
    }
    try manager.createDirectory(at: logs, withIntermediateDirectories: false)
    try runtimeReplay(root)
    try backpressureReplay()

    var now: TimeInterval = 10
    var wall: TimeInterval = 100
    var acceptsDispatch = false
    var confirmsStop = false
    var launches: [URL] = []
    var sent: [[String: Any]] = []
    let tray = Tray(uptime: { now }, wallTime: { wall }, open: { url in
        launches.append(url)
        return acceptsDispatch
    }, write: { data in
        guard let message = try JSONSerialization.jsonObject(with: Data(data.dropLast())) as? [String: Any] else {
            preconditionFailure("Not an object")
        }
        sent.append(message)
    }, loginDirectory: root.appendingPathComponent("LaunchAgents"), claimInstance: { scope in
        try WorkbenchInstanceLock.claim(scope, session: 42, directory: locks.path)
    })
    tray.configureMenu()
    let menu = tray.menu
    let console = menu.item(withTitle: "Open System Console")!
    let logItem = menu.item(withTitle: "Open Host logs")!
    let diagnosticItem = menu.item(withTitle: "Open Tray diagnostics")!
    let testURL = "http://127.0.0.1:1234/a/fixture#v1." + String(repeating: "A", count: 43)

    func receive(_ seq: Int, _ kind: String, _ extra: [String: Any]) throws {
        var frame = extra
        frame["kind"] = kind
        frame["seq"] = seq
        frame["v"] = 1
        tray.receiveLine(try JSONSerialization.data(withJSONObject: frame))
    }

    func snapshot(_ seq: Int, running: Int?, allowed: [String], reason: String? = nil) throws {
        try receive(seq, "snapshot", [
            "revision": 1, "sampledAt": wall * 1000, "scopeLabel": workbench.path,
            "scopeDirectory": workbench.path, "diagnosticDirectory": diagnostics.path,
            "host": "online", "kernel": "healthy",
            "running": running.map { $0 as Any } ?? NSNull(), "allowed": allowed,
            "reason": reason.map { $0 as Any } ?? NSNull()
        ])
    }

    precondition(!console.isEnabled)
    try snapshot(1, running: 0, allowed: ["openConsole", "logs"])
    precondition(console.isEnabled && menu.items[3].title == "Running services: 0")
    var duplicates: [String] = []
    func peer(_ directory: String, _ session: UInt32) throws -> Tray {
        let peer = Tray(uptime: { now }, wallTime: { wall }, loginDirectory: root.appendingPathComponent("LaunchAgents"),
                        claimInstance: { try WorkbenchInstanceLock.claim($0, session: session, directory: locks.path) },
                        onDuplicate: { duplicates.append($0) })
        peer.configureMenu()
        peer.receiveLine(try JSONSerialization.data(withJSONObject: [
            "v": 1, "seq": 1, "kind": "snapshot", "revision": 1, "sampledAt": wall * 1000,
            "scopeLabel": directory, "scopeDirectory": directory, "host": "off", "kernel": "unknown",
            "allowed": ["state"]
        ]))
        return peer
    }
    let duplicate = try peer(workbench.path, 42)
    precondition(duplicates == [workbench.path] && !duplicate.menu.item(withTitle: "Open state directory")!.isEnabled)
    let other = try peer(otherWorkbench.path, 42)
    var otherSession: Tray? = try peer(workbench.path, 43)
    precondition(other.menu.item(withTitle: "Open state directory")!.isEnabled &&
                 otherSession!.menu.item(withTitle: "Open state directory")!.isEnabled && duplicates.count == 1)
    otherSession = nil
    let reclaimed = try peer(workbench.path, 43)
    precondition(reclaimed.menu.item(withTitle: "Open state directory")!.isEnabled && duplicates.count == 1)

    try snapshot(2, running: 2, allowed: ["openConsole", "logs"])
    try snapshot(1, running: nil, allowed: [])
    precondition(console.isEnabled && menu.items[3].title == "Running services: 2")
    tray.activate(console)
    tray.activate(console)
    precondition(sent.count == 1 && sent.last?["revision"] as? Int == 1 && !console.isEnabled)
    try receive(3, "launch", ["id": 2, "target": "browser", "value": testURL])
    precondition(launches.isEmpty)
    try receive(4, "launch", ["id": 1, "target": "browser", "value": testURL])
    try receive(5, "launch", ["id": 1, "target": "browser", "value": testURL])
    precondition(launches.count == 1 && sent.last?["launched"] as? Bool == false)
    try receive(6, "reply", ["id": 1, "result": "failed", "code": "DISPATCH_FAILED"])
    precondition(console.isEnabled && menu.items[5].title.contains("default browser"))

    tray.activate(console)
    try receive(7, "launch", ["id": 2, "target": "browser", "value": "http://localhost:1234/a/fixture"])
    precondition(launches.count == 1 && sent.last?["launched"] as? Bool == false)
    try receive(8, "reply", ["id": 2, "result": "failed", "code": "DISPATCH_FAILED"])

    acceptsDispatch = true
    tray.activate(logItem)
    try receive(9, "launch", ["id": 3, "target": "directory", "value": logs.path])
    precondition(launches.last?.path == logs.path && sent.last?["launched"] as? Bool == true)
    try receive(10, "reply", ["id": 3, "result": "done"])
    try snapshot(11, running: 3, allowed: ["diagnostics"], reason: "MANAGED_UNAVAILABLE")
    precondition(menu.items[4].title.contains("registration") && menu.items[5].title.contains("Handed off"))

    precondition(diagnosticItem.isEnabled)
    tray.activate(diagnosticItem)
    precondition(sent.last?["action"] as? String == "diagnostics")
    try receive(12, "launch", ["id": 4, "target": "directory", "value": diagnostics.path + "/"])
    precondition(launches.count == 2 && sent.last?["launched"] as? Bool == false)
    try receive(13, "reply", ["id": 4, "result": "failed", "code": "DISPATCH_FAILED"])
    tray.activate(diagnosticItem)
    try receive(14, "launch", ["id": 5, "target": "directory", "value": logs.path])
    precondition(launches.count == 2 && sent.last?["launched"] as? Bool == false)
    try receive(15, "reply", ["id": 5, "result": "failed", "code": "DISPATCH_FAILED"])
    try manager.removeItem(at: diagnostics)
    try manager.createSymbolicLink(at: diagnostics, withDestinationURL: logs)
    tray.activate(diagnosticItem)
    try receive(16, "launch", ["id": 6, "target": "directory", "value": diagnostics.path])
    precondition(launches.count == 2 && sent.last?["launched"] as? Bool == false)
    try receive(17, "reply", ["id": 6, "result": "failed", "code": "DISPATCH_FAILED"])
    try manager.removeItem(at: diagnostics)
    try manager.createDirectory(at: diagnostics, withIntermediateDirectories: false)
    tray.activate(diagnosticItem)
    try receive(18, "launch", ["id": 7, "target": "directory", "value": diagnostics.path])
    precondition(launches.count == 3 && launches.last?.path == diagnostics.path && sent.last?["launched"] as? Bool == true)
    try receive(19, "reply", ["id": 7, "result": "done"])
    try snapshot(20, running: 1, allowed: ["diagnostics"])
    precondition(menu.items[5].title.contains("Handed off"))
    now += 7
    tray.tick()
    precondition(!console.isEnabled && menu.items[1].title == "Host: Fault")
    precondition(menu.items[3].title == "Running services: Unknown")
    wall += 7
    try snapshot(21, running: nil, allowed: ["openConsole"])
    precondition(console.isEnabled && !logItem.isEnabled)
    tray.wake()
    precondition(!console.isEnabled && menu.items[1].title == "Host: Checking")
    precondition(sent.last?["kind"] as? String == "refresh")
    try snapshot(22, running: 1, allowed: ["openConsole"])
    try receive(23, "reply", ["id": 3, "result": "unexpected"])
    precondition(!console.isEnabled && menu.items[4].title == "Invalid local client reply")
    let control = Tray(uptime: { now }, wallTime: { wall }, write: { data in
        guard let message = try JSONSerialization.jsonObject(with: Data(data.dropLast())) as? [String: Any] else {
            preconditionFailure("Not an object")
        }
        sent.append(message)
    }, confirm: { action, scope in
        precondition(action == "Stop Host" && scope == workbench.path)
        return confirmsStop
    }, loginDirectory: root.appendingPathComponent("LaunchAgents"), claimInstance: { scope in
        try WorkbenchInstanceLock.claim(scope, session: 44, directory: locks.path)
    })
    control.configureMenu()
    func controlSnapshot(_ sequence: Int, host: String, allowed: [String]) throws {
        control.receiveLine(try JSONSerialization.data(withJSONObject: [
            "v": 1, "seq": sequence, "kind": "snapshot", "revision": sequence, "sampledAt": wall * 1000,
            "scopeLabel": workbench.path, "scopeDirectory": workbench.path, "host": host, "kernel": "unknown",
            "running": NSNull(), "allowed": allowed
        ]))
    }
    try controlSnapshot(1, host: "online", allowed: ["stop"])
    let stop = control.menu.item(withTitle: "Stop Host")!
    let previousCount = sent.count
    control.activate(stop)
    precondition(sent.count == previousCount)
    confirmsStop = true
    control.activate(stop)
    precondition(sent.last?["confirmed"] as? Bool == true && sent.last?["action"] as? String == "stop")
    control.receiveLine(try JSONSerialization.data(withJSONObject: [
        "v": 1, "seq": 2, "kind": "reply", "id": 1, "result": "done"
    ]))
    try controlSnapshot(3, host: "off", allowed: ["start"])
    precondition(control.menu.items[1].title == "Host: Not running")
    precondition(control.menu.items[5].title == "Managed Host action completed")
    print("macOS tray: runtime preflight, session locks, snapshots, actions, handoff boundaries, persistent replies and wake replay passed")
}

@MainActor
private func backpressureReplay() throws {
    let pipe = Pipe()
    let fd = pipe.fileHandleForWriting.fileDescriptor
    precondition(fcntl(fd, F_SETFL, O_NONBLOCK) == 0)
    let byte = [UInt8](repeating: 0, count: 1)
    while byte.withUnsafeBytes({ Darwin.write(fd, $0.baseAddress, $0.count) }) == 1 {}
    precondition(errno == EAGAIN)

    var now: TimeInterval = 10
    var wall: TimeInterval = 100
    let tray = Tray(uptime: { now }, wallTime: { wall }, pipeIn: pipe)
    tray.configureMenu()
    func sample(_ sequence: Int, _ time: TimeInterval, _ count: Int) throws {
        tray.receiveLine(try JSONSerialization.data(withJSONObject: [
            "v": 1, "seq": sequence, "kind": "snapshot", "revision": 1, "sampledAt": time * 1000,
            "scopeLabel": "Replay", "host": "online", "kernel": "healthy", "running": count, "allowed": []
        ]))
    }
    try sample(1, wall, 4)
    wall += 1
    now += 1
    let start = ProcessInfo.processInfo.systemUptime
    tray.wake()
    tray.menuWillOpen(tray.menu)
    precondition(tray.menu.items[1].title == "Host: Checking")
    precondition(ProcessInfo.processInfo.systemUptime - start <= 1)

    wall += 6
    now += 6
    tray.tick()
    precondition(tray.menu.items[1].title == "Host: Fault")
    precondition(tray.menu.items[3].title == "Running services: Unknown")
    precondition(byte.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, $0.count) } == -1 && errno == EAGAIN)
    _ = try pipe.fileHandleForReading.read(upToCount: 1)
    try sample(2, wall, 8)
    try sample(3, wall - 1, 99)
    precondition(tray.menu.items[3].title == "Running services: 8")
    let quit = ProcessInfo.processInfo.systemUptime
    tray.applicationWillTerminate(Notification(name: NSApplication.willTerminateNotification))
    precondition(ProcessInfo.processInfo.systemUptime - quit <= 1)
    print("macOS full pipe: native menu callback <= 1 s; expiry at 7 s; fresh snapshot replaces old values")
}

private func runtimeReplay(_ root: URL) throws {
    let files = FileManager.default
    let artifactDirectory = root.appendingPathComponent("install")
    let bundle = artifactDirectory.appendingPathComponent("IPAB Tray.app")
    let resources = bundle.appendingPathComponent("Contents/Resources")
    let dist = resources.appendingPathComponent("dist")
    let bridge = dist.appendingPathComponent("bridge.js")
    let nodeDirectory = root.appendingPathComponent("runtime")
    let node = nodeDirectory.appendingPathComponent("node")
    let pathConfig = resources.appendingPathComponent("node-path.txt")
    let versionConfig = resources.appendingPathComponent("node-version.txt")
    try files.createDirectory(at: dist, withIntermediateDirectories: true)
    try files.createDirectory(at: nodeDirectory, withIntermediateDirectories: false)
    try Data().write(to: bridge)
    try (node.path + "\n").write(to: pathConfig, atomically: false, encoding: .utf8)
    try "v26.1.2\n".write(to: versionConfig, atomically: false, encoding: .utf8)
    func installProbe(_ body: String) throws {
        try ("#!/bin/sh\n" + body + "\n").write(to: node, atomically: false, encoding: .utf8)
        try files.setAttributes([.posixPermissions: 0o700], ofItemAtPath: node.path)
    }
    try installProbe("""
        [ "$1" = "--version" ] && [ -z "$NODE_OPTIONS" ] && [ "$IPAB_TRAY_TEST" = "present" ] || exit 1
        printf 'v26.1.2\\n'
        """)
    func runtime(seconds: TimeInterval = 2) throws -> TrayRuntime {
        try TrayRuntime(bundle: bundle, environment: ["NODE_OPTIONS": "--not-a-node-option", "IPAB_TRAY_TEST": "present"],
                        probeSeconds: seconds)
    }
    func rejects(_ expected: TrayStartupError, seconds: TimeInterval = 2) throws {
        do {
            _ = try runtime(seconds: seconds)
            preconditionFailure("preflight accepted \(expected)")
        } catch let failure as TrayStartupError {
            precondition(failure == expected, "unexpected preflight failure: \(failure)")
        }
    }
    let verified = try runtime()
    precondition(verified.node.path == node.path && verified.script.path == bridge.path)

    try "v26.1.3\n".write(to: versionConfig, atomically: false, encoding: .utf8)
    try rejects(.nodeVersion)
    try "v26.1.2\n".write(to: versionConfig, atomically: false, encoding: .utf8)
    try files.setAttributes([.posixPermissions: 0o666], ofItemAtPath: versionConfig.path)
    try rejects(.unsafeArtifact)
    try files.setAttributes([.posixPermissions: 0o644], ofItemAtPath: versionConfig.path)
    func changeACL(_ args: [String]) throws {
        let chmod = Process()
        chmod.executableURL = URL(fileURLWithPath: "/bin/chmod")
        chmod.arguments = args + [versionConfig.path]
        try chmod.run()
        chmod.waitUntilExit()
        precondition(chmod.terminationStatus == 0)
    }
    try changeACL(["+a", "everyone allow write"])
    try rejects(.unsafeArtifact)
    try changeACL(["-N"])
    try files.setAttributes([.posixPermissions: 0o775], ofItemAtPath: artifactDirectory.path)
    try rejects(.unsafeArtifact)
    try files.setAttributes([.posixPermissions: 0o755], ofItemAtPath: artifactDirectory.path)
    let nestedLink = dist.appendingPathComponent("unrelated")
    try files.createSymbolicLink(at: nestedLink, withDestinationURL: node)
    try rejects(.unsafeArtifact)
    try files.removeItem(at: nestedLink)
    try files.setAttributes([.posixPermissions: 0o777], ofItemAtPath: nodeDirectory.path)
    try rejects(.unsafeNode)
    try files.setAttributes([.posixPermissions: 0o755], ofItemAtPath: nodeDirectory.path)
    let nodeLink = nodeDirectory.appendingPathComponent("alias")
    try files.createSymbolicLink(at: nodeLink, withDestinationURL: node)
    try (nodeLink.path + "\n").write(to: pathConfig, atomically: false, encoding: .utf8)
    try rejects(.unsafeNode)
    try (node.path + "\n").write(to: pathConfig, atomically: false, encoding: .utf8)
    try installProbe("while :; do :; done")
    try rejects(.nodeProbe, seconds: 0.15)
}
