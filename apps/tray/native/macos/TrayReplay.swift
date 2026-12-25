import AppKit

@MainActor
func runTrayReplay() throws {
    _ = NSApplication.shared
    let manager = FileManager.default
    let root = manager.temporaryDirectory.resolvingSymlinksInPath()
        .appendingPathComponent("ipab-tray-replay-" + UUID().uuidString)
    try manager.createDirectory(at: root, withIntermediateDirectories: false)
    defer { try? manager.removeItem(at: root) }
    let logs = root.appendingPathComponent("logs")
    try manager.createDirectory(at: logs, withIntermediateDirectories: false)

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
    }, loginDirectory: root.appendingPathComponent("LaunchAgents"))
    tray.configureMenu()
    let menu = tray.menu
    let console = menu.item(withTitle: "Open System Console")!
    let logItem = menu.item(withTitle: "Open Host logs")!
    let testURL = "http://127.0.0.1:1234/a/fixture#v1." + String(repeating: "A", count: 43)

    func receive(_ seq: Int, _ kind: String, _ extra: [String: Any]) throws {
        var frame = extra
        frame["kind"] = kind
        frame["seq"] = seq
        frame["v"] = 1
        tray.receiveLine(try JSONSerialization.data(withJSONObject: frame))
    }

    func snapshot(_ seq: Int, running: Int?, allowed: [String]) throws {
        try receive(seq, "snapshot", [
            "revision": 1, "sampledAt": wall * 1000, "scopeLabel": root.path,
            "scopeDirectory": root.path, "host": "online", "kernel": "healthy",
            "running": running.map { $0 as Any } ?? NSNull(), "allowed": allowed
        ])
    }

    precondition(!console.isEnabled)
    try snapshot(1, running: 0, allowed: ["openConsole", "logs"])
    precondition(console.isEnabled && menu.items[3].title == "Running services: 0")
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
    precondition(console.isEnabled && menu.items[4].title.contains("default browser"))

    tray.activate(console)
    try receive(7, "launch", ["id": 2, "target": "browser", "value": "http://localhost:1234/a/fixture"])
    precondition(launches.count == 1 && sent.last?["launched"] as? Bool == false)
    try receive(8, "reply", ["id": 2, "result": "failed", "code": "DISPATCH_FAILED"])

    acceptsDispatch = true
    tray.activate(logItem)
    try receive(9, "launch", ["id": 3, "target": "directory", "value": logs.path])
    precondition(launches.last?.path == logs.path && sent.last?["launched"] as? Bool == true)
    try receive(10, "reply", ["id": 3, "result": "done"])
    precondition(menu.items[4].title.contains("Handed off"))
    now += 7
    tray.tick()
    precondition(!console.isEnabled && menu.items[1].title == "Host: Fault")
    precondition(menu.items[3].title == "Running services: Unknown")
    wall += 7
    try snapshot(11, running: nil, allowed: ["openConsole"])
    precondition(console.isEnabled && !logItem.isEnabled)
    tray.wake()
    precondition(!console.isEnabled && menu.items[1].title == "Host: Checking")
    precondition(sent.last?["kind"] as? String == "refresh")
    try snapshot(12, running: 1, allowed: ["openConsole"])
    try receive(13, "reply", ["id": 3, "result": "unexpected"])
    precondition(!console.isEnabled && menu.items[4].title == "Invalid local client reply")
    let control = Tray(uptime: { now }, wallTime: { wall }, write: { data in
        guard let message = try JSONSerialization.jsonObject(with: Data(data.dropLast())) as? [String: Any] else {
            preconditionFailure("Not an object")
        }
        sent.append(message)
    }, confirm: { action, scope in
        precondition(action == "Stop Host" && scope == root.path)
        return confirmsStop
    }, loginDirectory: root.appendingPathComponent("LaunchAgents"))
    control.configureMenu()
    func controlSnapshot(_ sequence: Int, host: String, allowed: [String]) throws {
        control.receiveLine(try JSONSerialization.data(withJSONObject: [
            "v": 1, "seq": sequence, "kind": "snapshot", "revision": sequence, "sampledAt": wall * 1000,
            "scopeLabel": root.path, "scopeDirectory": root.path, "host": host, "kernel": "unknown",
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
    try controlSnapshot(2, host: "off", allowed: ["start"])
    precondition(control.menu.items[1].title == "Host: Not running")
    print("macOS tray: snapshot, action, native handoff boundary, reply, stale-state and wake replay passed")
}
