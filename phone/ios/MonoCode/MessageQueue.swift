import MonoCore
import SwiftUI

final class QueueState: ObservableObject {
    @Published private(set) var rows: [QueuedRow] = []
    @Published private(set) var heading = "Waiting"
    @Published var pending: Set<String> = []
    private var messages: [QueuedMessage] = []
    private var harness = ""
    private var working = false

    func update(messages: [QueuedMessage], status: String?, harness: String, working: Bool)
    {
        let title = status == "paused" ? "Paused" : "Waiting"
        if heading != title { heading = title }
        guard self.messages != messages || self.harness != harness || self.working != working else { return }
        self.messages = messages
        self.harness = harness
        self.working = working
        let next = MessageQueueKt.queuedRows(messages: messages, harness: harness, working: working)
        if rows != next { rows = next }
    }
}

struct QueueSlot: View {
    @ObservedObject var state: QueueState
    let online: Bool
    let available: CGFloat
    let act: (String, Bool) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @LocalState private var contentHeight: CGFloat = 132

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if !state.rows.isEmpty {
                Text(verbatim: state.heading)
                    .font(.footnote)
                    .foregroundStyle(Mono.textMuted)
                    .padding(.leading, 8)
                    .accessibilityAddTraits(.isHeader)
                ScrollView {
                    VStack(spacing: 0) {
                        ForEach(state.rows, id: \.id) { row in
                            WaitingMessage(row: row, pending: state.pending.contains(row.id), online: online, act: act)
                        }
                    }
                    .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { contentHeight = $0 }
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(height: min(contentHeight, 132, max(44, min(available * 0.35, available - 180))))
                .background(Mono.surface, in: .mono(Mono.radiusField))
            }
        }
        .padding(.horizontal, 12)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: state.rows.isEmpty)
    }
}

private struct WaitingMessage: View {
    let row: QueuedRow
    let pending: Bool
    let online: Bool
    let act: (String, Bool) -> Void
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        let layout = size.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .trailing, spacing: 0))
            : AnyLayout(HStackLayout(spacing: 4))
        layout {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: row.label)
                    .font(.subheadline)
                    .foregroundStyle(Mono.text)
                    .lineLimit(2)
                if let error = row.error {
                    Text(verbatim: error).font(.footnote).foregroundStyle(Mono.error)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.vertical, 3)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("queued-row")
            HStack(spacing: 0) {
                if row.moveUp {
                    Button { act(row.id, true) } label: {
                        Image(systemName: "arrow.up")
                            .foregroundStyle(Mono.textMuted)
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel("Move up: \(row.label)")
                    .accessibilityIdentifier("queued-up")
                }
                if row.send || pending {
                    let title = pending ? "Sending…" : row.sendLabel
                    Button { act(row.id, false) } label: {
                        Text(verbatim: title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Mono.link)
                            .padding(.horizontal, 8)
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel("\(title): \(row.label)")
                    .accessibilityIdentifier("queued-send")
                }
            }
            .buttonStyle(ChatButtonStyle())
            .layoutPriority(1)
            .disabled(pending || !online)
            .opacity(online && !pending ? 1 : 0.45)
        }
        .frame(minHeight: 44)
        .padding(.leading, 14)
        .padding(.trailing, 6)
    }
}
