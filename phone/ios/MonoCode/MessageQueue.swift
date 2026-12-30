import MonoCore
import SwiftUI

enum QueueTap {
    case send, moveUp, remove, edit(String)
    /// The editor has to go before it was saved.
    case keep(String)
}

final class QueueState: ObservableObject {
    @Published private(set) var rows: [QueuedRow] = []
    @Published private(set) var paused = false
    /// A question wants the room more than the queue does.
    @Published private(set) var asking = false
    @Published var pending: Set<String> = []
    private var messages: [QueuedMessage] = []
    private var harness = ""
    private var working = false
    /// The computer can change and delete what waits there.
    var editable = false {
        didSet {
            if editable != oldValue { rebuild() }
        }
    }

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
        rebuild()
    }

    private func rebuild()
    {
        let next = MessageQueueKt.queuedRows(messages: messages, harness: harness, working: working, editable: editable)
        if rows != next { rows = next }
    }
}

/// What runs and what waits, on one line, with the waiting messages under it.
struct WaitingTray: View {
    @ObservedObject var queue: QueueState
    @ObservedObject var background: RunningState
    let online: Bool
    let available: CGFloat
    var agents: [HostAgent] = []
    let act: (String, QueueTap) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var textSize
    @LocalState private var editor: QueueEditor?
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
                        RunningButton(state: background, agents: agents)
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
                WaitingList(state: queue, refused: refused, online: online, available: available, act: act) { row in
                    editor = QueueEditor(row)
                }
            }
        }
        // Not on the list, which goes with its last message while the person still types.
        .background {
            Color.clear.sheet(item: $editor) { QueueEditSheet(editor: $0, queue: queue, online: online, act: act) }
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
    let act: (String, QueueTap) -> Void
    let edit: (QueuedRow) -> Void
    @LocalState private var contentHeight: CGFloat = 132

    var body: some View {
        ScrollViewReader { list in
            ScrollView {
                VStack(spacing: 0) {
                    ForEach(Array(state.rows.enumerated()), id: \.element.id) { index, row in
                        WaitingMessage(place: index + 1, row: row, pending: state.pending.contains(row.id),
                                       online: online, act: act, edit: edit)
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
    let act: (String, QueueTap) -> Void
    let edit: (QueuedRow) -> Void

    private var symbol: String { row.sendNext ? "arrow.up.to.line" : "arrow.up" }

    var body: some View {
        HStack(spacing: 0) {
            if row.send || row.moveUp || row.edit || row.remove {
                Menu {
                    if row.send {
                        Button(row.sendLabel, systemImage: symbol) { act(row.id, .send) }
                    }
                    if row.moveUp {
                        Button("Move up", systemImage: "chevron.up") { act(row.id, .moveUp) }
                            .accessibilityIdentifier("queued-up")
                    }
                    if row.edit {
                        Button("Edit", systemImage: "pencil") { edit(row) }
                            .accessibilityIdentifier("queued-edit")
                    }
                    if row.remove {
                        Button("Delete", systemImage: "trash", role: .destructive) { act(row.id, .remove) }
                            .accessibilityIdentifier("queued-delete")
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
                Button { act(row.id, .send) } label: {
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

private final class QueueEditor: NSObject, ObservableObject, Identifiable, UITextViewDelegate {
    let row: QueuedRow
    @Published private(set) var text: String
    weak var field: UITextView?

    init(_ row: QueuedRow)
    {
        self.row = row
        text = row.text
    }

    /// What gets saved. Nil while nothing changed, or while there is nothing to send.
    var change: String? {
        // The field includes marked input the delegate may not have seen yet.
        let now = field?.text ?? text
        guard now != row.text, !ComposerText.message(now).isEmpty || row.canBeBlank else { return nil }
        return now
    }

    func textViewDidChange(_ textView: UITextView)
    {
        text = textView.text
        textView.accessibilityValue = text
    }
}

private struct QueueEditSheet: View {
    @EnvironmentObject private var app: AppState
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var editor: QueueEditor
    @ObservedObject var queue: QueueState
    let online: Bool
    let act: (String, QueueTap) -> Void

    var body: some View {
        let change = editor.change
        let gone = !queue.rows.contains { $0.id == editor.row.id }
        VStack(spacing: 0) {
            HStack {
                Text("Edit message").font(.title2.bold()).accessibilityAddTraits(.isHeader)
                Spacer()
                CloseButton { dismiss() }
            }
            .padding(.leading, 20)
            .padding(.trailing, 14)
            .padding(.top, 24)
            MessageField(delegate: editor, text: editor.text, identifier: "queued-edit-field", label: "Message",
                         insets: UIEdgeInsets(top: 12, left: 20, bottom: 12, right: 20), fills: true, focuses: true) {
                editor.field = $0
            }
            VStack(alignment: .leading, spacing: 10) {
                if gone {
                    Text(verbatim: change == nil ? "This message is no longer waiting."
                         : "This message is no longer waiting. Save puts your text in the message box.")
                        .font(.footnote)
                        .foregroundStyle(Mono.textMuted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Button("Save") {
                    guard let text = editor.change else { return }
                    act(editor.row.id, .edit(text))
                    dismiss()
                }
                .buttonStyle(PrimaryButtonStyle())
                .disabled(change == nil || !online || queue.pending.contains(editor.row.id))
                .accessibilityIdentifier("queued-edit-save")
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 12)
        }
        .foregroundStyle(Mono.text)
        .presentationBackground(Mono.surface)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        // A swipe must not throw typed text away. The cross still does.
        .interactiveDismissDisabled(change != nil)
        .onAppear {
            app.covers += 1
            app.closeEditor = { [act, editor] in
                if let text = editor.change { act(editor.row.id, .keep(text)) }
                dismiss()
            }
        }
        .onDisappear {
            app.covers -= 1
            app.closeEditor = nil
        }
        .modifier(PhoneMessages(visible: true, coversChat: true))
        .onChange(of: gone) { _, gone in
            if gone { AccessibilityNotification.Announcement("This message is no longer waiting.").post() }
        }
    }
}
