import AppKit
import Darwin

@MainActor
func runTrayReplay() throws {
    _ = NSApplication.shared
    let manager = FileManager.default
    let root = URL(fileURLWithPath: manager.currentDirectoryPath).resolvingSymlinksInPath()
        .appendingPathComponent("ipab-tray-replay-" + UUID().uuidString)
    try manager.createDirectory(at: root, withIntermediateDirectories: false,
                                attributes: [.posixPermissions: 0o700])
    defer { try? manager.removeItem(at: root) }
    let workbench = root.appendingPathComponent("工作台 🚀 with spaces")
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

    var now: TimeInterval = 10
    var wall: TimeInterval = 100
    var confirmed = false
    var onConfirm: (() -> Void)?
    var launches: [URL] = []
    var finishOpen: (@MainActor (Bool) -> Void)?
    var sent: [[String: Any]] = []
    var notices: [(String, String?)] = []
    var quits = 0
    var duplicates: [String] = []
    let loginDirectory = root.appendingPathComponent("LaunchAgents")
    let fixtureURL = URL(fileURLWithPath: "apps/tray/native/menu-replay.json")
    let fixtureData = try Data(contentsOf: fixtureURL)
    guard let fixture = try JSONSerialization.jsonObject(with: fixtureData) as? [[String: Any]] else {
        preconditionFailure("Expected shared snapshot fixture")
    }
    try backpressureReplay(fixture[2], workbench: workbench, locks: locks)
    let tray = Tray(uptime: { now }, wallTime: { wall }, open: { url, completion in
        launches.append(url)
        finishOpen = completion
    }, write: { data in
        guard let message = try JSONSerialization.jsonObject(with: Data(data.dropLast())) as? [String: Any] else {
            preconditionFailure("Not an object")
        }
        precondition(message["v"] as? Int == 2)
        sent.append(message)
    }, confirm: { title, scope in
        precondition(["Stop Host", "Restart Host"].contains(title) && scope == workbench.path)
        onConfirm?()
        return confirmed
    }, present: { notices.append(($0, $1)) }, quit: { quits += 1 },
       loginDirectory: loginDirectory, claimInstance: { scope in
        try WorkbenchInstanceLock.claim(scope, session: 42, directory: locks.path)
    })
    tray.configureMenu()
    let menu = tray.menu
    let testURL = "http://127.0.0.1:1234/a/fixture#v1." + String(repeating: "A", count: 43)
    var sequence = 0

    func receive(_ kind: String, _ extra: [String: Any]) throws {
        var frame = extra
        sequence += 1
        frame["kind"] = kind
        frame["seq"] = sequence
        frame["v"] = 2
        tray.receiveLine(try JSONSerialization.data(withJSONObject: frame))
    }

    func sample(_ index: Int, scope: String, includeDiagnostics: Bool = true) -> [String: Any] {
        var frame = fixture[index]
        frame["sampledAt"] = Int(wall * 1000)
        frame["scopeLabel"] = scope
        if frame["scopeDirectory"] != nil { frame["scopeDirectory"] = scope }
        if frame["diagnosticDirectory"] != nil {
            frame["diagnosticDirectory"] = includeDiagnostics ? diagnostics.path : nil
        }
        return frame
    }

    func snapshot(_ index: Int, revision: Int? = nil, includeDiagnostics: Bool = true) throws {
        var frame = sample(index, scope: workbench.path, includeDiagnostics: includeDiagnostics)
        frame["revision"] = revision ?? sequence + 1
        try receive("snapshot", frame)
    }

    func submenu() -> NSMenu { menu.item(withTitle: "Diagnostics")!.submenu! }

    func click(_ title: String, inDiagnostics: Bool = false) {
        let parent = inDiagnostics ? submenu() : menu
        let item = parent.item(withTitle: title)!
        precondition(item.target === tray && item.action == #selector(Tray.activate(_:)) && item.isEnabled)
        parent.performActionForItem(at: parent.index(of: item))
    }

    func request(_ action: String, confirmed: Bool = false, revision: Int? = nil) -> Int {
        let frame = sent.last!
        precondition(frame["kind"] as? String == "request" && frame["action"] as? String == action)
        precondition(frame["confirmed"] as? Bool == confirmed)
        precondition(frame["validBefore"] as? Int == Int(wall * 1000) + 7000)
        if let revision { precondition(frame["revision"] as? Int == revision) }
        return frame["id"] as! Int
    }

    for (index, frame) in fixture.enumerated() {
        try snapshot(index)
        let nodes = frame["menu"] as! [[String: Any]]
        let children = nodes[nodes.count - 3]["children"] as! [[String: Any]]
        precondition(menu.items.count == nodes.count && (5...7).contains(nodes.count))
        precondition(menu.items[0].title == nodes[0]["text"] as? String)
        precondition(!menu.items[0].isEnabled && menu.items[0].action == nil)
        precondition(menu.items.suffix(3).map(\.title) == ["Diagnostics", "Start at Login", "Quit"])
        precondition(menu.items.dropFirst().filter { !$0.isSeparatorItem }.allSatisfy(\.isEnabled))
        precondition(!menu.autoenablesItems && !submenu().autoenablesItems)
        precondition(submenu().items.map(\.title) == children.compactMap { $0["label"] as? String })
        precondition(submenu().items.allSatisfy(\.isEnabled))
    }
    try snapshot(0)
    let undoSequence = sequence
    tray.receiveLine(try JSONSerialization.data(withJSONObject: sample(6, scope: workbench.path)))
    precondition(menu.item(withTitle: "Install Host") != nil && sequence == undoSequence)

    func peer(_ directory: String, _ session: UInt32) throws -> Tray {
        let peer = Tray(uptime: { now }, wallTime: { wall }, loginDirectory: loginDirectory,
                        claimInstance: { try WorkbenchInstanceLock.claim($0, session: session, directory: locks.path) },
                        onDuplicate: { duplicates.append($0) })
        peer.configureMenu()
        peer.receiveLine(try JSONSerialization.data(withJSONObject: sample(4, scope: directory)))
        return peer
    }
    let duplicate = try peer(workbench.path, 42)
    precondition(duplicates == [workbench.path] && duplicate.menu.item(withTitle: "Start Host") == nil)
    let other = try peer(otherWorkbench.path, 42)
    var otherSession: Tray? = try peer(workbench.path, 43)
    precondition(other.menu.item(withTitle: "Start Host")!.isEnabled &&
                 otherSession!.menu.item(withTitle: "Start Host")!.isEnabled && duplicates.count == 1)
    otherSession = nil
    let reclaimed = try peer(workbench.path, 43)
    precondition(reclaimed.menu.item(withTitle: "Start Host")!.isEnabled && duplicates.count == 1)

    tray.menuWillOpen(submenu())
    precondition(sent.isEmpty)
    tray.menuWillOpen(menu)
    tray.menuWillOpen(menu)
    precondition(sent.count == 1 && sent.last?["kind"] as? String == "poll")
    try snapshot(0)
    precondition(sent.count == 2 && sent.last?["kind"] as? String == "poll")
    click("Start at Login")
    precondition(menu.item(withTitle: "Start at Login")!.state == .on)
    click("Start at Login")
    precondition(menu.item(withTitle: "Start at Login")!.state == .off)
    let agent = try LoginAgent(executable: Bundle.main.executablePath!, workbench: workbench.path,
                               directory: loginDirectory)
    let conflict = Data("unrelated LaunchAgent".utf8)
    try conflict.write(to: agent.url)
    tray.menuWillOpen(menu)
    precondition(menu.item(withTitle: "Start at Login")!.state == .mixed)
    click("Start at Login")
    let conflictAfterClick = try Data(contentsOf: agent.url)
    precondition(notices.last?.0 == "Could not change login startup" && conflictAfterClick == conflict)
    try manager.removeItem(at: agent.url)
    tray.menuWillOpen(menu)
    precondition(menu.item(withTitle: "Start at Login")!.state == .off)

    func desktop(_ title: String, action: String, target: String, value: String, allowed: Bool = true) throws {
        click(title, inDiagnostics: title != "Open Console" && title != "Open Logs")
        let id = request(action)
        let count = launches.count
        try receive("launch", ["id": id + 1000, "target": target, "value": value])
        precondition(launches.count == count)
        try receive("launch", ["id": id, "target": target, "value": value])
        if launches.count == count + 1 {
            precondition(finishOpen != nil && sent.last?["launched"] == nil)
            let started = ProcessInfo.processInfo.systemUptime
            now += 1.5
            tray.tick()
            precondition(ProcessInfo.processInfo.systemUptime - started <= 1)
            finishOpen?(allowed)
            finishOpen = nil
        }
        precondition(sent.last?["launched"] as? Bool == allowed && launches.count == count + (allowed ? 1 : 0))
        if allowed { precondition((target == "browser" ? launches.last?.absoluteString : launches.last?.path) == value) }
        try receive("launch", ["id": id, "target": target, "value": value])
        precondition(launches.count == count + (allowed ? 1 : 0))
        try receive("reply", ["id": id, "result": allowed ? "done" : "failed", "code": "DISPATCH_FAILED"])
    }

    click("Install Host")
    let install = request("install", revision: sequence)
    click("Install Host")
    precondition(notices.last?.0 == "Busy")
    try snapshot(1)
    click("Workbench", inDiagnostics: true)
    precondition(notices.last?.0 == "Workbench" && notices.last?.1 == workbench.path)
    click("Copy Path", inDiagnostics: true)
    precondition(NSPasteboard.general.string(forType: .string) == workbench.path)
    try desktop("State Directory", action: "state", target: "directory", value: otherWorkbench.path, allowed: false)
    try desktop("State Directory", action: "state", target: "directory", value: workbench.path)
    try receive("reply", ["id": install, "result": "failed", "code": "INSTALL_FAILED"])
    precondition(notices.last?.0 == "Install failed")

    try snapshot(2)
    try desktop("Open Console", action: "openConsole", target: "browser", value: testURL)
    try desktop("Open Console", action: "openConsole", target: "browser",
                value: "http://localhost:1234/a/fixture", allowed: false)
    var count = sent.count
    click("Stop Host")
    click("Restart Host")
    precondition(sent.count == count)
    confirmed = true
    let stop = menu.item(withTitle: "Stop Host")!
    let runningRevision = sequence + 1
    onConfirm = { try! snapshot(2, revision: runningRevision) }
    click("Stop Host")
    onConfirm = nil
    precondition(sent.count == count && notices.last?.0 == "Status changed")
    tray.activate(stop)
    precondition(sent.count == count && notices.last?.0 == "Status changed")
    for (title, action) in [("Stop Host", "stop"), ("Restart Host", "restart")] {
        click(title)
        // The stop reply advances the frame sequence without rendering a new menu.
        let id = request(action, confirmed: true, revision: runningRevision)
        if action == "restart" {
            try receive("reply", ["id": id, "result": "failed", "code": "START_UNCONFIRMED"])
            precondition(notices.last?.0 == "Restart failed")
        } else {
            try receive("reply", ["id": id, "result": "done"])
        }
    }
    try snapshot(4)
    click("Start Host")
    let start = request("start", revision: sequence)
    try receive("reply", ["id": start, "result": "failed", "code": "START_UNCONFIRMED"])
    precondition(notices.last?.0 == "Start failed")
    try snapshot(5)
    try desktop("Open Logs", action: "logs", target: "directory", value: logs.path)
    try desktop("Host Logs", action: "logs", target: "directory", value: logs.path)
    try snapshot(6)
    precondition(submenu().item(withTitle: "State Directory") == nil && submenu().item(withTitle: "Host Logs") == nil)
    try desktop("Tray Diagnostics", action: "diagnostics", target: "directory", value: diagnostics.path + "/", allowed: false)
    try manager.removeItem(at: diagnostics)
    try manager.createSymbolicLink(at: diagnostics, withDestinationURL: logs)
    try desktop("Tray Diagnostics", action: "diagnostics", target: "directory", value: diagnostics.path, allowed: false)
    try manager.removeItem(at: diagnostics)
    try manager.createDirectory(at: diagnostics, withIntermediateDirectories: false)
    try desktop("Tray Diagnostics", action: "diagnostics", target: "directory", value: diagnostics.path)
    try snapshot(6, includeDiagnostics: false)
    count = sent.count
    click("Tray Diagnostics", inDiagnostics: true)
    precondition(notices.last?.0 == "DIAGNOSTICS_UNAVAILABLE" && sent.count == count)
    try snapshot(2)
    let stableRevision = sequence
    let stableImageUpdates = tray.imageUpdates
    let stableMenuRebuilds = tray.menuRebuilds
    for _ in 0..<3 {
        now += 10
        wall += 10
        tray.tick()
        try snapshot(2, revision: stableRevision)
        precondition(menu.items[0].title == "Host: Running · 3 services")
        precondition(tray.imageUpdates == stableImageUpdates)
        precondition(tray.menuRebuilds == stableMenuRebuilds)
    }
    tray.wake()
    precondition(menu.item(withTitle: "Open Console") == nil && menu.items[0].title == "Host: Error · Checking")
    precondition(sent.last?["kind"] as? String == "refresh")
    try snapshot(2)
    click("Open Console")
    let preWake = request("openConsole")
    tray.wake()
    try snapshot(2)
    let launchCount = launches.count
    try receive("launch", ["id": preWake, "target": "browser", "value": testURL])
    precondition(launches.count == launchCount && sent.last?["launched"] as? Bool == false)
    try receive("reply", ["id": preWake, "result": "done"])
    click("Open Console")
    let openConsole = request("openConsole")
    count = sent.count
    click("Quit")
    try receive("launch", ["id": openConsole, "target": "browser", "value": testURL])
    precondition(quits == 1 && sent.count == count)

    func rejects(_ invalid: [String: Any], session: UInt32) throws {
        let probe = try peer(workbench.path, session)
        var frame = invalid
        frame["seq"] = 6
        probe.receiveLine(try JSONSerialization.data(withJSONObject: frame))
        precondition(probe.menu.item(withTitle: "Start Host") == nil &&
                     probe.menu.items[0].title.hasPrefix("Host: Error · Invalid"))
    }
    var invalid = sample(4, scope: workbench.path)
    invalid["v"] = 1
    try rejects(invalid, session: 44)
    invalid["v"] = 2
    invalid["unknown"] = true
    try rejects(invalid, session: 45)
    invalid.removeValue(forKey: "unknown")
    var nodes = invalid["menu"] as! [[String: Any]]
    nodes[1]["action"] = "install"
    invalid["menu"] = nodes
    try rejects(invalid, session: 46)
    nodes[1]["action"] = "start"
    nodes.insert(nodes[1], at: 2)
    invalid["menu"] = nodes
    try rejects(invalid, session: 47)
    let disconnectedTray = Tray()
    disconnectedTray.configureMenu()
    disconnectedTray.replayBridgeDisconnect()
    precondition(disconnectedTray.menu.items[0].title ==
                 "Host: Error · Local client disconnected; reopen IPAB Tray")
    precondition(disconnectedTray.menu.item(withTitle: "Open Console") == nil)
    print("macOS tray: stable 30-second status, no-op AppKit replay, wake fencing, action dispatch and runtime checks passed")
}

@MainActor
private func backpressureReplay(_ fixture: [String: Any], workbench: URL, locks: URL) throws {
    let pipe = Pipe()
    let fd = pipe.fileHandleForWriting.fileDescriptor
    precondition(fcntl(fd, F_SETFL, O_NONBLOCK) == 0)
    let byte = [UInt8](repeating: 0, count: 1)
    while byte.withUnsafeBytes({ Darwin.write(fd, $0.baseAddress, $0.count) }) == 1 {}
    precondition(errno == EAGAIN)

    var now: TimeInterval = 10
    var wall: TimeInterval = 100
    var notices: [String] = []
    let tray = Tray(uptime: { now }, wallTime: { wall }, pipeIn: pipe,
                    present: { title, _ in notices.append(title) },
                    claimInstance: { try WorkbenchInstanceLock.claim($0, session: 41, directory: locks.path) })
    tray.configureMenu()
    func sample(_ sequence: Int, _ time: TimeInterval, _ count: Int) throws {
        var frame = fixture
        var menu = fixture["menu"] as! [[String: Any]]
        menu[0]["text"] = "Host: Running · \(count) services"
        frame["menu"] = menu
        frame["seq"] = sequence
        frame["sampledAt"] = Int(time * 1000)
        frame["scopeLabel"] = workbench.path
        frame["scopeDirectory"] = workbench.path
        frame.removeValue(forKey: "diagnosticDirectory")
        tray.receiveLine(try JSONSerialization.data(withJSONObject: frame))
    }
    try sample(1, wall, 4)
    wall += 1
    now += 1
    let start = ProcessInfo.processInfo.systemUptime
    tray.wake()
    tray.menuWillOpen(tray.menu)
    precondition(tray.menu.items[0].title == "Host: Error · Checking")
    try sample(2, wall - 1, 99)
    precondition(tray.menu.items[0].title == "Host: Error · Checking")
    precondition(ProcessInfo.processInfo.systemUptime - start <= 1)

    wall += 6
    now += 6
    tray.tick()
    precondition(tray.menu.items[0].title == "Host: Error · Checking")
    precondition(tray.menu.item(withTitle: "Open Console") == nil)
    precondition(byte.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, $0.count) } == -1 && errno == EAGAIN)
    _ = try pipe.fileHandleForReading.read(upToCount: 1)
    try sample(3, wall, 8)
    try sample(4, wall - 1, 99)
    precondition(tray.menu.items[0].title == "Host: Running · 8 services")
    while byte.withUnsafeBytes({ Darwin.write(fd, $0.baseAddress, $0.count) }) == 1 {}
    precondition(errno == EAGAIN)
    let console = tray.menu.item(withTitle: "Open Console")!
    tray.activate(console)
    tray.activate(console)
    precondition(notices == Array(repeating: "Local client busy; action not sent", count: 2))
    let quit = ProcessInfo.processInfo.systemUptime
    tray.applicationWillTerminate(Notification(name: NSApplication.willTerminateNotification))
    precondition(ProcessInfo.processInfo.systemUptime - quit <= 1)
    print("macOS full pipe: native menu callback <= 1 s; stale wake snapshot discarded; fresh probe recovers")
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
