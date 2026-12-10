import Foundation

// Reads and writes ~/.config/streamdock-ai/shortcuts.json for the settings
// window (#48). The app writes the file itself: the local HTTP backend has no
// write API, so no other local process can add `command` items through it.
// Limits mirror src/shortcuts-config.mjs; test/fixtures/shortcut-items.json
// keeps both sides in agreement.

enum ShortcutsLimits {
    static let maxBytes = 64_000
    static let maxItems = 100
    static let maxLabel = 40
    static let maxCaption = 24
    static let maxApp = 120
    static let maxText = 2000
    static let maxURL = 2048
    static let maxArg = 512
    static let maxArgs = 16
    static let maxIcon = 1024
    /// Non-ASCII letters allowed in link hosts. Every scalar here is checked against
    /// Node's URL parser in test/shortcuts-config.test.mjs (via the shared fixture);
    /// other scripts are refused here even where the backend would accept them.
    static let hostScalarRanges: [ClosedRange<UInt32>] = [
        0x00C0...0x00D6, 0x00D8...0x00F6, 0x00F8...0x017F, // Latin-1 and Latin Extended-A letters
        0x0391...0x03A1, 0x03A3...0x03A9, 0x03B1...0x03C9, // Greek
        0x0410...0x044F,                                   // Cyrillic
        0x3041...0x3096, 0x30A1...0x30FA,                  // Hiragana, Katakana
        0x3131...0x3163, 0x3165...0x318E,                  // Hangul compatibility jamo (no filler)
        0x4E00...0x9FFF,                                   // CJK unified ideographs
        0xAC00...0xD7A3,                                   // Hangul syllables
    ]
    static let urlSchemes: Set<String> = ["http", "https", "mailto"]
    static let types = ["app", "url", "text", "command", "system"]
    static let systemActions = ["volume-up", "volume-down", "mute", "display-sleep", "screensaver"]
    /// Keys that belong to one type; switching type removes them, other fields stay.
    static let typeFields = ["app", "url", "text", "submit", "command", "system"]
}

/// One entry of `items`. `raw` is the JSON value as read, so unknown fields
/// and items of unknown shape survive a round trip.
struct ShortcutEntry: Identifiable {
    let id = UUID()
    var raw: Any

    init(raw: Any) { self.raw = raw }
    init(type: String) {
        var fields: [String: Any] = ["label": "", "type": type]
        switch type {
        case "app": fields["app"] = ""
        case "url": fields["url"] = ""
        case "text": fields["text"] = ""; fields["submit"] = false
        case "command": fields["command"] = [""]
        case "system": fields["system"] = ShortcutsLimits.systemActions[0]
        default: break
        }
        raw = fields
    }

    var fields: [String: Any]? { raw as? [String: Any] }
    var type: String? { fields?["type"] as? String }
    /// Only objects of a known type get an editor; anything else is kept as is.
    var isEditable: Bool { type.map(ShortcutsLimits.types.contains) ?? false }

    func string(_ key: String) -> String { fields?[key] as? String ?? "" }
    var submit: Bool { fields?["submit"] as? Bool == true }
    var command: [String] { (fields?["command"] as? [Any])?.map { $0 as? String ?? "" } ?? [] }

    /// Sets a field; nil removes it. Does nothing to non-object items.
    mutating func set(_ key: String, _ value: Any?) {
        guard var fields else { return }
        fields[key] = value
        raw = fields
    }

    /// Optional text fields are removed rather than stored empty.
    mutating func setOptional(_ key: String, _ value: String) {
        set(key, value.isEmpty ? nil : value)
    }

    mutating func changeType(to newType: String) {
        guard var fields, fields["type"] as? String != newType else { return }
        for key in ShortcutsLimits.typeFields { fields[key] = nil }
        if let defaults = ShortcutEntry(type: newType).fields {
            for (key, value) in defaults where key != "label" { fields[key] = value }
        }
        raw = fields
    }
}

/// The whole file. `root` holds every top-level key except `items`.
struct ShortcutsDocument {
    var root: [String: Any]
    var items: [ShortcutEntry]

    static func empty() -> ShortcutsDocument { ShortcutsDocument(root: ["version": 1], items: []) }

    static func parse(_ data: Data) throws -> ShortcutsDocument {
        guard data.count <= ShortcutsLimits.maxBytes else { throw ShortcutsFileError.tooLarge }
        guard let object = try? JSONSerialization.jsonObject(with: data), var root = object as? [String: Any] else { throw ShortcutsFileError.invalidJSON }
        guard let version = root["version"], !isJSONBool(version), (version as? NSNumber)?.doubleValue == 1 else { throw ShortcutsFileError.unsupportedVersion }
        if let builtins = root["builtins"], !isJSONBool(builtins) { throw ShortcutsFileError.invalidJSON }
        let items: [Any]
        switch root["items"] {
        case nil: items = []
        case let list as [Any]: items = list
        default: throw ShortcutsFileError.invalidJSON
        }
        root["items"] = nil
        return ShortcutsDocument(root: root, items: items.map(ShortcutEntry.init(raw:)))
    }

    var builtins: Bool {
        get { root["builtins"] as? Bool ?? true }
        set { root["builtins"] = newValue }
    }

    func serialized() throws -> Data {
        var object = root
        object["items"] = items.map(\.raw)
        var data = try JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
        data.append(0x0A)
        return data
    }

    var editableCount: Int { items.filter(\.isEditable).count }

    /// Problems that block saving: document limits and every editable item.
    /// Items of unknown shape are written back untouched; the backend skips them.
    func problems() -> [String] {
        var result: [String] = []
        // The backend reads up to 100 items and skips unknown ones without counting them.
        if editableCount > ShortcutsLimits.maxItems { result.append("항목은 \(ShortcutsLimits.maxItems)개까지 저장할 수 있습니다(알 수 없는 항목은 세지 않음).") }
        for (index, item) in items.enumerated() where item.isEditable {
            for problem in ShortcutsValidation.problems(item.raw) { result.append("\(index + 1)번 항목: \(problem)") }
        }
        if result.isEmpty, let data = try? serialized(), data.count > ShortcutsLimits.maxBytes {
            result.append("파일이 \(ShortcutsLimits.maxBytes / 1000)KB를 넘습니다. 항목이나 문구를 줄이세요.")
        }
        return result
    }
}

/// JSON `true`/`false` decode as NSNumber; only CFBoolean is a real boolean.
func isJSONBool(_ value: Any) -> Bool {
    guard let number = value as? NSNumber else { return false }
    return CFGetTypeID(number) == CFBooleanGetTypeID()
}

enum ShortcutsValidation {
    /// Problems with one item, in Korean, empty when the backend would accept it.
    static func problems(_ raw: Any) -> [String] {
        guard let item = raw as? [String: Any] else { return ["객체가 아닌 항목입니다."] }
        var result: [String] = []
        if let problem = textProblem(item["label"], name: "이름", max: ShortcutsLimits.maxLabel) { result.append(problem) }
        if item["caption"] != nil, let problem = textProblem(item["caption"], name: "설명", max: ShortcutsLimits.maxCaption, required: false) { result.append(problem) }
        if item["icon"] != nil, let problem = iconProblem(item["icon"]) { result.append(problem) }
        guard let type = item["type"] as? String, ShortcutsLimits.types.contains(type) else {
            return result + ["종류가 올바르지 않습니다."]
        }
        switch type {
        case "app":
            if let problem = textProblem(item["app"], name: "앱", max: ShortcutsLimits.maxApp) { result.append(problem) }
            else if startsWith(trimmed(item["app"]), "-") { result.append("앱 이름은 -로 시작할 수 없습니다.") }
        case "url":
            if let problem = textProblem(item["url"], name: "링크", max: ShortcutsLimits.maxURL) { result.append(problem) }
            else if !validURL(trimmed(item["url"])) { result.append("링크는 http, https, mailto 주소만 쓸 수 있습니다.") }
        case "text":
            guard let value = item["text"] as? String, !trimmed(value).isEmpty else { result.append("붙여넣을 문구를 입력하세요."); break }
            if value.count > ShortcutsLimits.maxText { result.append("문구는 \(ShortcutsLimits.maxText)자까지 쓸 수 있습니다.") }
            if hasControl(value, allow: ["\n", "\t"]) { result.append("문구에 쓸 수 없는 제어 문자가 있습니다.") }
            if let submit = item["submit"], !isJSONBool(submit) { result.append("Return 누르기 값이 올바르지 않습니다.") }
        case "command":
            guard let argv = item["command"] as? [Any], !argv.isEmpty else { result.append("실행 파일을 지정하세요."); break }
            if argv.count > ShortcutsLimits.maxArgs { result.append("실행 파일과 인자는 합쳐서 \(ShortcutsLimits.maxArgs)개까지입니다.") }
            let strings = argv.compactMap { $0 as? String }
            if strings.count != argv.count { result.append("명령의 각 항목은 문자열이어야 합니다."); break }
            // JS string length counts UTF-16 units; match it.
            if strings.contains(where: { $0.utf16.count > ShortcutsLimits.maxArg }) { result.append("인자 하나는 \(ShortcutsLimits.maxArg)자까지입니다.") }
            if strings.contains(where: { $0.contains("\u{0}") }) { result.append("명령에 쓸 수 없는 문자가 있습니다.") }
            if !startsWith(strings[0], "/") { result.append("실행 파일은 /로 시작하는 절대 경로여야 합니다.") }
            else if hasControl(strings[0]) { result.append("실행 파일 경로에 제어 문자가 있습니다.") }
        case "system":
            if !ShortcutsLimits.systemActions.contains(item["system"] as? String ?? "") { result.append("시스템 동작이 올바르지 않습니다.") }
        default: break
        }
        return result
    }

    private static func trimmed(_ value: Any?) -> String {
        (value as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func textProblem(_ value: Any?, name: String, max: Int, required: Bool = true) -> String? {
        guard let text = value as? String else { return "\(name)을(를) 입력하세요." }
        if required && trimmed(text).isEmpty { return "\(name)을(를) 입력하세요." }
        // Swift counts grapheme clusters, like Intl.Segmenter in the backend.
        if text.count > max { return "\(name)은(는) \(max)자까지 쓸 수 있습니다." }
        if hasControl(text) { return "\(name)에 쓸 수 없는 제어 문자가 있습니다." }
        return nil
    }

    /// Same rule as the backend (#47): a non-blank absolute path with no surrounding spaces.
    /// A missing or unreadable picture only loses the picture there, so the file is not checked here.
    private static func iconProblem(_ value: Any?) -> String? {
        guard let path = value as? String, !trimmed(path).isEmpty, trimmed(path) == path, startsWith(path, "/") else {
            return "아이콘은 /로 시작하는 이미지 파일 경로여야 합니다(앞뒤 공백 없이)."
        }
        if path.count > ShortcutsLimits.maxIcon || hasControl(path) { return "아이콘 경로가 올바르지 않습니다." }
        return nil
    }

    /// JS `startsWith` compares UTF-16 units; Swift `hasPrefix` compares graphemes,
    /// which would let "-\u{301}x" through. Compare the first scalar instead.
    static func startsWith(_ value: String, _ prefix: Unicode.Scalar) -> Bool {
        value.unicodeScalars.first == prefix
    }

    /// Accepts a subset of what the backend's WHATWG `new URL()` accepts: when in doubt
    /// it says no, so the editor never saves a link the device would silently skip.
    static func validURL(_ value: String) -> Bool {
        guard !startsWith(value, "-"), let colon = value.firstIndex(of: ":") else { return false }
        let scheme = value[..<colon]
        guard let first = scheme.unicodeScalars.first, first.isASCII, first.properties.isAlphabetic,
              scheme.unicodeScalars.allSatisfy({ $0.isASCII && ($0.properties.isAlphabetic || ("0"..."9").contains($0) || "+-.".unicodeScalars.contains($0)) })
        else { return false }
        switch scheme.lowercased() {
        case "mailto": return true // an opaque path; WHATWG never rejects it
        case "http", "https": return validAuthority(value[value.index(after: colon)...])
        default: return false
        }
    }

    /// For http(s) WHATWG skips any slashes after the scheme, so `http:example.com` is valid.
    private static func validAuthority(_ rest: Substring) -> Bool {
        let afterSlashes = rest.drop { $0 == "/" || $0 == "\\" }
        let authority = afterSlashes.prefix { !"/\\?#".contains($0) }
        // Userinfo is percent-encoded, never rejected; the host follows the last "@".
        let hostPort = authority.lastIndex(of: "@").map { authority[authority.index(after: $0)...] } ?? authority
        let port: Substring?
        if hostPort.hasPrefix("[") {
            guard let close = hostPort.firstIndex(of: "]") else { return false }
            let inner = hostPort[hostPort.index(after: hostPort.startIndex)..<close]
            guard inner.unicodeScalars.allSatisfy({ $0.properties.isASCIIHexDigit || $0 == ":" }) else { return false }
            var address = in6_addr()
            guard inet_pton(AF_INET6, String(inner), &address) == 1 else { return false }
            let tail = hostPort[hostPort.index(after: close)...]
            guard tail.isEmpty || tail.hasPrefix(":") else { return false }
            port = tail.isEmpty ? nil : tail.dropFirst()
        } else {
            let colon = hostPort.firstIndex(of: ":")
            port = colon.map { hostPort[hostPort.index(after: $0)...] }
            guard validHost(colon.map { hostPort[..<$0] } ?? hostPort) else { return false }
        }
        if let port, !port.isEmpty {
            guard port.unicodeScalars.allSatisfy({ ("0"..."9").contains($0) }) else { return false }
            let digits = port.drop { $0 == "0" }
            guard digits.count <= 5, Int(digits.isEmpty ? "0" : String(digits)) ?? .max <= 65_535 else { return false }
        }
        return true
    }

    private static func validHost(_ host: Substring) -> Bool {
        guard !host.isEmpty else { return false }
        let ascii = host.unicodeScalars.allSatisfy(\.isASCII)
        for scalar in host.unicodeScalars {
            if scalar.isASCII {
                guard scalar.properties.isAlphabetic || ("0"..."9").contains(scalar) || "-_.".unicodeScalars.contains(scalar) else { return false }
            } else if !ShortcutsLimits.hostScalarRanges.contains(where: { $0.contains(scalar.value) }) {
                return false
            }
        }
        var labels = host.split(separator: ".", omittingEmptySubsequences: false)
        // With any non-ASCII letter the whole host goes through IDNA, which checks xn-- labels.
        if !ascii && labels.contains(where: { $0.lowercased().hasPrefix("xn--") }) { return false }
        // A host whose last label looks numeric must be a valid IPv4 address.
        if labels.count > 1, labels.last?.isEmpty == true { labels.removeLast() }
        guard let last = labels.last else { return false }
        let lastLower = last.lowercased()
        let numeric = last.unicodeScalars.allSatisfy({ ("0"..."9").contains($0) })
            || (lastLower.hasPrefix("0x") && lastLower.dropFirst(2).unicodeScalars.allSatisfy(\.properties.isASCIIHexDigit))
        guard numeric else { return true }
        // Only plain dotted quads; WHATWG accepts more forms, but saying no is the safe side.
        return labels.count == 4 && labels.allSatisfy { part in
            !part.isEmpty && part.count <= 3 && part.unicodeScalars.allSatisfy({ ("0"..."9").contains($0) })
                && (part == "0" || !part.hasPrefix("0")) && Int(part)! <= 255
        }
    }

    /// C0/C1 controls and Unicode format characters, as in the backend.
    static func hasControl(_ value: String, allow: Set<Unicode.Scalar> = []) -> Bool {
        value.unicodeScalars.contains { scalar in
            let code = scalar.value
            let bad = code < 0x20 || (0x7F...0x9F).contains(code) || scalar.properties.generalCategory == .format
            return bad && !allow.contains(scalar)
        }
    }
}

enum ShortcutsFileError: LocalizedError, Equatable {
    case notRegularFile, notOwned, permissive, tooLarge, invalidJSON, unsupportedVersion, unsafeDirectory, changedOnDisk
    case invalid([String])
    case io(String)

    var errorDescription: String? {
        switch self {
        case .notRegularFile: return "shortcuts.json이 일반 파일이 아닙니다(심볼릭 링크 등). 직접 확인한 뒤 다시 시도하세요."
        case .notOwned: return "shortcuts.json의 소유자가 현재 사용자가 아닙니다."
        case .permissive: return "shortcuts.json을 다른 사용자도 고칠 수 있어 읽지 않았습니다. chmod 600으로 권한을 줄인 뒤 다시 불러오세요."
        case .tooLarge: return "shortcuts.json이 64KB를 넘습니다."
        case .invalidJSON: return "shortcuts.json의 JSON 형식이 올바르지 않습니다. 파일을 직접 고친 뒤 다시 불러오세요."
        case .unsupportedVersion: return "shortcuts.json의 version이 1이 아닙니다."
        case .unsafeDirectory: return "설정 폴더가 안전하지 않습니다(본인 소유의 폴더가 아니거나 다른 사용자가 쓸 수 있음)."
        case .changedOnDisk: return "다른 곳에서 파일이 바뀌었습니다. 다시 불러온 뒤 고쳐 주세요."
        case .invalid(let problems): return problems.joined(separator: "\n")
        case .io(let message): return message
        }
    }
}

struct ShortcutsFile {
    let url: URL

    static var defaultURL: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".config/streamdock-ai/shortcuts.json", isDirectory: false)
    }

    /// The file bytes, or nil when it does not exist. Applies the backend's read checks.
    func readData() throws -> Data? {
        let fd = open(url.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        if fd < 0 {
            if errno == ENOENT { return nil }
            if errno == ELOOP { throw ShortcutsFileError.notRegularFile }
            throw ShortcutsFileError.io("shortcuts.json을 열지 못했습니다: \(String(cString: strerror(errno)))")
        }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0 else { throw ShortcutsFileError.io("shortcuts.json 정보를 읽지 못했습니다.") }
        guard info.st_mode & S_IFMT == S_IFREG else { throw ShortcutsFileError.notRegularFile }
        guard info.st_uid == getuid() else { throw ShortcutsFileError.notOwned }
        guard info.st_mode & 0o022 == 0 else { throw ShortcutsFileError.permissive }
        guard info.st_size <= ShortcutsLimits.maxBytes else { throw ShortcutsFileError.tooLarge }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 16_384)
        while true {
            let count = read(fd, &buffer, buffer.count)
            if count < 0 { throw ShortcutsFileError.io("shortcuts.json을 읽지 못했습니다.") }
            if count == 0 { break }
            data.append(buffer, count: count)
            if data.count > ShortcutsLimits.maxBytes { throw ShortcutsFileError.tooLarge }
        }
        return data
    }

    /// The parsed document and the bytes it came from (nil for a missing file).
    func load() throws -> (document: ShortcutsDocument, data: Data?) {
        guard let data = try readData() else { return (.empty(), nil) }
        return (try ShortcutsDocument.parse(data), data)
    }

    /// Validates, then replaces the file atomically with mode 0600.
    /// `expecting` is what `load()` returned; a file changed since then is not overwritten.
    /// Returns the bytes written, to pass as `expecting` next time.
    @discardableResult
    func save(_ document: ShortcutsDocument, expecting previous: Data?) throws -> Data {
        let problems = document.problems()
        guard problems.isEmpty else { throw ShortcutsFileError.invalid(problems) }
        let data = try document.serialized()
        let directory = url.deletingLastPathComponent()
        try prepareDirectory(directory)
        // Re-check the target: never follow or replace a link, a device or someone else's file.
        var info = stat()
        if lstat(url.path, &info) == 0 {
            guard info.st_mode & S_IFMT == S_IFREG else { throw ShortcutsFileError.notRegularFile }
            guard info.st_uid == getuid() else { throw ShortcutsFileError.notOwned }
        } else if errno != ENOENT {
            throw ShortcutsFileError.io("shortcuts.json 정보를 읽지 못했습니다.")
        }
        guard try readData() == previous else { throw ShortcutsFileError.changedOnDisk }

        var template = Array(directory.appendingPathComponent(".shortcuts.json.XXXXXX").path.utf8CString)
        let fd = mkstemp(&template)
        guard fd >= 0 else { throw ShortcutsFileError.io("임시 파일을 만들지 못했습니다: \(String(cString: strerror(errno)))") }
        let tempPath = String(cString: template)
        var renamed = false
        defer { if !renamed { unlink(tempPath) } }
        do {
            defer { close(fd) }
            guard fchmod(fd, 0o600) == 0 else { throw ShortcutsFileError.io("임시 파일 권한을 바꾸지 못했습니다.") }
            try data.withUnsafeBytes { bytes in
                var offset = 0
                while offset < bytes.count {
                    let written = write(fd, bytes.baseAddress! + offset, bytes.count - offset)
                    if written < 0 { if errno == EINTR { continue }; throw ShortcutsFileError.io("파일을 쓰지 못했습니다.") }
                    offset += written
                }
            }
            guard fsync(fd) == 0 else { throw ShortcutsFileError.io("파일을 디스크에 기록하지 못했습니다.") }
        }
        guard rename(tempPath, url.path) == 0 else { throw ShortcutsFileError.io("파일을 교체하지 못했습니다: \(String(cString: strerror(errno)))") }
        renamed = true
        let dirFD = open(directory.path, O_RDONLY | O_DIRECTORY)
        if dirFD >= 0 { fsync(dirFD); close(dirFD) }
        return data
    }

    /// Creates the folder as 0700 if missing; an existing one must be the user's and not writable by others.
    /// A linked folder is followed, as the backend does when it reads the file.
    private func prepareDirectory(_ directory: URL) throws {
        var info = stat()
        if stat(directory.path, &info) != 0 {
            guard errno == ENOENT else { throw ShortcutsFileError.unsafeDirectory }
            do {
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            } catch {
                throw ShortcutsFileError.io("설정 폴더를 만들지 못했습니다: \(error.localizedDescription)")
            }
            guard stat(directory.path, &info) == 0 else { throw ShortcutsFileError.unsafeDirectory }
        }
        guard info.st_mode & S_IFMT == S_IFDIR, info.st_uid == getuid(), info.st_mode & 0o022 == 0 else {
            throw ShortcutsFileError.unsafeDirectory
        }
    }
}
