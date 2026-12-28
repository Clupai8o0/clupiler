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

struct QueueSlot: View {
    @ObservedObject var state: QueueState
    let online: Bool
    let available: CGFloat
    let act: (String, Bool) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(spacing: 0) {
            if !state.rows.isEmpty {
                QueueTray(state: state, online: online, available: available, act: act)
                    .padding(.top, 8)
            }
        }
        .padding(.horizontal, 12)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: state.rows.isEmpty)
    }
}

// Emptying the queue removes the tray, so the next batch opens unfolded.
private struct QueueTray: View {
    @ObservedObject var state: QueueState
    let online: Bool
    let available: CGFloat
    let act: (String, Bool) -> Void
    /// What the person chose. Until then it folds while a question is open.
    @LocalState private var choice: Bool?
    @LocalState private var contentHeight: CGFloat = 132

    /// One message has nothing to fold, and a refused one must stay in sight.
    private var folds: Bool { state.rows.count > 1 && refused == nil }
    private var refused: String? { state.rows.first { $0.error != nil }?.id }

    private var folded: Bool { choice ?? state.asking }

    var body: some View {
        VStack(spacing: 0) {
            if folds {
                Button { choice = !folded } label: { heading }
                    .buttonStyle(ChatButtonStyle())
                    .accessibilityValue(folded ? "Hidden" : "Shown")
                    .accessibilityIdentifier("queue-fold")
            } else {
                heading
            }
            if !folds || !folded {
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
                .padding(.bottom, 4)
            }
        }
        .background(Mono.surface, in: .mono(Mono.radiusField))
        .clipShape(.mono(Mono.radiusField))
    }

    private var heading: some View {
        HStack(spacing: 6) {
            if state.paused {
                Image(systemName: "pause.fill").font(.caption2).accessibilityHidden(true)
            }
            Text(verbatim: state.heading).font(.footnote.weight(.medium))
            Spacer(minLength: 8)
            if folds {
                Image(systemName: "chevron.down")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Mono.textMuted)
                    .rotationEffect(.degrees(folded ? 180 : 0))
                    .frame(width: 30)
                    .accessibilityHidden(true)
            }
        }
        .foregroundStyle(state.paused ? Mono.needsYou : Mono.textMuted)
        .padding(.horizontal, 14)
        .frame(minHeight: 40)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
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
                    RoundIcon(symbol: symbol, size: 30)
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
        .padding(.trailing, 5)
    }

    private var message: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text(verbatim: "\(place)")
                .font(.footnote.weight(.medium).monospacedDigit())
                .foregroundStyle(Mono.textFaint)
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
        .padding(.leading, 14)
        .padding(.trailing, 4)
        .padding(.vertical, 5)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}
