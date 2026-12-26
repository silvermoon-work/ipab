import AppKit
import CryptoKit
import Darwin
import Security

private let actions: [(String, String)] = [
    ("openConsole", "Open System Console"),
    ("start", "Start Host"),
    ("stop", "Stop Host"),
    ("restart", "Restart Host"),
    ("state", "Open state directory"),
    ("logs", "Open Host logs"),
    ("diagnostics", "Open Tray diagnostics")
]

private struct Snapshot: Decodable {
    let revision: Int
    let sampledAt: Double
    let scopeLabel: String
    let scopeDirectory: String?
    let diagnosticDirectory: String?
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
    let diagnosticDirectory: String?
    var launched = false
}

private enum BridgeError: Error {
    case frame
}

enum TrayStartupError: Error, Equatable {
    case unsafeArtifact, unsafeNode, configuration, nodeVersion, nodeProbe, instanceLock

    var message: String {
        switch self {
        case .unsafeArtifact:
            return "Unsafe tray installation: check bundle ownership, permissions, and symbolic links"
        case .unsafeNode:
            return "Unsafe Node executable: check its path, ownership, and permissions"
        case .configuration:
            return "Invalid tray client or Node configuration; rebuild or reinstall IPAB Tray"
        case .nodeVersion:
            return "Node version does not match the tray build; reinstall with the exact build version"
        case .nodeProbe:
            return "Could not verify the installed Node version within the startup limit"
        case .instanceLock:
            return "Could not secure the workbench lock in this GUI session; reopen IPAB Tray"
        }
    }
}

private func absolutePath(_ path: String) -> Bool {
    path.hasPrefix("/") && !path.utf8.contains(where: { $0 < 32 || $0 == 127 })
}

private func samePath(_ lhs: String, _ rhs: String) -> Bool {
    lhs.utf8.elementsEqual(rhs.utf8)
}

private func realDirectory(_ path: String) -> Bool {
    guard absolutePath(path), let resolved = realpath(path, nil) else { return false }
    defer { free(resolved) }
    var isDirectory: ObjCBool = false
    return String(validatingUTF8: resolved).map { samePath(path, $0) } == true &&
        FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory) &&
        isDirectory.boolValue && access(path, R_OK | X_OK) == 0
}

final class WorkbenchInstanceLock {
    private let descriptor: Int32

    private init(_ descriptor: Int32) {
        self.descriptor = descriptor
    }

    deinit {
        close(descriptor)
    }

    static func claim(_ workbench: String) throws -> WorkbenchInstanceLock? {
        var session: SecuritySessionId = 0
        var attributes: SessionAttributeBits = []
        guard SessionGetInfo(callerSecuritySession, &session, &attributes) == errSecSuccess,
              attributes.contains(.sessionHasGraphicAccess) else { throw TrayStartupError.instanceLock }
        let size = confstr(_CS_DARWIN_USER_TEMP_DIR, nil, 0)
        guard size > 0 else { throw TrayStartupError.instanceLock }
        var buffer = [CChar](repeating: 0, count: size)
        guard confstr(_CS_DARWIN_USER_TEMP_DIR, &buffer, size) == size,
              let resolved = realpath(String(cString: buffer), nil) else { throw TrayStartupError.instanceLock }
        defer { free(resolved) }
        return try claim(workbench, session: session, directory: String(cString: resolved))
    }

    static func claim(_ workbench: String, session: UInt32, directory: String) throws -> WorkbenchInstanceLock? {
        guard realDirectory(workbench), realDirectory(directory) else { throw TrayStartupError.instanceLock }
        var info = stat()
        guard lstat(directory, &info) == 0, info.st_uid == geteuid(), info.st_mode & 0o077 == 0 else {
            throw TrayStartupError.instanceLock
        }
        let hash = SHA256.hash(data: Data(workbench.utf8)).map { String(format: "%02x", $0) }.joined()
        let path = directory + "/ipab-tray-\(session)-\(hash).lock"
        let fd = Darwin.open(path, O_RDWR | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw TrayStartupError.instanceLock }
        guard fstat(fd, &info) == 0, info.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG),
              info.st_uid == geteuid(), info.st_mode & 0o077 == 0, info.st_nlink == 1 else {
            close(fd)
            throw TrayStartupError.instanceLock
        }
        guard flock(fd, LOCK_EX | LOCK_NB) == 0 else {
            let busy = errno == EWOULDBLOCK
            close(fd)
            if busy { return nil }
            throw TrayStartupError.instanceLock
        }
        // Leave the file in place so contenders always lock the same inode.
        return WorkbenchInstanceLock(fd)
    }
}

struct TrayRuntime {
    let node: URL
    let script: URL
    let resources: URL
    let environment: [String: String]

    init(bundle: URL, environment: [String: String], probeSeconds: TimeInterval = 2) throws {
        let root = bundle.path
        guard root.hasSuffix(".app") else { throw TrayStartupError.unsafeArtifact }
        try Self.checkAncestors(root, directory: true, error: .unsafeArtifact)
        try Self.checkTree(root)
        resources = bundle.appendingPathComponent("Contents/Resources", isDirectory: true)
        let path = try Self.readConfig(resources.appendingPathComponent("node-path.txt"), limit: 4096)
        let expected = try Self.readConfig(resources.appendingPathComponent("node-version.txt"), limit: 128)
        guard expected.range(of: #"\Av[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?\z"#,
                             options: .regularExpression) != nil else { throw TrayStartupError.configuration }
        try Self.checkAncestors(path, directory: false, error: .unsafeNode)
        guard access(path, X_OK) == 0 else { throw TrayStartupError.unsafeNode }
        node = URL(fileURLWithPath: path)
        script = resources.appendingPathComponent("dist/bridge.js")
        try Self.checkItem(script.path, directory: false, error: .configuration)
        guard access(script.path, R_OK) == 0 else { throw TrayStartupError.configuration }
        self.environment = environment.filter { !$0.key.hasPrefix("NODE_") && !$0.key.hasPrefix("DYLD_") }
        try Self.verifyVersion(node, expected: expected, resources: resources,
                               environment: self.environment, seconds: probeSeconds)
    }

    private static func readConfig(_ url: URL, limit: Int) throws -> String {
        do {
            try checkItem(url.path, directory: false, error: .configuration)
            let file = try FileHandle(forReadingFrom: url)
            defer { try? file.close() }
            guard var data = try file.read(upToCount: limit + 1), data.count <= limit else {
                throw TrayStartupError.configuration
            }
            if data.last == 10 { data.removeLast() }
            guard !data.isEmpty, !data.contains(where: { $0 < 32 || $0 == 127 }),
                  let value = String(data: data, encoding: .utf8) else { throw TrayStartupError.configuration }
            return value
        } catch {
            throw TrayStartupError.configuration
        }
    }

    private static func checkAncestors(_ path: String, directory: Bool, error: TrayStartupError) throws {
        guard absolutePath(path), path != "/" else { throw error }
        let parts = path.dropFirst().split(separator: "/", omittingEmptySubsequences: false)
        guard parts.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." }) else { throw error }
        try checkItem("/", directory: true, error: error)
        var current = ""
        for (index, component) in parts.enumerated() {
            current += "/\(component)"
            try checkItem(current, directory: directory || index < parts.count - 1, error: error)
        }
    }

    @discardableResult
    private static func checkItem(_ path: String, directory: Bool? = nil, error: TrayStartupError) throws -> Bool {
        var info = stat()
        guard lstat(path, &info) == 0, info.st_uid == 0 || info.st_uid == geteuid(),
              info.st_mode & 0o022 == 0 else { throw error }
        let type = info.st_mode & mode_t(S_IFMT)
        guard type == mode_t(S_IFDIR) || type == mode_t(S_IFREG) else { throw error }
        guard noWriteGrant(path) else { throw error }
        let isDirectory = type == mode_t(S_IFDIR)
        guard directory.map({ $0 == isDirectory }) != false else { throw error }
        return isDirectory
    }

    private static func noWriteGrant(_ path: String) -> Bool {
        guard let acl = acl_get_file(path, ACL_TYPE_EXTENDED) else { return errno == ENOENT }
        defer { acl_free(UnsafeMutableRawPointer(acl)) }
        guard acl_valid(acl) == 0 else { return false }
        var entry: acl_entry_t?
        var index = ACL_FIRST_ENTRY
        let writes = [ACL_WRITE_DATA, ACL_APPEND_DATA, ACL_DELETE, ACL_DELETE_CHILD,
                      ACL_WRITE_ATTRIBUTES, ACL_WRITE_EXTATTRIBUTES, ACL_WRITE_SECURITY, ACL_CHANGE_OWNER]
        while acl_get_entry(acl, Int32(index.rawValue), &entry) == 0 {
            index = ACL_NEXT_ENTRY
            var tag = ACL_UNDEFINED_TAG
            guard let entry, acl_get_tag_type(entry, &tag) == 0 else { return false }
            if tag == ACL_EXTENDED_DENY { continue }
            var permissions: acl_permset_t?
            guard tag == ACL_EXTENDED_ALLOW, acl_get_permset(entry, &permissions) == 0,
                  let permissions, writes.allSatisfy({ acl_get_perm_np(permissions, $0) == 0 }) else {
                return false
            }
        }
        return errno == EINVAL
    }

    private static func checkTree(_ root: String) throws {
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: root) else {
            throw TrayStartupError.unsafeArtifact
        }
        for name in names {
            let path = root + "/" + name
            if try checkItem(path, error: .unsafeArtifact) {
                try checkTree(path)
            }
        }
    }

    private static func verifyVersion(_ node: URL, expected: String, resources: URL,
                                      environment: [String: String], seconds: TimeInterval) throws {
        let process = Process()
        let pipe = Pipe()
        let output = pipe.fileHandleForReading.fileDescriptor
        guard fcntl(output, F_SETFL, O_NONBLOCK) != -1 else { throw TrayStartupError.nodeProbe }
        process.executableURL = node
        process.arguments = ["--version"]
        process.currentDirectoryURL = resources
        process.environment = environment
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        let deadline = ProcessInfo.processInfo.systemUptime + seconds
        do { try process.run() } catch { throw TrayStartupError.nodeProbe }
        defer {
            if process.isRunning { kill(process.processIdentifier, SIGKILL) }
        }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 256)
        var eof = false
        while ProcessInfo.processInfo.systemUptime < deadline {
            if !eof {
                let count = buffer.withUnsafeMutableBytes { Darwin.read(output, $0.baseAddress, $0.count) }
                if count > 0 {
                    data.append(contentsOf: buffer.prefix(count))
                    guard data.count <= 256 else { throw TrayStartupError.nodeVersion }
                } else if count == 0 {
                    eof = true
                } else if errno != EAGAIN && errno != EINTR {
                    throw TrayStartupError.nodeProbe
                }
            }
            if eof && !process.isRunning {
                guard process.terminationStatus == 0, data == Data((expected + "\n").utf8) else {
                    throw TrayStartupError.nodeVersion
                }
                return
            }
            Thread.sleep(forTimeInterval: 0.01)
        }
        throw TrayStartupError.nodeProbe
    }
}

@MainActor
final class Tray: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private var statusItem: NSStatusItem?
    let menu = NSMenu()
    private let labels = (1...6).map { _ in NSMenuItem() }
    private var items: [String: NSMenuItem] = [:]
    private let pipeIn: Pipe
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
    private var diagnosticDirectory: String?
    private var instanceLock: WorkbenchInstanceLock?
    private var loginAgent: LoginAgent?
    private var allowed: Set<String> = []
    private var validUntil: TimeInterval = 0
    private var sampleFloor: TimeInterval = 0
    private var disconnected = false
    private var confirming = false
    private let uptime: () -> TimeInterval
    private let wallTime: () -> TimeInterval
    private let open: @MainActor (URL) -> Bool
    private let write: ((Data) throws -> Void)?
    private let confirm: ((String, String) -> Bool)?
    private let loginDirectory: URL
    private let claimInstance: (String) throws -> WorkbenchInstanceLock?
    private let onDuplicate: ((String) -> Void)?

    init(uptime: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
         wallTime: @escaping () -> TimeInterval = { Date().timeIntervalSince1970 },
         open: @escaping @MainActor (URL) -> Bool = { NSWorkspace.shared.open($0) },
         write: ((Data) throws -> Void)? = nil,
         pipeIn: Pipe = Pipe(),
         confirm: ((String, String) -> Bool)? = nil,
         loginDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/LaunchAgents", isDirectory: true),
         claimInstance: @escaping (String) throws -> WorkbenchInstanceLock? = WorkbenchInstanceLock.claim,
         onDuplicate: ((String) -> Void)? = nil) {
        self.uptime = uptime
        self.wallTime = wallTime
        self.open = open
        self.write = write
        self.pipeIn = pipeIn
        self.confirm = confirm
        self.loginDirectory = loginDirectory
        self.claimInstance = claimInstance
        self.onDuplicate = onDuplicate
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
        labels[5].isHidden = true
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
            disconnect((error as? TrayStartupError)?.message ??
                       "Could not start the local client; check the tray installation")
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
        validUntil = uptime() + 7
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
        guard args.isEmpty || (args.count == 2 && args[0] == "--state-dir") else {
            throw TrayStartupError.configuration
        }
        let runtime = try TrayRuntime(bundle: Bundle.main.bundleURL, environment: ProcessInfo.processInfo.environment)
        bridge.executableURL = runtime.node
        bridge.arguments = [runtime.script.path] + args
        bridge.currentDirectoryURL = runtime.resources
        bridge.environment = runtime.environment
        bridge.standardInput = pipeIn
        bridge.standardOutput = pipeOut
        bridge.standardError = FileHandle.nullDevice
        let input = pipeIn.fileHandleForWriting.fileDescriptor
        guard fcntl(input, F_SETFL, O_NONBLOCK) != -1 else { throw BridgeError.frame }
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
                actionStatus("Managed Host changed; review its status and retry")
                return
            }
        }
        request += 1
        pending = Pending(id: request, action: action,
                          deadline: uptime() + (controlSeconds(action) ?? (action == "openConsole" ? 10 : 5)),
                          diagnosticDirectory: action == "diagnostics" ? diagnosticDirectory : nil)
        actionStatus("Working…")
        enableActions()
        let validBefore = Int((wallTime() + max(0, validUntil - uptime())) * 1000)
        send(["kind": "request", "id": request, "revision": observedRevision,
              "action": action, "confirmed": confirmed, "validBefore": validBefore])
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

    private func refuseDuplicate(_ directory: String) {
        disconnect("IPAB Tray is already running for this workbench")
        if let onDuplicate {
            onDuplicate(directory)
            return
        }
        let alert = NSAlert()
        alert.messageText = "IPAB Tray is already running"
        alert.informativeText = "Workbench: \(directory)"
        alert.addButton(withTitle: "OK")
        alert.runModal()
        NSApp.terminate(nil)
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
                // Short frames fit in PIPE_BUF: the nonblocking write is all or nothing.
                guard data.count <= 512 else { throw BridgeError.frame }
                let fd = pipeIn.fileHandleForWriting.fileDescriptor
                let count = data.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, $0.count) }
                if count == -1 && errno == EAGAIN {
                    let kind = message["kind"] as? String
                    if kind != "refresh" {
                        pending = nil
                        actionStatus(kind == "request" ? "Local client busy; action not sent" :
                                        "Handoff not confirmed; local client busy")
                        enableActions()
                    }
                    return
                }
                guard count == data.count else { throw BridgeError.frame }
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
                  snapshot.allowed.allSatisfy({ items[$0] != nil }),
                  snapshot.diagnosticDirectory.map(absolutePath) != false else {
                disconnect("Invalid local client snapshot")
                return
            }
            let sampledAt = snapshot.sampledAt / 1000
            let now = wallTime()
            if sampleFloor > now { sampleFloor = 0 }
            let age = now - sampledAt
            guard sampledAt >= sampleFloor, age >= 0, age < 7 else { return }
            sampleFloor = sampledAt
            validUntil = uptime() + 7 - age
            scope = snapshot.scopeLabel
            if let directory = snapshot.scopeDirectory {
                guard absolutePath(directory), canonicalScope.map({ samePath($0, directory) }) != false else {
                    disconnect("Workbench identity changed; reopen IPAB Tray")
                    return
                }
                if instanceLock == nil {
                    // Use the bridge's canonical binding, not the spelling of the launch arguments.
                    do {
                        guard let lock = try claimInstance(directory) else {
                            refuseDuplicate(directory)
                            return
                        }
                        instanceLock = lock
                    } catch {
                        disconnect(TrayStartupError.instanceLock.message)
                        return
                    }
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
            diagnosticDirectory = snapshot.diagnosticDirectory
            revision = snapshot.revision
            labels[0].title = "Workbench: " + snapshot.scopeLabel
            allowed = Set(snapshot.allowed)
            if instanceLock == nil { allowed.removeAll() }
            if diagnosticDirectory == nil { allowed.remove("diagnostics") }
            status(snapshot.host, snapshot.kernel, snapshot.running,
                   snapshot.reason == "MANAGED_UNAVAILABLE" ?
                   "Check Host registration with ipab host service-status" :
                   snapshot.reason == "managed-ipc-conflict" ?
                   "Managed Host and local IPC disagree; check ipab host service-status" : snapshot.reason == nil ? "" :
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
            let message: String
            switch frame.code {
            case "TRUST_DENIED": message = "Check System Console trust for this workbench"
            case "CONSOLE_NOT_INSTALLED": message = "Install a compatible System Console"
            case "LOGS_UNAVAILABLE": message = "No accessible logs; check System Console or CLI"
            case "DIAGNOSTICS_UNAVAILABLE": message = "No accessible tray diagnostics; check tray storage permissions"
            case "DISPATCH_FAILED": message = "Check the default browser or file manager"
            case "MANAGED_CONFLICT": message = "Managed Host changed; review its status and retry"
            case "MANAGED_FAILED", "START_UNCONFIRMED", "STOP_UNCONFIRMED":
                message = "Managed action not confirmed; check ipab host service-status"
            default: message = frame.result == "done" ?
                (controlSeconds(pending.action) == nil ? "Handed off to the default application" : "Managed Host action completed") :
                "Action unavailable; check ipab host status --json"
            }
            actionStatus(message)
            enableActions()
        } else if !pending.launched && controlSeconds(pending.action) == nil {
            pending.launched = true
            self.pending = pending
            let url = uptime() < validUntil && allowed.contains(pending.action)
                ? launchURL(pending, target: frame.target, value: frame.value) : nil
            let launched = url.map { open($0) } ?? false
            send(["kind": "ack", "id": pending.id, "launched": launched])
        }
    }

    private func launchURL(_ pending: Pending, target: String?, value: String?) -> URL? {
        guard let value else { return nil }
        if pending.action == "openConsole" {
            let pattern = #"\Ahttp://127\.0\.0\.1:[1-9][0-9]{0,4}/a/(?!\.{1,2}#)(?:[A-Za-z0-9_.!~*'()-]|%[0-9A-F]{2})+#v1\.[A-Za-z0-9_-]{43}\z"#
            guard target == "browser", value.range(of: pattern, options: .regularExpression) != nil,
                  let url = URL(string: value), let port = url.port, port <= 65535 else { return nil }
            return url
        }
        guard target == "directory" else { return nil }
        let expected: String
        if pending.action == "diagnostics" {
            guard let requested = pending.diagnosticDirectory, let current = diagnosticDirectory,
                  samePath(requested, current) else { return nil }
            expected = requested
        } else {
            guard let scope = canonicalScope, realDirectory(scope) else { return nil }
            expected = pending.action == "logs" ? scope + "/logs" : scope
        }
        guard samePath(value, expected), realDirectory(expected) else { return nil }
        return URL(fileURLWithPath: expected, isDirectory: true)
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

    private func actionStatus(_ detail: String) {
        labels[5].title = detail
        labels[5].isHidden = false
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
            actionStatus("Action timed out")
            enableActions()
        }
    }

    @objc func wake() {
        sampleFloor = (wallTime() * 1000).rounded(.down) / 1000
        if validUntil == 0 { validUntil = uptime() }
        allowed.removeAll()
        if !disconnected {
            status("checking", "unknown", nil, "Refreshing local IPC")
            loginAgent = nil
            refreshLogin()
            send(["kind": "refresh"])
        }
    }

    private func disconnect(_ message: String) {
        guard !disconnected else { return }
        disconnected = true
        timer?.invalidate()
        allowed.removeAll()
        if pending != nil { actionStatus("Action interrupted by local client disconnect") }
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
