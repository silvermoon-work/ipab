import AppKit
import CryptoKit
import Darwin
import Security

private struct MenuNode: Decodable, Equatable {
    let type: String
    var id: String? = nil
    var label: String? = nil
    var action: String? = nil
    var text: String? = nil
    var children: [MenuNode]? = nil
}

private let primaryIDs = [
    "Unregistered": ["install"], "Stopped": ["start"], "Transitioning": [],
    "Running": ["openConsole", "restart", "stop"], "Error": ["restart", "open-logs"]
]
private let diagnosticsIDs = ["workbench", "copy", "state", "logs", "diagnostics"]
private let statusText = [
    "Unregistered": "Host: Not installed",
    "Stopped": "Host: Stopped",
    "Transitioning": "Host: (?:Starting|Stopping)…",
    "Running": "Host: Running · (?:[0-9]+ services?|Services: Unknown)",
    "Error": "Host: Error · .+"
]

private func text(_ value: String, atMost limit: Int = 160) -> Bool {
    !value.isEmpty && value.utf16.count <= limit &&
        value.unicodeScalars.allSatisfy { $0.value >= 32 && !(127...159).contains($0.value) }
}

private func fields(_ object: [String: Any], _ required: Set<String>, _ optional: Set<String> = []) -> Bool {
    let keys = Set(object.keys)
    return required.isSubset(of: keys) && keys.isSubset(of: required.union(optional)) &&
        object.values.allSatisfy { !($0 is NSNull) }
}

private func wireNode(_ object: [String: Any]) -> Bool {
    switch object["type"] as? String {
    case "info": return fields(object, ["type", "text"])
    case "separator": return fields(object, ["type"])
    case "check": return fields(object, ["type", "id", "label"])
    case "command": return fields(object, ["type", "id", "label", "action"])
    case "submenu":
        guard fields(object, ["type", "id", "label", "children"]),
              let children = object["children"] as? [[String: Any]], (3...5).contains(children.count) else {
            return false
        }
        return children.allSatisfy { $0["type"] as? String == "command" && wireNode($0) }
    default: return false
    }
}

private struct Snapshot: Decodable {
    let revision: Int
    let sampledAt: Int
    let scopeLabel: String
    let scopeDirectory: String?
    let diagnosticDirectory: String?
    let state: String
    let menu: [MenuNode]

    func validMenu() -> Bool {
        func commands(_ nodes: [MenuNode]) -> [String]? {
            var ids = [String]()
            for node in nodes {
                guard node.type == "command", let id = node.id, let label = node.label, text(label),
                      node.action == (id == "open-logs" ? "logs" : id) else { return nil }
                ids.append(id)
            }
            return ids
        }
        guard let order = primaryIDs[state], let pattern = statusText[state], (5...7).contains(menu.count),
              menu[0].type == "info", let title = menu[0].text, text(title),
              title.range(of: "\\A" + pattern + "\\z", options: .regularExpression) != nil,
              menu[menu.count - 2] == MenuNode(type: "check", id: "login", label: "Start at Login"),
              menu.last == MenuNode(type: "command", id: "quit", label: "Quit", action: "quit") else {
            return false
        }
        let submenu = menu[menu.count - 3]
        guard submenu.type == "submenu", submenu.id == "diagnostics-menu", submenu.label == "Diagnostics",
              let children = submenu.children, let ids = commands(children),
              ids == diagnosticsIDs.filter(ids.contains), ["workbench", "copy", "diagnostics"].allSatisfy(ids.contains) else {
            return false
        }
        let primary = Array(menu[1..<(menu.count - 3)])
        if primary == [MenuNode(type: "separator")] {
            return scopeDirectory != nil || (!ids.contains("state") && !ids.contains("logs"))
        }
        guard let main = commands(primary), main == order.filter(main.contains),
              !main.contains("open-logs") || ids.contains("logs") else { return false }
        return scopeDirectory != nil
    }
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
    var deadline: TimeInterval
    let diagnosticDirectory: String?
    let scopeDirectory: String?
    let generation: Int
    var launched = false
}

private enum RequestSlot: CaseIterable {
    case control, desktop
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

private func canonicalPath(_ path: String) -> Bool {
    absolutePath(path) && (path == "/" || path.split(separator: "/", omittingEmptySubsequences: false)
        .dropFirst().allSatisfy { !$0.isEmpty && $0 != "." && $0 != ".." })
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
    private var items: [String: NSMenuItem] = [:]
    private var nodes: [MenuNode] = []
    private var actions: [String: String] = [:]
    private let pipeIn: Pipe
    private let pipeOut = Pipe()
    private let bridge = Process()
    private var timer: Timer?
    private var received = 0
    private var seq = 0
    private var request = 0
    private var revision = 0
    private var pending: [RequestSlot: Pending] = [:]
    private var scope: String?
    private var canonicalScope: String?
    private var boundScope: String?
    private var diagnosticDirectory: String?
    private var instanceLock: WorkbenchInstanceLock?
    private var loginAgent: LoginAgent?
    private var validBefore = 0
    private var renderedSymbol: String?
    private var renderedTitle: String?
    private(set) var imageUpdates = 0
    private(set) var menuRebuilds = 0
    private var sampleFloor: Int = 0
    private var wakeGeneration = 0
    private var lastTick: (uptime: TimeInterval, wall: TimeInterval)?
    private var pollUntil: TimeInterval = 0
    private var pollQueued = false
    private var disconnected = false
    private var confirming = false
    private let uptime: () -> TimeInterval
    private let wallTime: () -> TimeInterval
    private let open: @MainActor (URL, @escaping @MainActor (Bool) -> Void) -> Void
    private let write: ((Data) throws -> Void)?
    private let confirm: ((String, String) -> Bool)?
    private let present: ((String, String?) -> Void)?
    private let quit: (() -> Void)?
    private let loginDirectory: URL
    private let claimInstance: (String) throws -> WorkbenchInstanceLock?
    private let onDuplicate: ((String) -> Void)?

    init(uptime: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
         wallTime: @escaping () -> TimeInterval = { Date().timeIntervalSince1970 },
         open: @escaping @MainActor (URL, @escaping @MainActor (Bool) -> Void) -> Void = { url, completion in
             NSWorkspace.shared.open(url, configuration: NSWorkspace.OpenConfiguration()) { _, error in
                 Task { @MainActor in completion(error == nil) }
             }
         },
         write: ((Data) throws -> Void)? = nil,
         pipeIn: Pipe = Pipe(),
         confirm: ((String, String) -> Bool)? = nil,
         present: ((String, String?) -> Void)? = nil,
         quit: (() -> Void)? = nil,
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
        self.present = present
        self.quit = quit
        self.loginDirectory = loginDirectory
        self.claimInstance = claimInstance
        self.onDuplicate = onDuplicate
        super.init()
    }

    func configureMenu() {
        menu.autoenablesItems = false
        menu.delegate = self
        statusItem?.menu = menu
        reset("Checking", checking: true)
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
        lastTick = (uptime(), wallTime())
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(wake), name: NSWorkspace.didWakeNotification, object: nil)
    }

    func applicationWillTerminate(_ notification: Notification) {
        NSWorkspace.shared.notificationCenter.removeObserver(self)
        timer?.invalidate()
        pending.removeAll()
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
        guard let id = item.representedObject as? String, items[id] === item else {
            notice("Status changed", "Reopen menu")
            return
        }
        if id == "login" {
            toggleLogin()
            return
        }
        guard let action = actions[id] else { return }
        switch action {
        case "quit":
            pending.removeAll()
            if let quit { quit() } else { NSApp.terminate(nil) }
            return
        case "workbench", "copy":
            guard let path = canonicalScope ?? scope, absolutePath(path) else {
                notice("Workbench path unavailable", "Check the tray configuration")
                return
            }
            if action == "workbench" {
                notice("Workbench", path)
            } else {
                NSPasteboard.general.clearContents()
                if !NSPasteboard.general.setString(path, forType: .string) {
                    notice("Could not copy workbench path")
                }
            }
            return
        case "diagnostics" where diagnosticDirectory == nil:
            notice("DIAGNOSTICS_UNAVAILABLE", "Check tray storage permissions or reopen IPAB Tray")
            return
        default:
            break
        }
        guard !disconnected, currentSample() else {
            notice("Status changed", "Reopen menu")
            return
        }
        let slot: RequestSlot = controlSeconds(action) == nil ? .desktop : .control
        guard pending[slot] == nil, slot != .control || !confirming else {
            notice("Busy")
            return
        }
        let observedRevision = revision
        let confirmed = action == "stop" || action == "restart"
        if confirmed {
            confirming = true
            let scope = canonicalScope ?? ""
            let accepted = confirm?(item.title, scope) ?? confirmControl(item.title, scope)
            confirming = false
            guard accepted else { return }
            guard !disconnected, observedRevision == revision, items[id] === item, currentSample() else {
                notice("Status changed", "Reopen menu")
                return
            }
        }
        request += 1
        pending[slot] = Pending(id: request, action: action,
            deadline: uptime() + (controlSeconds(action) ?? (action == "openConsole" ? 10 : 5)) + 2,
            diagnosticDirectory: diagnosticDirectory, scopeDirectory: canonicalScope, generation: wakeGeneration)
        send(["kind": "request", "id": request, "revision": observedRevision,
              "action": action, "confirmed": confirmed, "validBefore": validBefore])
    }

    private func currentSample() -> Bool {
        let wall = wallTime() * 1000
        return Double(sampleFloor) <= wall && wall < Double(validBefore)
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
        ["install": 90, "start": 60, "stop": 30, "restart": 90][action]
    }

    private func send(_ message: [String: Any]) {
        guard !disconnected else { return }
        seq += 1
        var frame = message
        frame["v"] = 2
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
                    if kind == "request" || kind == "ack", let id = message["id"] as? Int {
                        if let slot = RequestSlot.allCases.first(where: { pending[$0]?.id == id }) {
                            pending[slot] = nil
                        }
                        notice(kind == "request" ? "Local client busy; action not sent" :
                               "Handoff not confirmed; local client busy")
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
            guard line.count <= 65536, let object = try JSONSerialization.jsonObject(with: line) as? [String: Any] else {
                throw BridgeError.frame
            }
            let decoder = JSONDecoder()
            let frame = try decoder.decode(Frame.self, from: line)
            guard frame.v == 2, (1...9_007_199_254_740_991).contains(frame.seq) else { throw BridgeError.frame }
            guard frame.seq > received else { return }
            let common: Set<String> = ["v", "seq", "kind"]
            let snapshot: Snapshot?
            switch frame.kind {
            case "snapshot":
                guard fields(object, common.union(["revision", "sampledAt", "scopeLabel", "state", "menu"]),
                             ["scopeDirectory", "diagnosticDirectory"]),
                      let tree = object["menu"] as? [[String: Any]], (5...7).contains(tree.count),
                      tree.allSatisfy(wireNode) else { throw BridgeError.frame }
                snapshot = try decoder.decode(Snapshot.self, from: line)
            case "reply":
                guard fields(object, common.union(["id", "result"]), ["code"]) else { throw BridgeError.frame }
                snapshot = nil
            case "launch":
                guard fields(object, common.union(["id", "target", "value"])) else { throw BridgeError.frame }
                snapshot = nil
            default:
                throw BridgeError.frame
            }
            receive(frame, snapshot)
        } catch {
            disconnect("Invalid local client protocol")
        }
    }

    private func receive(_ frame: Frame, _ snapshot: Snapshot?) {
        guard !disconnected else { return }
        received = frame.seq
        if let snapshot {
            guard (1...9_007_199_254_740_991).contains(snapshot.revision),
                  (1...9_007_199_254_740_991).contains(snapshot.sampledAt),
                  text(snapshot.scopeLabel, atMost: 4096), scope.map({ samePath($0, snapshot.scopeLabel) }) != false,
                  snapshot.diagnosticDirectory.map({ text($0, atMost: 4096) && canonicalPath($0) }) != false,
                  snapshot.scopeDirectory.map({ text($0, atMost: 4096) && canonicalPath($0) }) != false,
                  snapshot.validMenu() else {
                disconnect("Invalid local client snapshot")
                return
            }
            let age = wallTime() - Double(snapshot.sampledAt) / 1000
            guard snapshot.sampledAt >= sampleFloor, age >= 0, age < 7 else { return }
            guard snapshot.revision >= revision else {
                disconnect("Invalid local client snapshot")
                return
            }
            sampleFloor = snapshot.sampledAt
            validBefore = snapshot.sampledAt + 7000
            scope = snapshot.scopeLabel
            if let directory = snapshot.scopeDirectory {
                guard boundScope.map({ samePath($0, directory) }) != false else {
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
                boundScope = directory
                if loginAgent == nil, let executable = Bundle.main.executablePath {
                    loginAgent = try? LoginAgent(executable: executable, workbench: directory, directory: loginDirectory)
                }
            } else {
                loginAgent = nil
            }
            canonicalScope = snapshot.scopeDirectory
            diagnosticDirectory = snapshot.diagnosticDirectory
            let symbol = ["Unregistered": "stop.circle", "Stopped": "stop.circle", "Running": "checkmark.circle",
                          "Transitioning": "clock", "Error": "exclamationmark.triangle"][snapshot.state]!
            render(snapshot.menu, symbol: symbol, revision: snapshot.revision)
            refreshLogin()
            finishPoll()
            return
        }
        guard let id = frame.id, (1...9_007_199_254_740_991).contains(id) else {
            disconnect("Invalid local client protocol")
            return
        }
        switch frame.kind {
        case "reply":
            guard let result = frame.result, ["done", "denied", "busy", "timeout", "failed"].contains(result),
                  frame.code.map({ text($0, atMost: 80) }) != false else {
                disconnect("Invalid local client reply")
                return
            }
        case "launch":
            guard let target = frame.target, ["browser", "directory"].contains(target),
                  let value = frame.value, text(value, atMost: 8192) else {
                disconnect("Invalid local client launch")
                return
            }
        default:
            disconnect("Invalid local client protocol")
            return
        }
        guard let slot = RequestSlot.allCases.first(where: { pending[$0]?.id == id }),
              var selection = pending[slot] else { return }
        if frame.kind == "reply" {
            pending[slot] = nil
            guard uptime() < selection.deadline, frame.result != "done" else { return }
            let message: String
            switch frame.code {
            case "TRUST_DENIED": message = "Check System Console trust for this workbench"
            case "CONSOLE_NOT_INSTALLED": message = "Install a compatible System Console"
            case "STATE_UNAVAILABLE": message = "State directory unavailable"
            case "LOGS_UNAVAILABLE": message = "Logs unavailable"
            case "DIAGNOSTICS_UNAVAILABLE": message = "Tray diagnostics unavailable"
            case "DISPATCH_FAILED": message = "Check the default browser or file manager"
            case "STATUS_CHANGED", "MANAGED_CONFLICT", "ACTION_UNAVAILABLE": message = "Status changed"
            case "START_UNCONFIRMED": message = selection.action == "restart" ? "Restart failed" : "Start failed"
            case "START_FAILED": message = "Start failed"
            case "STOP_UNCONFIRMED": message = "Stop unconfirmed"
            case "RUNTIME_UNAVAILABLE": message = "Runtime unavailable"
            case "INSTALL_FAILED": message = "Install failed"
            case "RESTART_FAILED": message = "Restart failed"
            case "INCOMPLETE_SETUP": message = "Incomplete setup"
            case "CONFLICT": message = "Conflict"
            case "ACCESS_DENIED": message = "Access denied"
            case "CHECK_TIMED_OUT": message = "Check timed out"
            case "RESTART_LIMIT": message = "Restart limit"
            case "ACTION_TIMEOUT": message = "Action timed out"
            default:
                message = frame.result == "busy" ? "Busy" : frame.result == "timeout" ? "Action timed out" :
                    ["install": "Install failed", "start": "Start failed", "restart": "Restart failed",
                     "stop": "Stop unconfirmed"][selection.action] ?? "Action unavailable"
            }
            notice(message, message == "Status changed" ? "Reopen menu" : "View diagnostics")
        } else if slot == .desktop, !selection.launched, uptime() < selection.deadline {
            selection.launched = true
            pending[slot] = selection
            let url = selection.generation == wakeGeneration && currentSample() && actions.values.contains(selection.action)
                ? launchURL(selection, target: frame.target, value: frame.value) : nil
            guard let url else {
                send(["kind": "ack", "id": selection.id, "launched": false])
                return
            }
            open(url) { [weak self] launched in
                guard let self,
                      !self.disconnected,
                      let current = self.pending[slot],
                      current.id == selection.id,
                      self.uptime() < current.deadline else { return }
                self.send(["kind": "ack", "id": selection.id, "launched": launched])
            }
        }
    }

    private func launchURL(_ pending: Pending, target: String?, value: String?) -> URL? {
        guard let value else { return nil }
        if pending.action != "diagnostics" {
            guard let requested = pending.scopeDirectory, let scope = canonicalScope, samePath(requested, scope)
            else { return nil }
        }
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
            guard ["logs", "state"].contains(pending.action), let scope = canonicalScope,
                  realDirectory(scope) else { return nil }
            expected = pending.action == "logs" ? scope + "/logs" : scope
        }
        guard samePath(value, expected), realDirectory(expected) else { return nil }
        return URL(fileURLWithPath: expected, isDirectory: true)
    }

    func menuWillOpen(_ menu: NSMenu) {
        guard menu === self.menu else { return }
        refreshLogin()
        poll()
    }

    private func toggleLogin() {
        defer { refreshLogin() }
        do {
            guard let loginAgent else { throw CocoaError(.fileWriteNoPermission) }
            _ = try loginAgent.toggle()
        } catch {
            notice("Could not change login startup", "Check LaunchAgents and permissions")
        }
    }

    private func refreshLogin() {
        let enabled = try? loginAgent?.enabled()
        items["login"]?.state = enabled.map { $0 ? .on : .off } ?? .mixed
    }

    private func render(_ nodes: [MenuNode], symbol: String, revision: Int) {
        let title = nodes[0].text!
        let titleChanged = renderedTitle != title
        if renderedSymbol != symbol || titleChanged {
            statusItem?.button?.image = NSImage(systemSymbolName: symbol, accessibilityDescription: title)
            imageUpdates += 1
            renderedSymbol = symbol
            renderedTitle = title
        }
        if titleChanged {
            statusItem?.button?.toolTip = "IPAB " + title
        }
        guard self.nodes != nodes || self.revision != revision else { return }
        self.nodes = nodes
        self.revision = revision
        menuRebuilds += 1
        menu.removeAllItems()
        items.removeAll()
        actions.removeAll()
        func add(_ node: MenuNode, to parent: NSMenu) {
            if node.type == "separator" {
                parent.addItem(.separator())
                return
            }
            let item = NSMenuItem(title: node.label ?? node.text!, action: nil, keyEquivalent: "")
            item.isEnabled = node.type != "info"
            if let id = node.id {
                items[id] = item
                if node.type == "check" || node.type == "command" {
                    item.target = self
                    item.action = #selector(activate(_:))
                    item.representedObject = id
                    actions[id] = node.action
                }
            }
            parent.addItem(item)
            if let children = node.children {
                let submenu = NSMenu(title: item.title)
                submenu.autoenablesItems = false
                for child in children { add(child, to: submenu) }
                parent.setSubmenu(submenu, for: item)
            }
        }
        for node in nodes { add(node, to: menu) }
    }

    private func reset(_ detail: String, checking: Bool = false) {
        validBefore = 0
        canonicalScope = nil
        diagnosticDirectory = nil
        loginAgent = nil
        func command(_ action: String, _ label: String) -> MenuNode {
            MenuNode(type: "command", id: action, label: label, action: action)
        }
        render([
            MenuNode(type: "info", text: "Host: Error · " + detail), MenuNode(type: "separator"),
            MenuNode(type: "submenu", id: "diagnostics-menu", label: "Diagnostics", children: [
                command("workbench", "Workbench"), command("copy", "Copy Path"),
                command("diagnostics", "Tray Diagnostics")
            ]),
            MenuNode(type: "check", id: "login", label: "Start at Login"), command("quit", "Quit")
        ], symbol: checking ? "questionmark.circle" : "exclamationmark.triangle", revision: revision)
        refreshLogin()
    }

    private func notice(_ title: String, _ detail: String? = nil) {
        if let present {
            present(title, detail)
            return
        }
        DispatchQueue.main.async {
            let alert = NSAlert()
            alert.messageText = title
            alert.informativeText = detail ?? ""
            alert.addButton(withTitle: "OK")
            alert.runModal()
        }
    }

    private func poll() {
        guard !disconnected else { return }
        if pollUntil != 0 {
            pollQueued = true
            return
        }
        pollUntil = uptime() + 5
        send(["kind": "poll"])
    }

    private func finishPoll() {
        pollUntil = 0
        if pollQueued {
            pollQueued = false
            poll()
        }
    }

    func tick() {
        let now = uptime()
        let wall = wallTime()
        if let previous = lastTick, abs((wall - previous.wall) - (now - previous.uptime)) > 2 {
            invalidateSample(uptime: now, wall: wall)
        }
        lastTick = (now, wall)
        if pollUntil != 0 && now >= pollUntil { finishPoll() }
        for slot in RequestSlot.allCases {
            guard var selection = pending[slot], selection.deadline != 0, now >= selection.deadline else { continue }
            if slot == .control {
                // Keep the write slot until the bridge finishes or disconnects.
                selection.deadline = 0
                pending[slot] = selection
                reset("Action timed out")
                poll()
            } else {
                pending[slot] = nil
            }
            notice("Action timed out", "View diagnostics")
        }
    }

    @objc func wake() {
        guard !disconnected else { return }
        let now = uptime()
        let wall = wallTime()
        invalidateSample(uptime: now, wall: wall)
        lastTick = (now, wall)
    }

    private func invalidateSample(uptime: TimeInterval, wall: TimeInterval) {
        wakeGeneration += 1
        sampleFloor = Int((wall * 1000).rounded(.down))
        reset("Checking", checking: true)
        pollUntil = 0
        pollQueued = false
        send(["kind": "refresh"])
    }

    private func disconnect(_ message: String) {
        guard !disconnected else { return }
        disconnected = true
        timer?.invalidate()
        pending.removeAll()
        reset(message)
        do { try pipeIn.fileHandleForWriting.close() }
        catch { NSLog("IPAB Tray: could not close local client input") }
    }

#if TRAY_REPLAY
    func replayBridgeDisconnect() {
        disconnect("Local client disconnected; reopen IPAB Tray")
    }
#endif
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
