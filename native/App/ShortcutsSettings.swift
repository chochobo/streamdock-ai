import AppKit
import SwiftUI
import UniformTypeIdentifiers

// Settings page for ~/.config/streamdock-ai/shortcuts.json (#48). The window
// reads and writes the file itself (ShortcutsFile); the backend only gets a
// content-free refresh afterwards.

private let typeNames: [String: String] = ["app": "앱", "url": "링크", "text": "문구", "command": "명령", "system": "시스템 키"]
private let systemNames: [String: String] = ["volume-up": "볼륨 올리기", "volume-down": "볼륨 내리기", "mute": "음소거 전환", "display-sleep": "화면 끄기", "screensaver": "화면보호기 시작"]

/// Editing state, owned by the main window so unsaved edits survive switching sidebar pages.
@MainActor final class ShortcutsEditorModel: ObservableObject {
    @Published var document = ShortcutsDocument.empty()
    @Published var loadError: String?
    @Published var selection: ShortcutEntry.ID?
    /// Set by a refused save; the footer then lists the live problems until they are fixed.
    @Published var showProblems = false
    @Published var message: String?
    @Published private(set) var saving = false
    @Published private(set) var loaded = false
    private var loadedData: Data?
    private var baseline: Data?
    private let file = ShortcutsFile(url: ShortcutsFile.defaultURL)

    var dirty: Bool { loaded && (try? document.serialized()) != baseline }

    func load() {
        showProblems = false
        message = nil
        do {
            let result = try file.load()
            document = result.document
            loadedData = result.data
            baseline = try result.document.serialized()
            loadError = nil
            selection = document.items.first?.id
        } catch {
            loadError = error.localizedDescription
            baseline = nil
            document = .empty()
            selection = nil
        }
        loaded = true
    }

    func save(client: BackendClient) async {
        guard document.problems().isEmpty else {
            showProblems = true
            message = "고칠 항목이 있어 저장하지 않았습니다."
            return
        }
        saving = true
        defer { saving = false }
        do {
            let written = try file.save(document, expecting: loadedData)
            loadedData = written
            baseline = written
            showProblems = false
        } catch {
            message = error.localizedDescription
            return
        }
        // The file is already replaced; the device refresh runs whatever happened above.
        let applied = await client.reloadShortcuts()
        message = applied ? "저장했습니다. 기기의 바로가기 화면에 반영됩니다." : "저장했습니다. 앱 엔진에 연결되지 않아 기기에는 다음에 연결될 때 반영됩니다."
    }

    /// Device shown in the placement grid, its open page, and pages added but still empty.
    @Published var gridModel = DeviceGrid.xl.model
    @Published var page = 1
    /// Pages shown as tabs per device even when empty (added with +); never saved.
    @Published var openedPages: [String: Int] = [:]

    func add(_ entry: ShortcutEntry) {
        var entry = entry
        // On a device where the user places keys, a new key gets a visible cell right away.
        for grid in DeviceGrid.all where document.usesGrid(grid) {
            if let place = document.firstFreePlace(on: grid) { entry.setPlace(place, on: grid) }
        }
        document.items.append(entry)
        selection = entry.id
        message = nil
    }

    func removeSelected() {
        guard let id = selection, let index = document.items.firstIndex(where: { $0.id == id }) else { return }
        document.items.remove(at: index)
        selection = document.items.indices.contains(index) ? document.items[index].id : document.items.last?.id
    }

    /// Looks the item up by id on every read and write, so a late field commit after a
    /// reorder or delete can never land on a different item.
    func binding(for id: ShortcutEntry.ID) -> Binding<ShortcutEntry> {
        Binding(
            get: { [weak self] in self?.document.items.first { $0.id == id } ?? ShortcutEntry(raw: NSNull()) },
            set: { [weak self] value in
                guard let self, let index = self.document.items.firstIndex(where: { $0.id == id }) else { return }
                self.document.items[index] = value
            }
        )
    }
}

struct ShortcutsSettingsView: View {
    @ObservedObject var client: BackendClient
    @ObservedObject var model: ShortcutsEditorModel
    @State private var confirmReload = false
    @State private var showGrid = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header.padding([.horizontal, .top], 20).padding(.bottom, 12)
            Divider()
            if let loadError = model.loadError {
                VStack(alignment: .leading, spacing: 10) {
                    Label(loadError, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange).textSelection(.enabled)
                    Text("파일을 직접 고친 뒤 다시 불러오세요. 이 상태에서는 설정 창이 파일을 덮어쓰지 않습니다.").font(.callout).foregroundStyle(.secondary)
                    Button("다시 불러오기") { model.load() }
                }
                .padding(20)
                Spacer()
            } else {
                HStack(spacing: 0) {
                    itemList.frame(width: 280)
                    Divider()
                    if showGrid {
                        ShortcutsGridView(model: model, edit: { model.selection = $0; showGrid = false })
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                    } else {
                        editor.frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                }
            }
            Divider()
            footer.padding(12)
        }
        .onAppear { if !model.loaded { model.load() } }
        .confirmationDialog("저장하지 않은 변경을 버리고 파일을 다시 불러올까요?", isPresented: $confirmReload) {
            Button("버리고 다시 불러오기", role: .destructive) { model.load() }
            Button("취소", role: .cancel) {}
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("바로가기").font(.largeTitle.bold())
            Text("기기의 `기능` → `바로가기` 화면에 나올 키를 고칩니다. 저장하면 기기 화면에 바로 반영됩니다.")
                .foregroundStyle(.secondary)
            Toggle("내장 시스템 키 표시 (볼륨 +, 볼륨 −, 음소거, 화면끄기, 보호기)", isOn: Binding(get: { model.document.builtins }, set: { model.document.builtins = $0 }))
                .disabled(model.loadError != nil)
            Text(capacityText).font(.caption).foregroundStyle(.secondary)
            Picker("보기", selection: $showGrid) { Text("항목 편집").tag(false); Text("배치(페이지·칸)").tag(true) }
                .pickerStyle(.segmented).frame(width: 260).disabled(model.loadError != nil)
        }
    }

    private var capacityText: String {
        let total = model.document.editableCount + (model.document.builtins ? ShortcutsLimits.systemActions.count : 0)
        let xlPages = max(1, Int((Double(total) / 26).rounded(.up)))
        return "키 \(total)개 · 한 쪽에 XL은 26개, 293S는 12개가 들어가고 넘치면 다음 쪽으로 이어집니다(XL 기준 \(xlPages)쪽). 내장 키는 내 항목 뒤에 붙습니다."
    }

    private var itemList: some View {
        VStack(spacing: 0) {
            List(selection: $model.selection) {
                ForEach(model.document.items) { entry in
                    // In the grid view a row can be dragged onto a cell (#51); otherwise rows reorder.
                    if showGrid && entry.isEditable {
                        ShortcutRow(entry: entry).tag(entry.id).draggable(ShortcutsGridView.payload(.item(entry.id)))
                    } else {
                        ShortcutRow(entry: entry).tag(entry.id)
                    }
                }
                // In the grid view rows are dragged onto cells instead; reordering happens on the grid.
                .onMove(perform: showGrid ? nil : { model.document.items.move(fromOffsets: $0, toOffset: $1) })
                .onDelete { model.document.items.remove(atOffsets: $0) }
            }
            .overlay {
                if model.document.items.isEmpty {
                    Text("아직 바로가기가 없습니다.\n아래 + 로 추가하세요.").multilineTextAlignment(.center).foregroundStyle(.secondary)
                }
            }
            Divider()
            HStack(spacing: 6) {
                Menu {
                    Button("앱…") { addApp() }
                    ForEach(["url", "text", "command", "system"], id: \.self) { type in
                        Button(typeNames[type] ?? type) { model.add(ShortcutEntry(type: type)) }
                    }
                } label: { Image(systemName: "plus") }
                .menuStyle(.borderlessButton).fixedSize()
                .disabled(model.document.editableCount >= ShortcutsLimits.maxItems)
                Button { model.removeSelected() } label: { Image(systemName: "minus") }
                    .buttonStyle(.borderless).disabled(model.selection == nil)
                Spacer()
                Text("끌어서 순서 변경").font(.caption).foregroundStyle(.secondary)
            }.padding(8)
        }
    }

    @ViewBuilder private var editor: some View {
        if let id = model.selection, model.document.items.contains(where: { $0.id == id }) {
            ShortcutEditor(entry: model.binding(for: id)).id(id)
        } else {
            Text("왼쪽 목록에서 항목을 고르세요.").foregroundStyle(.secondary).frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private var footer: some View {
        let problems = model.showProblems ? model.document.problems() : []
        return HStack(alignment: .top) {
            VStack(alignment: .leading, spacing: 3) {
                ForEach(problems.prefix(5), id: \.self) { Text($0).foregroundStyle(.red) }
                if problems.count > 5 { Text("그 밖에 \(problems.count - 5)개").foregroundStyle(.red) }
                if let message = model.message, !(model.showProblems && problems.isEmpty) { Text(message).foregroundStyle(.secondary) }
            }.font(.callout).textSelection(.enabled)
            Spacer()
            Button("다시 불러오기") { if model.dirty { confirmReload = true } else { model.load() } }.disabled(model.saving)
            Button("저장") { Task { await model.save(client: client) } }
                .keyboardShortcut(.defaultAction)
                .disabled(model.saving || model.loadError != nil || !model.dirty)
        }
    }

    private func addApp() {
        guard let url = pickApp() else { return }
        var entry = ShortcutEntry(type: "app")
        entry.set("app", url.path)
        entry.set("label", String(url.deletingPathExtension().lastPathComponent.prefix(ShortcutsLimits.maxLabel)))
        model.add(entry)
    }
}

private struct ShortcutRow: View {
    var entry: ShortcutEntry

    var body: some View {
        HStack(spacing: 8) {
            ShortcutIcon(entry: entry).frame(width: 24, height: 24)
            VStack(alignment: .leading, spacing: 1) {
                Text(title).lineLimit(1)
                Text(subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer()
            if entry.isEditable && !ShortcutsValidation.problems(entry.raw).isEmpty {
                Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange).help("고칠 항목이 있습니다")
            }
        }
    }

    private var title: String {
        guard entry.isEditable else { return entry.string("label").isEmpty ? "알 수 없는 항목" : entry.string("label") }
        return entry.string("label").isEmpty ? "(이름 없음)" : entry.string("label")
    }

    private var subtitle: String {
        guard entry.isEditable, let type = entry.type else { return "보존만 함 · 기기에 나오지 않음" }
        let name = typeNames[type] ?? type
        switch type {
        case "app": return "\(name) · \(URL(fileURLWithPath: entry.string("app")).deletingPathExtension().lastPathComponent)"
        case "url": return "\(name) · \(entry.string("url"))"
        case "command": return "\(name) · 길게 눌러 실행"
        case "system": return "\(name) · \(systemNames[entry.string("system")] ?? entry.string("system"))"
        default: return name
        }
    }
}

/// The item's own `icon` image if set, the app's icon for app items, otherwise a symbol.
struct ShortcutIcon: View {
    var entry: ShortcutEntry

    var body: some View {
        if let image {
            Image(nsImage: image).resizable().scaledToFit()
        } else {
            Image(systemName: symbol).font(.system(size: 15)).foregroundStyle(.secondary).frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private var image: NSImage? {
        let icon = entry.string("icon")
        if icon.hasPrefix("/"), let image = ImageCache.picture(icon) { return image }
        guard entry.type == "app" else { return nil }
        return ImageCache.appIcon(entry.string("app"))
    }

    private var symbol: String {
        switch entry.type {
        case "app": return "app"
        case "url": return "link"
        case "text": return "text.quote"
        case "command": return "terminal"
        case "system": return "speaker.wave.2"
        default: return "questionmark.square.dashed"
        }
    }
}

/// Pictures and app icons for the list, loaded once per path instead of on every redraw.
/// A picture replaced at the same path shows again after the app restarts.
@MainActor private enum ImageCache {
    private static var pictures: [String: NSImage?] = [:]
    private static var apps: [String: NSImage?] = [:]

    static func picture(_ path: String) -> NSImage? {
        if let cached = pictures[path] { return cached }
        let image = NSImage(contentsOfFile: path)
        pictures[path] = image
        return image
    }

    static func appIcon(_ value: String) -> NSImage? {
        if let cached = apps[value] { return cached }
        let image = appPath(value).map { NSWorkspace.shared.icon(forFile: $0) }
        apps[value] = image
        return image
    }
}

/// `open -a` accepts a path or a name; find the bundle for either so the list can show its icon.
private func appPath(_ value: String) -> String? {
    let name = value.trimmingCharacters(in: .whitespaces)
    guard !name.isEmpty else { return nil }
    if name.hasPrefix("/") { return FileManager.default.fileExists(atPath: name) ? name : nil }
    let bundle = name.hasSuffix(".app") ? name : "\(name).app"
    let roots = ["/Applications", "/System/Applications", "/System/Applications/Utilities", "/Applications/Utilities",
                 FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications").path]
    return roots.map { "\($0)/\(bundle)" }.first { FileManager.default.fileExists(atPath: $0) }
}

private func pickApp() -> URL? {
    let panel = NSOpenPanel()
    panel.title = "바로가기로 열 앱 선택"
    panel.allowedContentTypes = [.applicationBundle]
    panel.directoryURL = URL(fileURLWithPath: "/Applications")
    panel.canChooseDirectories = false
    panel.allowsMultipleSelection = false
    return panel.runModal() == .OK ? panel.url : nil
}

private func pickFile(title: String, types: [UTType], directory: String? = nil) -> URL? {
    let panel = NSOpenPanel()
    panel.title = title
    if !types.isEmpty { panel.allowedContentTypes = types }
    if let directory { panel.directoryURL = URL(fileURLWithPath: directory) }
    panel.canChooseDirectories = false
    panel.allowsMultipleSelection = false
    panel.treatsFilePackagesAsDirectories = types.isEmpty
    return panel.runModal() == .OK ? panel.url : nil
}

private struct ShortcutEditor: View {
    @Binding var entry: ShortcutEntry

    var body: some View {
        Form {
            if entry.isEditable {
                Section {
                    Picker("종류", selection: Binding(get: { entry.type ?? "" }, set: { entry.changeType(to: $0) })) {
                        ForEach(ShortcutsLimits.types, id: \.self) { Text(typeNames[$0] ?? $0).tag($0) }
                    }
                    TextField("이름", text: field("label"), prompt: Text("키에 보일 이름"))
                    Text("키에는 한 줄에 한글 약 4자, 두 줄까지 보입니다. (\(entry.string("label").count)/\(ShortcutsLimits.maxLabel)자)")
                        .font(.caption).foregroundStyle(.secondary)
                    TextField("설명 (선택)", text: optionalField("caption"), prompt: Text("이름 아래 작은 글씨"))
                }
                Section(typeNames[entry.type ?? ""] ?? "") { typeFields }
                Section("아이콘 (선택)") { iconFields }
                let problems = ShortcutsValidation.problems(entry.raw)
                if !problems.isEmpty {
                    Section {
                        ForEach(problems, id: \.self) { Label($0, systemImage: "exclamationmark.circle").foregroundStyle(.red) }
                    }
                }
            } else {
                Section("알 수 없는 항목") {
                    Text("이 설정 창이 모르는 형식이라 고칠 수 없습니다. 파일에는 그대로 남고, 기기에는 나오지 않습니다(건너뜀으로 셉니다). 필요 없으면 목록에서 지우세요.")
                        .foregroundStyle(.secondary)
                    Text(rawText).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                }
            }
        }
        .formStyle(.grouped)
    }

    @ViewBuilder private var typeFields: some View {
        switch entry.type {
        case "app":
            HStack {
                TextField("앱", text: field("app"), prompt: Text("/Applications/Safari.app 또는 앱 이름"))
                Button("선택…") { if let url = pickApp() { entry.set("app", url.path) } }
            }
            Text("`open -a`로 엽니다. 경로는 \(ShortcutsLimits.maxApp)자까지입니다.").font(.caption).foregroundStyle(.secondary)
        case "url":
            TextField("링크", text: field("url"), prompt: Text("https://…"))
            Text("http, https, mailto 주소를 기본 앱으로 엽니다.").font(.caption).foregroundStyle(.secondary)
        case "text":
            TextEditor(text: field("text")).font(.body).frame(minHeight: 90)
            Toggle("붙여넣은 뒤 Return 누르기", isOn: Binding(get: { entry.submit }, set: { entry.set("submit", $0) }))
            Text("클립보드를 덮어쓰고 앞에 있는 창에 붙여넣습니다. 손쉬운 사용 권한이 필요합니다. 기기 키로만 실행됩니다.")
                .font(.caption).foregroundStyle(.secondary)
        case "command":
            HStack {
                TextField("실행 파일", text: argument(0), prompt: Text("/usr/bin/…"))
                Button("선택…") { if let url = pickFile(title: "실행 파일 선택", types: [], directory: "/usr/bin") { setArgument(0, url.path) } }
            }
            ForEach(1..<max(1, entry.command.count), id: \.self) { index in
                HStack {
                    TextField("인자 \(index)", text: argument(index))
                    Button { removeArgument(index) } label: { Image(systemName: "minus.circle") }.buttonStyle(.borderless)
                }
            }
            Button("인자 추가") { entry.set("command", entry.command + [""]) }
                .disabled(entry.command.count >= ShortcutsLimits.maxArgs)
            Text("셸 없이 직접 실행합니다. 기기 키를 0.8초 이상 길게 눌러야 실행되고, 10초가 지나면 중단합니다.")
                .font(.caption).foregroundStyle(.secondary)
        case "system":
            Picker("동작", selection: field("system")) {
                ForEach(ShortcutsLimits.systemActions, id: \.self) { Text(systemNames[$0] ?? $0).tag($0) }
            }
        default:
            EmptyView()
        }
    }

    @ViewBuilder private var iconFields: some View {
        let path = entry.string("icon")
        HStack {
            if path.hasPrefix("/"), let image = ImageCache.picture(path) {
                Image(nsImage: image).resizable().scaledToFit().frame(width: 32, height: 32)
            }
            TextField("이미지", text: optionalField("icon"), prompt: Text("비워 두면 자동 아이콘"))
            Button("선택…") { if let url = pickFile(title: "아이콘 이미지 선택", types: [.png, .jpeg, .gif, .webP, .svg, .ico]) { entry.set("icon", url.path) } }
            Button("지우기") { entry.set("icon", nil) }.disabled(entry.fields?["icon"] == nil)
        }
        Text("PNG·JPEG·GIF·WebP·SVG·ICO 파일(1MB 이하)을 자동 아이콘 대신 키에 씁니다. 파일이 없거나 쓸 수 없으면 기기에서는 글자 키로 나옵니다.")
            .font(.caption).foregroundStyle(.secondary)
    }

    private var rawText: String {
        guard JSONSerialization.isValidJSONObject([entry.raw]),
              let data = try? JSONSerialization.data(withJSONObject: entry.raw, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes, .fragmentsAllowed]) else { return String(describing: entry.raw) }
        return String(decoding: data, as: UTF8.self)
    }

    private func field(_ key: String) -> Binding<String> {
        Binding(get: { entry.string(key) }, set: { entry.set(key, $0) })
    }

    private func optionalField(_ key: String) -> Binding<String> {
        Binding(get: { entry.string(key) }, set: { entry.setOptional(key, $0) })
    }

    // Arguments are edited through index-checked bindings so removing one cannot crash a field.
    private func argument(_ index: Int) -> Binding<String> {
        Binding(get: { entry.command.indices.contains(index) ? entry.command[index] : "" }, set: { setArgument(index, $0) })
    }

    private func setArgument(_ index: Int, _ value: String) {
        var argv = entry.command
        if argv.isEmpty { argv = [""] }
        guard argv.indices.contains(index) else { return }
        argv[index] = value
        entry.set("command", argv)
    }

    private func removeArgument(_ index: Int) {
        var argv = entry.command
        guard argv.indices.contains(index), index > 0 else { return }
        argv.remove(at: index)
        entry.set("command", argv)
    }
}
