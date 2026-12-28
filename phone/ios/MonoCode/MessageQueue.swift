import MonoCore
import SwiftUI

final class QueueState: ObservableObject {
    @Published private(set) var rows: [QueuedRow] = []
    @Published private(set) var paused = false
    /// A question wants the room more than the queue does.
    @Published private(set) var asking = false
    @Published var pending: Set<String> = []
    private var messages: [QueuedMessage] = []
    private var harness = ""
    private var working = false

    var heading: String { MessageQueueKt.queueTitle(count: Int32(rows.count), status: paused ? "paused" : nil) }

    func update(messages: [QueuedMessage], status: String?, harness: String, working: Bool, asking: Bool = false)
    {
        if self.asking != asking { self.asking = asking }
        let held = status == "paused"
        if paused != held { paused = held }
        guard self.messages != messages || self.harness != harness || self.working != working else { return }
        self.messages = messages
        self.harness = harness
        self.working = working
        let next = MessageQueueKt.queuedRows(messages: messages, harness: harness, working: working)
        if rows != next { rows = next }
    }
}

/// What runs and what waits, on one line, with the waiting messages under it.
struct WaitingTray: View {
    @ObservedObject var queue: QueueState
    @ObservedObject var background: RunningState
    let online: Bool
    let available: CGFloat
    let act: (String, Bool) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var textSize
    /// What the person chose. Until then it folds while a question is open.
    @LocalState private var choice: Bool?

    /// One message has nothing to fold, and a refused one must stay in sight.
    private var folds: Bool { queue.rows.count > 1 && refused == nil }
    private var refused: String? { queue.rows.first { $0.error != nil }?.id }
    private var folded: Bool { folds && (choice ?? queue.asking) }
    private var running: Bool { online && !background.jobs.isEmpty }
    /// The largest text has no room for both on one line.
    private var stacked: Bool { textSize.isAccessibilitySize }

    var body: some View {
        VStack(spacing: 0) {
            if running || !queue.rows.isEmpty {
                let line = stacked ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0)) : AnyLayout(HStackLayout(spacing: 0))
                line {
                    if running {
                        RunningButton(state: background)
                    }
                    if queue.rows.isEmpty {
                        Color.clear.frame(maxWidth: .infinity, maxHeight: 0)
                    } else if folds {
                        Button { choice = !folded } label: { heading }
                            .buttonStyle(ChatButtonStyle())
                            .accessibilityValue(folded ? "Hidden" : "Shown")
                            .accessibilityIdentifier("queue-fold")
                    } else {
                        heading
                    }
                }
            }
            if !queue.rows.isEmpty && !folded {
                WaitingList(state: queue, refused: refused, online: online, available: available, act: act)
            }
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: queue.rows.isEmpty)
        // The next batch opens unfolded.
        .onChange(of: queue.rows.isEmpty) { _, empty in
            if empty { choice = nil }
        }
    }

    private var heading: some View {
        HStack(spacing: 6) {
            if queue.paused {
                Image(systemName: "pause.fill").font(.caption2).accessibilityHidden(true)
            }
            Text(verbatim: queue.heading).font(.footnote.weight(.medium))
            Spacer(minLength: 8)
            if folds {
                Image(systemName: "chevron.down")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Mono.textMuted)
                    .rotationEffect(.degrees(folded ? 180 : 0))
                    .frame(width: 44)
                    .accessibilityHidden(true)
            }
        }
        .foregroundStyle(queue.paused ? Mono.needsYou : Mono.textMuted)
        .padding(.leading, running && !stacked ? 8 : 19)
        .padding(.trailing, 1)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

private struct WaitingList: View {
    @ObservedObject var state: QueueState
    let refused: String?
    let online: Bool
    let available: CGFloat
    let act: (String, Bool) -> Void
    @LocalState private var contentHeight: CGFloat = 132

    var body: some View {
        ScrollViewReader { list in
            ScrollView {
                VStack(spacing: 0) {
                    ForEach(Array(state.rows.enumerated()), id: \.element.id) { index, row in
                        WaitingMessage(place: index + 1, row: row, pending: state.pending.contains(row.id),
                                       online: online, act: act)
                    }
                }
                .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { contentHeight = $0 }
            }
            .scrollBounceBehavior(.basedOnSize)
            .onChange(of: refused, initial: true) { _, id in
                if let id { list.scrollTo(id) }
            }
        }
        // A fourth row peeks out, so it is clear that the list scrolls.
        .frame(height: min(contentHeight, 150, max(44, min(available * 0.35, available - 204))))
        .padding(.bottom, 6)
    }
}

private struct WaitingMessage: View {
    let place: Int
    let row: QueuedRow
    let pending: Bool
    let online: Bool
    let act: (String, Bool) -> Void

    private var symbol: String { row.sendNext ? "arrow.up.to.line" : "arrow.up" }

    var body: some View {
        HStack(spacing: 0) {
            if row.send || row.moveUp {
                Menu {
                    if row.send {
                        Button(row.sendLabel, systemImage: symbol) { act(row.id, false) }
                    }
                    if row.moveUp {
                        Button("Move up", systemImage: "chevron.up") { act(row.id, true) }
                            .accessibilityIdentifier("queued-up")
                    }
                } label: {
                    message
                }
                .buttonStyle(.plain)
                .disabled(pending || !online)
                .accessibilityIdentifier("queued-row")
            } else {
                message.accessibilityIdentifier("queued-row")
            }
            if pending {
                Spinner(size: 16)
                    .frame(width: 44, height: 44)
                    .accessibilityElement()
                    .accessibilityLabel("Sending…: \(row.label)")
            } else if row.send {
                Button { act(row.id, false) } label: {
                    // Bare, so that the field's own button stays the main one.
                    Image(systemName: symbol)
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(Mono.textMuted)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(ChatButtonStyle())
                .disabled(!online)
                .opacity(online ? 1 : 0.45)
                .accessibilityLabel("\(row.sendLabel): \(row.label)")
                .accessibilityIdentifier("queued-send")
            }
        }
        .padding(.trailing, 1)
    }

    private var message: some View {
        HStack(alignment: .firstTextBaseline, spacing: 0) {
            Text(verbatim: "\(place)")
                .font(.footnote.weight(.medium).monospacedDigit())
                .foregroundStyle(Mono.textFaint)
                // Under the plus, with the text on the field's own edge.
                .frame(width: 46)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: row.label)
                    .font(.subheadline)
                    .foregroundStyle(Mono.text)
                    .lineLimit(2)
                if let error = row.error {
                    Text(verbatim: error).font(.footnote).foregroundStyle(Mono.error)
                }
            }
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.trailing, 4)
        .padding(.vertical, 5)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}
