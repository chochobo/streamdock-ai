import Foundation

@main struct ShortcutsConfigTests {
    static func main() throws {
        let arguments = CommandLine.arguments
        precondition(arguments.count == 4, "usage: test <fixture> <work-dir> <url-corpus>")
        let work = URL(fileURLWithPath: arguments[2], isDirectory: true)
        try sharedFixtureMatchesBackend(URL(fileURLWithPath: arguments[1]))
        try neverAcceptsWhatNodeSkips(URL(fileURLWithPath: arguments[3]))
        try roundTripKeepsUnknownFields(work.appendingPathComponent("round-trip"))
        try saveIsAtomicAndPrivate(work.appendingPathComponent("atomic"))
        try unsafeTargetsAreRefused(work.appendingPathComponent("unsafe"))
        try invalidDataIsNotWritten(work.appendingPathComponent("invalid"))
        try readRules(work.appendingPathComponent("read"))
        try editing()
        print("Shortcuts config tests passed")
    }

    static func sharedFixtureMatchesBackend(_ fixture: URL) throws {
        let object = try JSONSerialization.jsonObject(with: Data(contentsOf: fixture)) as! [String: Any]
        let cases = object["cases"] as! [[String: Any]]
        let iconCases = object["iconCases"] as! [[String: Any]]
        precondition(cases.count > 20 && iconCases.count > 5)
        for entry in cases + iconCases {
            let name = entry["name"] as! String
            // `swift: false` marks the few links this window refuses although the backend accepts them.
            let valid = entry["swift"] as? Bool ?? entry["valid"] as! Bool
            let problems = ShortcutsValidation.problems(entry["item"]!)
            precondition(problems.isEmpty == valid, "fixture \(name): expected \(valid ? "valid" : "invalid"), got \(problems)")
            if !valid { precondition(problems.allSatisfy { !$0.isEmpty }) }
        }
        // Node versions disagree on this one (v24.13 accepts, v24.22 rejects), so it is not shared; the window refuses it.
        precondition(!ShortcutsValidation.problems(["label": "x", "type": "url", "url": "https://\u{663}.com/"]).isEmpty)
        let ranges = (object["hostScalarRanges"] as! [[Int]]).map { UInt32($0[0])...UInt32($0[1]) }
        precondition(ranges == ShortcutsLimits.hostScalarRanges, "host letters must be the set Node checks")
    }

    /// Generated links judged by Node's URL parser (shortcut-url-corpus.mjs).
    static func neverAcceptsWhatNodeSkips(_ corpus: URL) throws {
        let entries = try JSONSerialization.jsonObject(with: Data(contentsOf: corpus)) as! [[Any]]
        precondition(entries.count > 1000)
        var agree = 0
        for entry in entries {
            let url = entry[0] as! String, nodeAccepts = entry[1] as! Bool
            let item: [String: Any] = ["label": "x", "type": "url", "url": url]
            let swiftAccepts = ShortcutsValidation.problems(item).isEmpty
            precondition(nodeAccepts || !swiftAccepts, "Swift accepts a link the backend skips: \(url)")
            if swiftAccepts == nodeAccepts { agree += 1 }
        }
        // Being stricter is allowed, but not so strict that ordinary links fail.
        precondition(agree * 10 >= entries.count * 8, "agreement too low: \(agree)/\(entries.count)")
    }

    static func write(_ text: String, to file: URL, mode: mode_t = 0o600) throws {
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try Data(text.utf8).write(to: file)
        chmod(file.path, mode)
    }

    static func mode(_ path: String) -> mode_t {
        var info = stat()
        precondition(lstat(path, &info) == 0, "missing \(path)")
        return info.st_mode & 0o777
    }

    static func roundTripKeepsUnknownFields(_ dir: URL) throws {
        let file = ShortcutsFile(url: dir.appendingPathComponent("shortcuts.json"))
        try write("""
        { "version": 1, "comment": "손으로 쓴 설정", "items": [
          { "label": "터미널", "type": "app", "app": "Terminal", "note": { "keep": [1, 2.5, true, null] } },
          { "label": "미래", "type": "future-type", "whatever": 1 },
          "a bare string",
          { "label": "끔", "type": "text", "text": "a", "submit": false }
        ] }
        """, to: file.url)
        let (document, data) = try file.load()
        precondition(data != nil && document.items.count == 4)
        precondition(document.builtins, "builtins defaults to true when absent")
        precondition(document.items[0].isEditable && !document.items[1].isEditable && !document.items[2].isEditable)
        var edited = document
        edited.items[0].set("label", "터미널2")
        edited.items.insert(edited.items.remove(at: 3), at: 0)
        try file.save(edited, expecting: data)

        let reread = try JSONSerialization.jsonObject(with: Data(contentsOf: file.url)) as! [String: Any]
        precondition(reread["comment"] as? String == "손으로 쓴 설정")
        precondition(reread["version"] as? Int == 1 && reread["builtins"] == nil, "untouched top-level keys stay as they were")
        let items = reread["items"] as! [Any]
        precondition(items.count == 4)
        let first = items[0] as! [String: Any]
        precondition(first["label"] as? String == "끔" && isJSONBool(first["submit"]!) && first["submit"] as? Bool == false)
        let terminal = items[1] as! [String: Any]
        precondition(terminal["label"] as? String == "터미널2")
        let keep = (terminal["note"] as! [String: Any])["keep"] as! [Any]
        precondition(keep.count == 4 && (keep[1] as? Double) == 2.5 && isJSONBool(keep[2]) && keep[3] is NSNull)
        precondition((items[2] as! [String: Any])["type"] as? String == "future-type")
        precondition(items[3] as? String == "a bare string")

        // A second load sees the same document, and builtins can be switched off.
        var again = try file.load()
        again.document.builtins = false
        try file.save(again.document, expecting: again.data)
        let reloaded = try file.load()
        precondition(reloaded.document.builtins == false)
    }

    static func saveIsAtomicAndPrivate(_ dir: URL) throws {
        // Missing folder: created 0700, file 0600, no temp files left.
        let file = ShortcutsFile(url: dir.appendingPathComponent("nested/streamdock-ai/shortcuts.json"))
        let (empty, none) = try file.load()
        precondition(none == nil && empty.items.isEmpty && empty.root["version"] as? Int == 1)
        var document = empty
        document.items.append(ShortcutEntry(type: "url"))
        document.items[0].set("label", "링크")
        document.items[0].set("url", "https://example.com/")
        let written = try file.save(document, expecting: nil)
        let onDisk = try Data(contentsOf: file.url)
        precondition(written == onDisk, "save returns the bytes on disk")
        precondition(mode(file.url.path) == 0o600)
        precondition(mode(file.url.deletingLastPathComponent().path) == 0o700)
        let leftovers = try FileManager.default.contentsOfDirectory(atPath: file.url.deletingLastPathComponent().path)
        precondition(leftovers == ["shortcuts.json"], "temp files left: \(leftovers)")

        // Replacing swaps the inode (rename), keeps 0600 and fixes a looser 0644.
        let (loaded, data) = try file.load()
        chmod(file.url.path, 0o644)
        var before = stat(); stat(file.url.path, &before)
        try file.save(loaded, expecting: data)
        var after = stat(); stat(file.url.path, &after)
        precondition(before.st_ino != after.st_ino, "the file must be replaced by rename, not rewritten in place")
        precondition(mode(file.url.path) == 0o600)

        // A file changed since loading is not overwritten.
        let (_, current) = try file.load()
        try write("{\"version\":1,\"items\":[]}", to: file.url)
        do { try file.save(document, expecting: current); preconditionFailure("stale save must fail") }
        catch ShortcutsFileError.changedOnDisk {}
        let kept = try String(contentsOf: file.url, encoding: .utf8)
        precondition(kept == "{\"version\":1,\"items\":[]}")
    }

    static func unsafeTargetsAreRefused(_ dir: URL) throws {
        let real = dir.appendingPathComponent("real.json")
        try write("{\"version\":1,\"items\":[]}", to: real)
        let link = dir.appendingPathComponent("shortcuts.json")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: real)
        let file = ShortcutsFile(url: link)
        do { _ = try file.load(); preconditionFailure("symlink must not be read") } catch ShortcutsFileError.notRegularFile {}
        do { try file.save(.empty(), expecting: nil); preconditionFailure("symlink must not be replaced") } catch ShortcutsFileError.notRegularFile {}
        let target = try String(contentsOf: real, encoding: .utf8)
        precondition(target == "{\"version\":1,\"items\":[]}", "link target untouched")
        var info = stat()
        precondition(lstat(link.path, &info) == 0 && info.st_mode & S_IFMT == S_IFLNK, "link itself untouched")

        // A directory in place of the file.
        let folder = dir.appendingPathComponent("folder/shortcuts.json")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        do { try ShortcutsFile(url: folder).save(.empty(), expecting: nil); preconditionFailure("directory must be refused") } catch ShortcutsFileError.notRegularFile {}

        // A folder others can write to.
        let open = dir.appendingPathComponent("open")
        try FileManager.default.createDirectory(at: open, withIntermediateDirectories: true)
        chmod(open.path, 0o777)
        do { try ShortcutsFile(url: open.appendingPathComponent("shortcuts.json")).save(.empty(), expecting: nil); preconditionFailure("open folder must be refused") }
        catch ShortcutsFileError.unsafeDirectory {}
    }

    static func invalidDataIsNotWritten(_ dir: URL) throws {
        let file = ShortcutsFile(url: dir.appendingPathComponent("shortcuts.json"))
        var document = ShortcutsDocument.empty()
        document.items.append(ShortcutEntry(type: "command"))
        document.items[0].set("label", "명령")
        document.items[0].set("command", ["ls", "-la"])
        do { try file.save(document, expecting: nil); preconditionFailure("relative command must be refused") }
        catch ShortcutsFileError.invalid(let problems) {
            precondition(problems.count == 1 && problems[0].hasPrefix("1번 항목:") && problems[0].contains("절대 경로"), "\(problems)")
        }
        precondition(!FileManager.default.fileExists(atPath: file.url.path), "nothing written")

        var many = ShortcutsDocument.empty()
        for index in 0...ShortcutsLimits.maxItems {
            var entry = ShortcutEntry(type: "app"); entry.set("label", "앱\(index)"); entry.set("app", "Notes")
            many.items.append(entry)
        }
        precondition(many.problems().contains { $0.contains("100개") })
        // Like the backend, only known items count toward the 100.
        many.items.removeLast()
        many.items.append(ShortcutEntry(raw: ["label": "미래", "type": "future"] as [String: Any]))
        many.items.append(ShortcutEntry(raw: "bare"))
        precondition(many.problems().isEmpty, "\(many.problems())")

        var big = ShortcutsDocument.empty()
        for index in 0..<40 {
            var entry = ShortcutEntry(type: "text"); entry.set("label", "문구\(index)"); entry.set("text", String(repeating: "가", count: 2000))
            big.items.append(entry)
        }
        precondition(big.problems().contains { $0.contains("KB") }, "64KB limit counts the serialized bytes")
    }

    static func readRules(_ dir: URL) throws {
        let file = ShortcutsFile(url: dir.appendingPathComponent("shortcuts.json"))
        let cases: [(String, mode_t, ShortcutsFileError)] = [
            ("{\"version\":1}", 0o666, .permissive),
            ("{\"version\":1}", 0o620, .permissive),
            ("{ not json", 0o600, .invalidJSON),
            ("[1]", 0o600, .invalidJSON),
            ("{\"version\":2}", 0o600, .unsupportedVersion),
            ("{\"version\":true}", 0o600, .unsupportedVersion),
            ("{\"version\":\"1\"}", 0o600, .unsupportedVersion),
            ("{\"version\":1,\"items\":{}}", 0o600, .invalidJSON),
            ("{\"version\":1,\"builtins\":1}", 0o600, .invalidJSON),
            ("{\"version\":1,\"pad\":\"\(String(repeating: "x", count: 70_000))\"}", 0o600, .tooLarge),
        ]
        for (text, mode, expected) in cases {
            try write(text, to: file.url, mode: mode)
            do { _ = try file.load(); preconditionFailure("expected \(expected) for \(text.prefix(40))") }
            catch let error as ShortcutsFileError { precondition(error == expected, "\(text.prefix(40)): \(error) != \(expected)") }
            precondition(ShortcutsFileError.permissive.errorDescription?.isEmpty == false)
        }
        // The version may be written 1.0, as JSON allows; builtins false is kept.
        try write("{\"version\":1.0,\"builtins\":false}", to: file.url)
        let reloaded = try file.load()
        precondition(reloaded.document.builtins == false)
    }

    static func editing() throws {
        var entry = ShortcutEntry(raw: ["label": "x", "type": "app", "app": "Notes", "caption": "c", "custom": 1] as [String: Any])
        entry.changeType(to: "command")
        precondition(entry.type == "command" && entry.fields?["app"] == nil && entry.command == [""])
        precondition(entry.string("label") == "x" && entry.string("caption") == "c" && entry.fields?["custom"] as? Int == 1, "shared and unknown fields stay")
        entry.setOptional("caption", "")
        precondition(entry.fields?["caption"] == nil, "an empty optional field is removed")
        var text = ShortcutEntry(type: "text")
        precondition(text.submit == false)
        text.set("submit", true)
        precondition(text.submit)
        var bare = ShortcutEntry(raw: "string item")
        bare.set("label", "y")
        precondition(bare.raw as? String == "string item" && !bare.isEditable)
    }
}
