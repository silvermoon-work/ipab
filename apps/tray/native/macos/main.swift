import AppKit
import Darwin

private let actions: [(String, String)] = [
    ("openConsole", "Open System Console"),
    ("start", "Start Host"),
    ("stop", "Stop Host"),
    ("restart", "Restart Host"),
    ("state", "Open state directory"),
    ("logs", "Open Host logs")
]

private struct Snapshot: Decodable {
    let revision: Int
    let sampledAt: Double
    let scopeLabel: String
    let scopeDirectory: String?
    let host: String
    let kernel: String
    let running: Int?
    let allowed: [String]
    let reason: String?
}

private struct Frame: Decodable {
    let v: Int
    let seq: Int
    let kind: String
    let id: Int?
    let target: String?
    let value: String?
    let result: String?
    let code: String?
}

private struct Pending {
    let id: Int
    let action: String
    let deadline: TimeInterval
    var launched = false
}

private enum BridgeError: Error {
    case installation, frame
}

@MainActor
final class Tray: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private var statusItem: NSStatusItem?
    let menu = NSMenu()
    private let labels = (1...5).map { _ in NSMenuItem() }
    private var items: [String: NSMenuItem] = [:]
    private let pipeIn = Pipe()
    private let pipeOut = Pipe()
    private let bridge = Process()
    private let login = NSMenuItem(title: "Start IPAB Tray at login", action: nil, keyEquivalent: "")
    private var timer: Timer?
    private var received = 0
    private var seq = 0
    private var request = 0
    private var revision = 0
    private var pending: Pending?
    private var scope: String?
    private var canonicalScope: String?
    private var loginAgent: LoginAgent?
    private var allowed: Set<String> = []
    private var validUntil: TimeInterval = 0
    private var disconnected = false
    private var confirming = false
    private let uptime: () -> TimeInterval
    private let wallTime: () -> TimeInterval
    private let open: @MainActor (URL) -> Bool
    private let write: ((Data) throws -> Void)?
    private let confirm: ((String, String) -> Bool)?
    private let loginDirectory: URL

    init(uptime: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
         wallTime: @escaping () -> TimeInterval = { Date().timeIntervalSince1970 },
         open: @escaping @MainActor (URL) -> Bool = { NSWorkspace.shared.open($0) },
         write: ((Data) throws -> Void)? = nil,
         confirm: ((String, String) -> Bool)? = nil,
         loginDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/LaunchAgents", isDirectory: true)) {
        self.uptime = uptime
        self.wallTime = wallTime
        self.open = open
        self.write = write
        self.confirm = confirm
        self.loginDirectory = loginDirectory
        super.init()
    }

    func configureMenu() {
        menu.autoenablesItems = false
        menu.delegate = self
        for label in labels {
            label.isEnabled = false
            menu.addItem(label)
        }
        labels[0].title = "Workbench"
        menu.addItem(.separator())
        for (name, title) in actions {
            let item = NSMenuItem(title: title, action: #selector(activate(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = name
            items[name] = item
            menu.addItem(item)
        }
        menu.addItem(.separator())
        login.target = self
        login.action = #selector(toggleLogin)
        login.isEnabled = false
        menu.addItem(login)
        let quit = NSMenuItem(title: "Exit IPAB Tray", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "")
        quit.target = NSApp
        menu.addItem(quit)
        statusItem?.menu = menu
        status("checking", "unknown", nil, "Waiting for local IPC")
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        configureMenu()
        do {
            try startBridge()
        } catch {
            disconnect("Could not start the local client; check the tray installation")
            return
        }
        let tick = Timer(timeInterval: 0.5, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.tick() }
        }
        let modes: [RunLoop.Mode] = [.common, .eventTracking]
        for mode in modes {
            RunLoop.main.add(tick, forMode: mode)
        }
        timer = tick
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(wake), name: NSWorkspace.didWakeNotification, object: nil)
    }

    func applicationWillTerminate(_ notification: Notification) {
        NSWorkspace.shared.notificationCenter.removeObserver(self)
        timer?.invalidate()
        if !disconnected {
            do { try pipeIn.fileHandleForWriting.close() }
            catch { NSLog("IPAB Tray: could not close local client input") }
        }
    }

    private func startBridge() throws {
        let args = Array(CommandLine.arguments.dropFirst())
        guard args.isEmpty || (args.count == 2 && args[0] == "--state-dir"),
              let root = Bundle.main.resourceURL else { throw BridgeError.installation }
        let configuration = root.appendingPathComponent("node-path.txt")
        let node = try String(contentsOf: configuration, encoding: .utf8)
            .trimmingCharacters(in: .newlines)
        let script = root.appendingPathComponent("dist/bridge.js")
        guard node.hasPrefix("/"), FileManager.default.isExecutableFile(atPath: node),
              FileManager.default.isReadableFile(atPath: script.path) else { throw BridgeError.installation }
        bridge.executableURL = URL(fileURLWithPath: node)
        bridge.arguments = [script.path] + args
        bridge.currentDirectoryURL = root
        bridge.environment = ProcessInfo.processInfo.environment.filter { !$0.key.hasPrefix("NODE_") }
        bridge.standardInput = pipeIn
        bridge.standardOutput = pipeOut
        bridge.standardError = FileHandle.nullDevice
        try bridge.run()
        let output = pipeOut.fileHandleForReading
        let ui = RunLoop.main
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            defer {
                ui.perform(inModes: [.common, .eventTracking]) { [weak self] in
                    MainActor.assumeIsolated {
                        self?.disconnect("Local client disconnected; reopen IPAB Tray")
                    }
                }
            }
            do {
                var line = Data()
                while let data = try output.read(upToCount: 4096), !data.isEmpty {
                    for byte in data {
                        if byte != 10 {
                            guard line.count < 65536 else { throw BridgeError.frame }
                            line.append(byte)
                            continue
                        }
                        let message = line
                        let consumed = DispatchSemaphore(value: 0)
                        ui.perform(inModes: [.common, .eventTracking]) { [weak self] in
                            defer { consumed.signal() }
                            MainActor.assumeIsolated { self?.receiveLine(message) }
                        }
                        consumed.wait()
                        line.removeAll(keepingCapacity: true)
                    }
                }
            } catch {
                // The disconnect message must not include the malformed frame.
                NSLog("IPAB Tray: invalid or interrupted local client stream")
            }
        }
    }

    @objc func activate(_ item: NSMenuItem) {
        guard let action = item.representedObject as? String, !confirming, pending == nil, allowed.contains(action),
              uptime() < validUntil else { return }
        let observedRevision = revision
        let confirmed = action == "stop" || action == "restart"
        if confirmed {
            confirming = true
            let scope = canonicalScope ?? ""
            let accepted = confirm?(item.title, scope) ?? confirmControl(item.title, scope)
            confirming = false
            guard accepted else { return }
            guard !disconnected, observedRevision == revision, allowed.contains(action), uptime() < validUntil else {
                labels[4].title = "Managed Host changed; review its status and retry"
                return
            }

            private func confirmControl(_ title: String, _ scope: String) -> Bool {
                let alert = NSAlert()
                alert.alertStyle = .warning
                alert.messageText = title + "?"
                alert.informativeText = "Workbench: \(scope)\n\nThis interrupts sessions and running services."
                alert.addButton(withTitle: "Cancel")
                alert.addButton(withTitle: title).keyEquivalent = ""
                return alert.runModal() == .alertSecondButtonReturn
            }
        }
        request += 1
        pending = Pending(id: request, action: action,
                          deadline: uptime() + (controlSeconds(action) ?? (action == "openConsole" ? 10 : 5)))
        labels[4].title = "Working…"
        enableActions()
        send(["kind": "request", "id": request, "revision": observedRevision, "action": action, "confirmed": confirmed])
    }

    private func controlSeconds(_ action: String) -> TimeInterval? {
        ["start": 60, "stop": 30, "restart": 90][action]
    }

    private func send(_ message: [String: Any]) {
        guard !disconnected else { return }
        seq += 1
        var frame = message
        frame["v"] = 1
        frame["seq"] = seq
        do {
            var data = try JSONSerialization.data(withJSONObject: frame)
            data.append(10)
            if let write {
                try write(data)
            } else {
                try pipeIn.fileHandleForWriting.write(contentsOf: data)
            }
        } catch {
            disconnect("Local client disconnected; reopen IPAB Tray")
        }
    }

    func receiveLine(_ line: Data) {
        do {
            guard line.count <= 65536 else { throw BridgeError.frame }
            let decoder = JSONDecoder()
            let frame = try decoder.decode(Frame.self, from: line)
            let snapshot = frame.kind == "snapshot" ? try decoder.decode(Snapshot.self, from: line) : nil
            receive(frame, snapshot)
        } catch {
            disconnect("Invalid local client protocol")
        }
    }

    private func receive(_ frame: Frame, _ snapshot: Snapshot?) {
        guard !disconnected else { return }
        guard frame.v == 1, frame.seq > 0 else {
            disconnect("Invalid local client protocol")
            return
        }
        guard frame.seq > received else { return }
        received = frame.seq
        if let snapshot {
            guard snapshot.revision > 0, (scope == nil || scope == snapshot.scopeLabel),
                  ["online", "checking", "fault", "off", "starting", "recovering", "stopping"].contains(snapshot.host),
                  ["healthy", "unhealthy", "unknown"].contains(snapshot.kernel),
                  (snapshot.running ?? 0) >= 0,
                  snapshot.allowed.allSatisfy({ items[$0] != nil }) else {
                disconnect("Invalid local client snapshot")
                return
            }
            let age = wallTime() - snapshot.sampledAt / 1000
            guard age >= 0, age < 7 else { return }
            validUntil = uptime() + 7 - age
            scope = snapshot.scopeLabel
            if let directory = snapshot.scopeDirectory {
                guard directory.hasPrefix("/"), canonicalScope == nil || canonicalScope == directory else {
                    disconnect("Workbench identity changed; reopen IPAB Tray")
                    return
                }
                canonicalScope = directory
                if loginAgent == nil, let executable = Bundle.main.executablePath {
                    do {
                        loginAgent = try LoginAgent(executable: executable, workbench: directory,
                            directory: loginDirectory)
                    } catch {
                        labels[4].title = "Invalid LaunchAgent configuration"
                    }
                }
            } else {
                loginAgent = nil
            }
            revision = snapshot.revision
            labels[0].title = "Workbench: " + snapshot.scopeLabel
            allowed = Set(snapshot.allowed)
            status(snapshot.host, snapshot.kernel, snapshot.running,
                   pending != nil ? "Working…" : snapshot.reason == "MANAGED_UNAVAILABLE" ?
                   "Check Host registration with ipab host service-status" : snapshot.reason == nil ? "" :
                   "Check state and permissions with ipab host status --json")
            refreshLogin()
            return
        }
        guard let id = frame.id, id > 0 else {
            disconnect("Invalid local client protocol")
            return
        }
        switch frame.kind {
        case "reply":
            guard let result = frame.result, ["done", "denied", "busy", "timeout", "failed"].contains(result) else {
                disconnect("Invalid local client reply")
                return
            }
        case "launch":
            guard let target = frame.target, ["browser", "directory"].contains(target), frame.value != nil else {
                disconnect("Invalid local client launch")
                return
            }
        default:
            disconnect("Invalid local client protocol")
            return
        }
        guard var pending, pending.id == id, uptime() < pending.deadline else { return }
        if frame.kind == "reply" {
            self.pending = nil
            switch frame.code {
            case "TRUST_DENIED": labels[4].title = "Check System Console trust for this workbench"
            case "CONSOLE_NOT_INSTALLED": labels[4].title = "Install a compatible System Console"
            case "LOGS_UNAVAILABLE": labels[4].title = "No accessible logs; check System Console or CLI"
            case "DISPATCH_FAILED": labels[4].title = "Check the default browser or file manager"
            case "MANAGED_CONFLICT": labels[4].title = "Managed Host changed; review its status and retry"
            case "MANAGED_FAILED", "START_UNCONFIRMED", "STOP_UNCONFIRMED":
                labels[4].title = "Managed action not confirmed; check ipab host service-status"
            default: labels[4].title = frame.result == "done" ?
                (controlSeconds(pending.action) == nil ? "Handed off to the default application" : "Managed Host action completed") :
                "Action unavailable; check ipab host status --json"
            }
            enableActions()
        } else if !pending.launched && controlSeconds(pending.action) == nil {
            pending.launched = true
            self.pending = pending
            let url = launchURL(action: pending.action, target: frame.target, value: frame.value)
            let launched = url.map { open($0) } ?? false
            send(["kind": "ack", "id": pending.id, "launched": launched])
        }
    }

    private func launchURL(action: String, target: String?, value: String?) -> URL? {
        guard let value else { return nil }
        if action == "openConsole" {
            let pattern = #"\Ahttp://127\.0\.0\.1:[1-9][0-9]{0,4}/a/(?!\.{1,2}#)(?:[A-Za-z0-9_.!~*'()-]|%[0-9A-F]{2})+#v1\.[A-Za-z0-9_-]{43}\z"#
            guard target == "browser", value.range(of: pattern, options: .regularExpression) != nil,
                  let url = URL(string: value), let port = url.port, port <= 65535 else { return nil }
            return url
        }
        guard target == "directory", value.hasPrefix("/"), let scope = canonicalScope,
              FileManager.default.isReadableFile(atPath: value) else { return nil }
        let expected = URL(fileURLWithPath: scope, isDirectory: true)
        guard expected.resolvingSymlinksInPath().path == expected.path else { return nil }
        let location = action == "logs" ? expected.appendingPathComponent("logs", isDirectory: true) : expected
        let selected = URL(fileURLWithPath: value, isDirectory: true)
        var isDirectory: ObjCBool = false
        return selected.path == location.path && selected.resolvingSymlinksInPath().path == location.path &&
            FileManager.default.fileExists(atPath: selected.path, isDirectory: &isDirectory) && isDirectory.boolValue
            ? selected : nil
    }

    private func enableActions() {
        for (action, item) in items {
            item.isEnabled = pending == nil && allowed.contains(action)
        }
    }

    func menuWillOpen(_ menu: NSMenu) {
        refreshLogin()
    }

    @objc private func toggleLogin() {
        refreshLogin(toggle: true)
    }

    private func refreshLogin(toggle: Bool = false) {
        login.title = "Start IPAB Tray at login"
        login.state = .off
        login.isEnabled = false
        guard !disconnected, uptime() < validUntil, let loginAgent else { return }
        do {
            let enabled = toggle ? try loginAgent.toggle() : try loginAgent.enabled()
            login.state = enabled ? .on : .off
            login.isEnabled = true
        } catch {
            login.title += " (check LaunchAgents folder)"
        }
    }

    private func status(_ host: String, _ kernel: String, _ running: Int?, _ detail: String) {
        labels[1].title = "Host: " + (host == "off" ? "Not running" : host.capitalized)
        labels[2].title = "Kernel: " + kernel.capitalized
        labels[3].title = "Running services: " + (running.map { String($0) } ?? "Unknown")
        labels[4].title = detail
        let symbol = ["online": "checkmark.circle", "fault": "exclamationmark.triangle",
                      "off": "stop.circle", "checking": "questionmark.circle", "stopping": "clock",
                      "starting": "clock", "recovering": "clock"][host] ?? "questionmark.circle"
        statusItem?.button?.image = NSImage(systemSymbolName: symbol, accessibilityDescription: labels[1].title)
        statusItem?.button?.toolTip = "IPAB " + labels[1].title
        enableActions()
    }

    func tick() {
        let now = uptime()
        if validUntil != 0 && now >= validUntil {
            validUntil = 0
            allowed.removeAll()
            status("fault", "unknown", nil, "Local status expired")
            refreshLogin()
        }
        if let pending, now >= pending.deadline {
            self.pending = nil
            labels[4].title = "Action timed out"
            enableActions()
        }
    }

    @objc func wake() {
        validUntil = 0
        allowed.removeAll()
        if !disconnected {
            status("checking", "unknown", nil, "Refreshing local IPC")
            refreshLogin()
            send(["kind": "refresh"])
        }
    }

    private func disconnect(_ message: String) {
        guard !disconnected else { return }
        disconnected = true
        timer?.invalidate()
        allowed.removeAll()
        pending = nil
        status("fault", "unknown", nil, message)
        refreshLogin()
        do { try pipeIn.fileHandleForWriting.close() }
        catch { NSLog("IPAB Tray: could not close local client input") }
    }
}

#if TRAY_REPLAY
try MainActor.assumeIsolated { try runTrayReplay() }
#else
MainActor.assumeIsolated {
    let application = NSApplication.shared
    let tray = Tray()
    signal(SIGPIPE, SIG_IGN)
    application.delegate = tray
    application.setActivationPolicy(.accessory)
    withExtendedLifetime(tray) { application.run() }
}
#endif
