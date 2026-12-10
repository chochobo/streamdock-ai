import SwiftUI

// Device-shaped grid for placing shortcuts on exact pages and cells (#51).
// Dimmed keys are placed automatically; the first drag on a device pins them all,
// so the grid the user sees is what gets saved.

struct ShortcutsGridView: View {
    @ObservedObject var model: ShortcutsEditorModel
    var edit: (UUID) -> Void
    @State private var confirmDelete = false

    private var grid: DeviceGrid { DeviceGrid.all.first { $0.model == model.gridModel } ?? .xl }

    var body: some View {
        let grid = grid
        let arranged = model.document.arrangement(on: grid)
        let computed = max(1, (arranged.order.count + grid.cap - 1) / grid.cap)
        let pages = min(ShortcutPlacement.maxPages, max(computed, model.openedPages[grid.model, default: 0]))
        let page = min(max(1, model.page), pages)
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Picker("기기", selection: $model.gridModel) { ForEach(DeviceGrid.all) { Text($0.name).tag($0.model) } }
                        .pickerStyle(.segmented).frame(width: 200)
                    Spacer()
                    Button("모두 자리 고정") { model.document.pinAll(on: grid) }
                        .disabled(arranged.auto.isEmpty)
                        .help("흐리게 보이는 자동 배치 키를 지금 보이는 칸에 고정합니다.")
                }
                HStack(spacing: 6) {
                    ForEach(1...pages, id: \.self) { number in
                        Button("\(number)쪽") { model.page = number }
                            .buttonStyle(.bordered).tint(number == page ? .accentColor : nil)
                    }
                    Button { model.openedPages[grid.model] = pages + 1; model.page = pages + 1 } label: { Image(systemName: "plus") }
                        .disabled(pages >= ShortcutPlacement.maxPages).help("쪽 추가")
                    Spacer()
                    // Only a page holding placed keys, or an empty page added with +, can be deleted.
                    Button("이 쪽 삭제") { confirmDelete = true }.disabled(pages <= 1 || (page <= computed && !model.document.usesGrid(grid)))
                }
                VStack(spacing: 6) {
                    ForEach(0..<grid.rows, id: \.self) { row in
                        HStack(spacing: 6) {
                            ForEach(0..<grid.cols, id: \.self) { col in
                                cell(index: row * grid.cols + col, page: page, grid: grid, arranged: arranged)
                            }
                        }
                    }
                }
                unplaceZone
                Text("끌어서 칸을 옮기고, 놓인 키 위에 놓으면 자리를 바꿉니다. 흐린 키는 자동 배치(위치 없음)라 다른 키 뒤로 밀릴 수 있습니다. 처음 끌어 놓으면 이 기기의 모든 키가 지금 자리에 고정됩니다. 회색 칸은 요약·뒤로·이전·다음 키라 쓸 수 없습니다.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                if model.document.usesGrid(grid) && !arranged.auto.isEmpty {
                    Text("흐린 키 \(arranged.auto.count)개는 아직 자리가 고정되지 않았습니다(\(ShortcutPlacement.maxPages)쪽을 넘거나 위치가 잘못된 키 포함).")
                        .font(.caption).foregroundStyle(.orange)
                }
                if arranged.misplaced > 0 {
                    Label("위치를 쓸 수 없는 항목 \(arranged.misplaced)개가 자동 배치로 표시됩니다. 저장하려면 고치세요.", systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
                }
            }.padding(16)
        }
        .confirmationDialog("\(page)쪽을 삭제할까요?", isPresented: $confirmDelete) {
            Button("삭제", role: .destructive) { deletePage(page, pages: pages, computed: computed, grid: grid) }
            Button("취소", role: .cancel) {}
        } message: { Text("이 쪽에 놓은 키는 자동 배치로 돌아가고, 뒤쪽은 한 쪽씩 앞으로 당겨집니다.") }
    }

    @ViewBuilder
    private func cell(index: Int, page: Int, grid: DeviceGrid, arranged: (order: [GridKey?], misplaced: Int, auto: Set<GridKey>)) -> some View {
        if let slot = grid.content.firstIndex(of: index) {
            let position = (page - 1) * grid.cap + slot
            let key = position < arranged.order.count ? arranged.order[position] : nil
            GridCell(document: model.document, key: key, auto: key.map(arranged.auto.contains) ?? false, selected: key == model.selection.map(GridKey.item))
                .onTapGesture { if case .item(let id)? = key { model.selection = id } }
                .contextMenu {
                    if case .item(let id)? = key {
                        Button("편집") { edit(id) }
                        Button("배치 안 함") { unplace(id) }
                    }
                }
                .dropDestination(for: String.self) { payloads, _ in
                    guard let dropped = payloads.first.flatMap(Self.key(from:)) else { return false }
                    model.document.move(dropped, to: position, on: grid)
                    return true
                }
        } else {
            Text(grid.lockedName(index)).font(.caption).foregroundStyle(.secondary)
                .frame(width: 64, height: 64).background(Color.gray.opacity(0.15), in: RoundedRectangle(cornerRadius: 8))
        }
    }

    private var unplaceZone: some View {
        Label("여기에 놓으면 배치 안 함(자동 배치로)", systemImage: "tray")
            .font(.callout).foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, minHeight: 36)
            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(style: StrokeStyle(lineWidth: 1, dash: [4])).foregroundStyle(.secondary))
            .dropDestination(for: String.self) { payloads, _ in
                guard case .item(let id)? = payloads.first.flatMap(Self.key(from:)) else { return false }
                unplace(id)
                return true
            }
    }

    private func unplace(_ id: UUID) {
        guard let index = model.document.items.firstIndex(where: { $0.id == id }) else { return }
        model.document.items[index].setPlace(nil, on: grid)
    }

    private func deletePage(_ page: Int, pages: Int, computed: Int, grid: DeviceGrid) {
        if page <= computed { model.document.deletePage(page, on: grid) }
        // One tab goes away, never two.
        model.openedPages[grid.model] = pages - 1
        model.page = max(1, min(page, pages - 1))
    }

    static func payload(_ key: GridKey) -> String {
        switch key {
        case .item(let id): return "item:\(id.uuidString)"
        case .builtin(let system): return "builtin:\(system)"
        }
    }

    static func key(from payload: String) -> GridKey? {
        if payload.hasPrefix("item:"), let id = UUID(uuidString: String(payload.dropFirst(5))) { return .item(id) }
        if payload.hasPrefix("builtin:") { return .builtin(String(payload.dropFirst(8))) }
        return nil
    }
}

private struct GridCell: View {
    var document: ShortcutsDocument
    var key: GridKey?
    var auto: Bool
    var selected: Bool

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 8)
        Group {
            if let key {
                VStack(spacing: 3) {
                    icon(key).frame(width: 26, height: 26)
                    Text(label(key)).font(.caption2).lineLimit(2).multilineTextAlignment(.center)
                }
                .padding(4)
                .frame(width: 64, height: 64)
                .background(Color(red: 0.05, green: 0.08, blue: 0.11), in: shape)
                .foregroundStyle(.white)
                .opacity(auto ? 0.45 : 1)
                .overlay { if auto { Text("자동").font(.system(size: 8, weight: .bold)).padding(2).background(.black.opacity(0.6)).foregroundStyle(.white).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing) } }
                .draggable(ShortcutsGridView.payload(key))
            } else {
                Color.clear.frame(width: 64, height: 64).overlay(shape.strokeBorder(Color.secondary.opacity(0.4), style: StrokeStyle(lineWidth: 1, dash: [3])))
            }
        }
        .overlay(shape.strokeBorder(Color.accentColor, lineWidth: selected ? 2 : 0))
    }

    @ViewBuilder private func icon(_ key: GridKey) -> some View {
        switch key {
        case .item(let id):
            if let entry = document.items.first(where: { $0.id == id }) { ShortcutIcon(entry: entry) }
        case .builtin:
            Image(systemName: "speaker.wave.2").font(.system(size: 15))
        }
    }

    private func label(_ key: GridKey) -> String {
        switch key {
        case .item(let id): return document.items.first { $0.id == id }?.string("label") ?? ""
        case .builtin(let system): return ShortcutsDocument.builtinKeys.first { $0.system == system }?.label ?? system
        }
    }
}
