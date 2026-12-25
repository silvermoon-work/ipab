import CryptoKit
import Darwin
import Foundation

struct LoginAgent {
    let url: URL
    private let expected: Data
    private let manager = FileManager.default

    init(executable: String, workbench: String, directory: URL) throws {
        guard executable.hasPrefix("/"), workbench.hasPrefix("/") else { throw CocoaError(.fileWriteInvalidFileName) }
        let key = SHA256.hash(data: Data(workbench.utf8)).map { String(format: "%02x", $0) }.joined()
        let label = "work.silvermoon.ipab.tray." + key
        url = directory.appendingPathComponent(label + ".plist")
        expected = try PropertyListSerialization.data(fromPropertyList: [
            "Label": label,
            "ProgramArguments": [executable, "--state-dir", workbench],
            "RunAtLoad": true,
            "LimitLoadToSessionType": "Aqua"
        ], format: .xml, options: 0)
    }

    private func check(_ path: URL, type: FileAttributeType) throws -> [FileAttributeKey: Any] {
        let info = try manager.attributesOfItem(atPath: path.path)
        guard path.resolvingSymlinksInPath().path == path.path,
              info[.type] as? FileAttributeType == type,
              (info[.ownerAccountID] as? NSNumber)?.uint32Value == geteuid(),
              let permissions = info[.posixPermissions] as? NSNumber,
              permissions.intValue & 0o022 == 0 else { throw CocoaError(.fileWriteNoPermission) }
        return info
    }

    func enabled() throws -> Bool {
        do {
            _ = try check(url.deletingLastPathComponent(), type: .typeDirectory)
            let info = try check(url, type: .typeRegular)
            guard (info[.size] as? NSNumber)?.intValue == expected.count,
                  try Data(contentsOf: url) == expected else { throw CocoaError(.fileWriteFileExists) }
            return true
        } catch let error as CocoaError where error.code == .fileNoSuchFile || error.code == .fileReadNoSuchFile {
            return false
        }
    }

    func toggle() throws -> Bool {
        if try enabled() {
            try manager.removeItem(at: url)
            return false
        }
        let directory = url.deletingLastPathComponent()
        guard directory.resolvingSymlinksInPath().path == directory.path else {
            throw CocoaError(.fileWriteNoPermission)
        }
        try manager.createDirectory(at: directory, withIntermediateDirectories: true)
        _ = try check(directory, type: .typeDirectory)
        let temporary = directory.appendingPathComponent(".ipab-tray-" + UUID().uuidString)
        try expected.write(to: temporary, options: .withoutOverwriting)
        do {
            try manager.linkItem(at: temporary, to: url)
        } catch {
            try manager.removeItem(at: temporary)
            throw error
        }
        try manager.removeItem(at: temporary)
        return try enabled()
    }
}
