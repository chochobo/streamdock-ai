import AppKit
import Combine
import Foundation

private final class RejectRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

struct DeviceState: Decodable {
    var connected: Bool = false
    var model: String?
    var error: String?
    var mode: String?
    var lastDeviceAcknowledgementAt: String?
    var lastTransportHeartbeatAt: String?
}

/// Reconnect state from `/api/status`. Older backends omit it; malformed fields decode as nil.
struct ConnectionState: Decodable {
    var reconnecting: Bool?
    var nextAttemptAt: String?
    var consecutiveFailures: Int?
    var lastError: String?

    private enum CodingKeys: String, CodingKey { case reconnecting, nextAttemptAt, consecutiveFailures, lastError }

    init(reconnecting: Bool? = nil, nextAttemptAt: String? = nil, consecutiveFailures: Int? = nil, lastError: String? = nil) {
        self.reconnecting = reconnecting
        self.nextAttemptAt = nextAttemptAt
        self.consecutiveFailures = consecutiveFailures
        self.lastError = lastError
    }

    init(from decoder: Decoder) throws {
        guard let container = try? decoder.container(keyedBy: CodingKeys.self) else { return }
        reconnecting = try? container.decodeIfPresent(Bool.self, forKey: .reconnecting)
        nextAttemptAt = try? container.decodeIfPresent(String.self, forKey: .nextAttemptAt)
        consecutiveFailures = try? container.decodeIfPresent(Int.self, forKey: .consecutiveFailures)
        lastError = try? container.decodeIfPresent(String.self, forKey: .lastError)
    }
}

/// The last physical input: a key (`index`) or a rocker (`control`/`action`), with its outcome code.
struct LastInputState: Decodable {
    var index: Int?
    var control: String?
    var action: String?
    var code: String?
    var at: String?

    private enum CodingKeys: String, CodingKey { case index, control, action, code, at }

    init(index: Int? = nil, control: String? = nil, action: String? = nil, code: String? = nil, at: String? = nil) {
        self.index = index
        self.control = control
        self.action = action
        self.code = code
        self.at = at
    }

    init(from decoder: Decoder) throws {
        guard let container = try? decoder.container(keyedBy: CodingKeys.self) else { return }
        index = try? container.decodeIfPresent(Int.self, forKey: .index)
        control = try? container.decodeIfPresent(String.self, forKey: .control)
        action = try? container.decodeIfPresent(String.self, forKey: .action)
        code = try? container.decodeIfPresent(String.self, forKey: .code)
        at = try? container.decodeIfPresent(String.self, forKey: .at)
    }
}

struct Meter: Decodable {
    var value: Double?
    var direction: String?
    var warningAt: Double?
    var criticalAt: Double?
    var stale: Bool?
}

struct MemoryValue: Decodable {
    var usedBytes: Double?
    var totalBytes: Double?
    var estimated: Bool?
}

struct DeckKey: Decodable, Identifiable {
    var index: Int
    var id: String? { "\(index)" }
    var label: String?
    var caption: String?
    var detail: String?
    var state: String?
    var kind: String?
    var action: String?
    var disabled: Bool?
    var provider: String?
    var usedPercent: Double?
    var windowLabel: String?
    var resetDate: String?
    var resetTime: String?
    var usageStatus: String?
    var bar: Meter?
    var memory: MemoryValue?
}

struct PreviewFrame: Decodable {
    var index: Int?
    var slot: Int?
    var url: String

    var image: NSImage? {
        guard let comma = url.firstIndex(of: ","), url.hasPrefix("data:image/") else { return nil }
        let encoded = String(url[url.index(after: comma)...])
        guard encoded.utf8.count <= 2_000_000, let data = Data(base64Encoded: encoded) else { return nil }
        return NSImage(data: data)
    }
}

struct DeckControls: Decodable, Equatable {
    var modes: Int?
    var usage: Int?
    var back: Int?
    var prev: Int?
    var next: Int?
}

/// The connected device's key layout, as sent in `deck.layout`.
struct DeckLayout: Decodable, Equatable {
    var model: String
    var name: String
    var cols: Int
    var rows: Int
    var keyCount: Int
    var sideSlots: [Int]
    var summaryKeys: [Int]
    var controls: DeckControls?

    init(model: String, name: String, cols: Int, rows: Int, keyCount: Int, sideSlots: [Int], summaryKeys: [Int], controls: DeckControls?) {
        self.model = model; self.name = name; self.cols = cols; self.rows = rows; self.keyCount = keyCount
        self.sideSlots = sideSlots; self.summaryKeys = summaryKeys; self.controls = controls
    }

    private enum CodingKeys: String, CodingKey { case model, name, cols, rows, keyCount, sideSlots, summaryKeys, controls }

    /// A partial or malformed layout must not discard the whole status. Missing
    /// grid fields decode as 0 so `DeckState.deckLayout` falls back to the 293S.
    init(from decoder: Decoder) throws {
        guard let c = try? decoder.container(keyedBy: CodingKeys.self) else {
            // Not an object: keep the rest of the status and fall back to the 293S.
            model = ""; name = ""; cols = 0; rows = 0; keyCount = 0; sideSlots = []; summaryKeys = []; controls = nil
            return
        }
        model = (try? c.decodeIfPresent(String.self, forKey: .model)) ?? ""
        name = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? ""
        cols = (try? c.decodeIfPresent(Int.self, forKey: .cols)) ?? 0
        rows = (try? c.decodeIfPresent(Int.self, forKey: .rows)) ?? 0
        keyCount = (try? c.decodeIfPresent(Int.self, forKey: .keyCount)) ?? 0
        sideSlots = (try? c.decodeIfPresent([Int].self, forKey: .sideSlots)) ?? []
        summaryKeys = (try? c.decodeIfPresent([Int].self, forKey: .summaryKeys)) ?? []
        controls = (try? c.decodeIfPresent(DeckControls.self, forKey: .controls))
        if name.isEmpty || keyCount != cols * rows { cols = 0; rows = 0 }
    }

    /// Older backends send no layout; they only drive the 293S V3.
    static let s293 = DeckLayout(model: "293sv3", name: "Stream Dock 293S V3", cols: 5, rows: 3, keyCount: 15,
                                 sideSlots: [16, 17, 18], summaryKeys: [],
                                 controls: DeckControls(modes: 11, usage: 12, back: 12, prev: 13, next: 14))
}

struct DeckState: Decodable {
    var revision: Int
    var view: String?
    var mode: String?
    var scope: String?
    var title: String?
    var page: Int?
    var pages: Int?
    var keys: [DeckKey]
    var frames: [PreviewFrame]?
    var keyFrames: [PreviewFrame]?
    var sideFrames: [PreviewFrame]?
    var message: String?
    var layout: DeckLayout?

    /// The layout to draw: the backend's, or the 293S when absent or unusable.
    var deckLayout: DeckLayout {
        guard let layout, layout.cols > 0, layout.rows > 0 else { return .s293 }
        return layout
    }
}

struct DeckSummary: Decodable {
    var working: Int?
    var blocked: Int?
    var done: Int?
    var unknown: Int?
    var errors: Int?
    var estimated: Bool?
    var attentionProject: String?
    var time: String?
    var warning: Bool?
}

struct AgentState: Decodable, Identifiable {
    var id: String
    var name: String?
    var title: String?
    var project: String?
    var provider: String?
    var presence: String?
    var status: String?
    var confidence: String?
    var isSubagent: Bool?
}

struct UsageWindow: Decodable, Identifiable {
    var id: String?
    var label: String?
    var usedPercent: Double?
    var resetsAt: String?
    var resetLabel: String?
    var status: String?
}

struct UsageAccount: Decodable, Identifiable {
    var id: String?
    var provider: String?
    var label: String?
    var status: String?
    var windows: [UsageWindow]?
}

struct UsageState: Decodable {
    var accounts: [UsageAccount]?
    var warnings: [String]?
    var issues: [UsageIssue]?
}

struct UsageIssue: Decodable {
    var provider: String?
    var code: String?
}

struct SoundSettings: Codable, Equatable {
    var enabled: Bool
}

struct ScreenSettings: Codable, Equatable {
    var enabled: Bool
    var idleMinutes: Int
    var scene: String
}

struct AppSettings: Codable, Equatable {
    var version: Int?
    var language: String
    var sound: SoundSettings
    var brightness: Int?
    var screensaver: ScreenSettings
}

/// Sanitized settings validation error from the engine. `allowed` is not decoded: its shape varies by field.
struct SettingsErrorInfo: Decodable {
    var code: String?
    var field: String?
    var message: String?
}

struct DashboardState: Decodable {
    var device: DeviceState
    var agents: [AgentState]?
    var usage: UsageState?
    var settings: AppSettings?
    var summary: DeckSummary?
    var deck: DeckState?
    var cleanup: ReviewEnvelope?
    var worktreeReview: ReviewEnvelope?
    var parcelReview: ReviewEnvelope?
    var parcelImportReview: ReviewEnvelope?
    var remoteReview: ReviewEnvelope?
    var updateReview: ReviewEnvelope?
    var settingsError: SettingsErrorInfo?
    var connection: ConnectionState?
    var lastInput: LastInputState?
    var warnings: [String]?
    /// Stable codes for `warnings`, same order (src/warnings.mjs). Older backends omit it.
    var warningCodes: [String]?
    var updatedAt: String?

    /// Display name of the connected device, from the deck layout.
    var deviceName: String? { deck?.deckLayout.name }

    var claudeAccessibilityRequired: Bool {
        usage?.issues?.contains(where: { $0.provider == "claude-desktop" && $0.code == "permission_required" }) == true
    }
}

/// A native client for the local engine. It never starts another HID connection.
@MainActor final class BackendClient: ObservableObject {
    @Published private(set) var state: DashboardState?
    @Published var errorMessage: String?
    @Published private(set) var busy = false
    @Published private(set) var diagnostics: [String: Any] = [:]
    let service: BackendService
    private var pollTask: Task<Void, Never>?
    private var connectionError = false
    private let session: URLSession

    init(service: BackendService) {
        self.service = service
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 4
        config.timeoutIntervalForResource = 8
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.httpShouldSetCookies = false
        config.urlCache = nil
        config.urlCredentialStorage = nil
        session = URLSession(configuration: config, delegate: RejectRedirects(), delegateQueue: nil)
    }

    func start() {
        guard pollTask == nil else { return }
        service.start()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.refresh()
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
        }
    }

    func stop() {
        pollTask?.cancel()
        pollTask = nil
        service.stop()
    }

    private func request(_ path: String, method: String = "GET", body: [String: Any]? = nil) throws -> URLRequest {
        guard let token = service.token, !token.isEmpty else { throw ClientError.notReady }
        guard service.baseURL.scheme == "http", service.baseURL.host == "127.0.0.1", let port = service.baseURL.port, (1...65535).contains(port),
              let url = URL(string: path, relativeTo: service.baseURL)?.absoluteURL,
              url.scheme == "http", url.host == "127.0.0.1", url.port == port else { throw ClientError.invalidURL }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue(token, forHTTPHeaderField: "X-StreamDock-Native-Token")
        if method != "GET" {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            let origin = "\(service.baseURL.scheme ?? "http")://\(service.baseURL.host ?? "127.0.0.1"):\(service.baseURL.port ?? 4174)"
            request.setValue(origin, forHTTPHeaderField: "Origin")
            request.httpBody = try JSONSerialization.data(withJSONObject: body ?? [:])
        }
        return request
    }

    func refresh() async {
        guard service.token != nil else { state = nil; return }
        do {
            let (data, response) = try await session.data(for: request("/api/status"))
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw ClientError.response }
            state = try JSONDecoder().decode(DashboardState.self, from: data)
            if connectionError { errorMessage = nil; connectionError = false }
        } catch {
            state = nil
            errorMessage = "앱 엔진에 연결할 수 없습니다. 연결 상태를 확인하세요."
            connectionError = true
        }
    }

    func press(_ key: DeckKey) async {
        guard !busy, key.disabled != true, key.action != "none", let revision = state?.deck?.revision else { return }
        errorMessage = nil
        busy = true
        defer { busy = false }
        do {
            let (data, response) = try await session.data(for: request("/api/press", method: "POST", body: ["index": key.index, "revision": revision]))
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if status == 409 {
                await refresh()
                errorMessage = "화면이 바뀌었습니다. 다시 눌러 주세요."
                return
            }
            guard status == 200 else {
                let responseMessage = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["message"] as? String
                throw ClientError.server(responseMessage ?? "버튼 동작을 완료하지 못했습니다.")
            }
            await refresh()
        } catch let ClientError.server(message) {
            errorMessage = message
        } catch {
            errorMessage = "버튼 동작을 완료하지 못했습니다."
        }
    }

    func saveSettings(_ body: [String: Any]) async throws {
        let (data, response) = try await session.data(for: request("/api/native/settings", method: "POST", body: body))
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else {
            let message = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["message"] as? String
            throw ClientError.server(message ?? "설정을 저장하지 못했습니다.")
        }
        await refresh()
    }

    func refreshStatus() async {
        guard !busy else { return }
        busy = true
        errorMessage = nil
        defer { busy = false }
        do {
            let (_, response) = try await session.data(for: request("/api/refresh", method: "POST"))
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw ClientError.response }
            await refresh()
        } catch {
            errorMessage = "상태를 갱신하지 못했습니다."
        }
    }

    /// After the settings window saved shortcuts.json, asks the backend to re-read it
    /// and redraw (#48). The request carries no shortcut content.
    func reloadShortcuts() async -> Bool {
        do {
            let (_, response) = try await session.data(for: request("/api/refresh", method: "POST"))
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { return false }
            await refresh()
            return true
        } catch {
            return false
        }
    }

    func refreshUsage() async {
        do {
            let (_, response) = try await session.data(for: request("/api/usage/refresh", method: "POST"))
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw ClientError.response }
            await refresh()
        } catch { errorMessage = "사용량을 갱신하지 못했습니다." }
    }

    func loadDiagnostics() async {
        do {
            let (data, response) = try await session.data(for: request("/api/native/diagnostics"))
            guard (response as? HTTPURLResponse)?.statusCode == 200,
                  let value = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
            diagnostics = value
        } catch { diagnostics = [:] }
    }

    func loadProvider(_ kind: String) async throws -> [String: Any] {
        guard ["market", "parcels", "remote", "credits"].contains(kind) else { throw ClientError.response }
        let (data, response) = try await session.data(for: request("/api/native/providers/\(kind)"))
        guard (response as? HTTPURLResponse)?.statusCode == 200,
              let value = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw ClientError.response }
        return value
    }

    func saveProvider(_ kind: String, revision: String, patch: [String: Any]) async throws -> [String: Any] {
        guard ["market", "parcels", "remote", "credits"].contains(kind) else { throw ClientError.response }
        let (data, response) = try await session.data(for: request("/api/native/providers/\(kind)", method: "POST", body: ["revision": revision, "patch": patch]))
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let responseObject = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        if status == 409 {
            switch responseObject?["code"] as? String {
            case "busy": throw ClientError.server("다른 작업이 진행 중입니다. 잠시 뒤 다시 시도하세요.")
            case "identity_changed": throw ClientError.server("이 항목의 식별자를 직접 변경할 수 없습니다. 기존 항목을 삭제하고 새 항목을 추가하세요.")
            case "rows_changed": throw ClientError.server("항목 목록이 변경됐습니다. 다시 불러와 삭제 대상을 확인하세요.")
            default: throw ClientError.server("설정이 다른 곳에서 변경됐습니다. 다시 불러온 뒤 수정하세요.")
            }
        }
        guard status == 200, let value = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            let message = responseObject?["message"] as? String
            throw ClientError.server(message ?? "설정을 저장하지 못했습니다.")
        }
        return value
    }
}

enum ClientError: LocalizedError {
    case notReady, invalidURL, response
    case server(String)
    var errorDescription: String? {
        switch self {
        case .server(let text): return text
        case .notReady: return "앱 엔진이 준비되지 않았습니다."
        default: return "요청을 완료하지 못했습니다."
        }
    }
}
