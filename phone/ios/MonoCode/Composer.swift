import MonoCore
import SwiftUI

enum ComposerText {
    static func configure(_ field: UITextView)
    {
        field.smartQuotesType = .no
        field.smartDashesType = .no
        field.smartInsertDeleteType = .no
        field.autocorrectionType = .default
        field.autocapitalizationType = .none
        field.returnKeyType = .default
    }

    static func message(_ input: String) -> String
    {
        input.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func set(_ text: String, in field: UITextView, style: UIFont.TextStyle = .body)
    {
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = 2
        let attributes: [NSAttributedString.Key: Any] = [
            .paragraphStyle: paragraph,
            .font: UIFont.preferredFont(forTextStyle: style, compatibleWith: field.traitCollection),
            .foregroundColor: UIColor(Mono.text)
        ]
        field.unmarkText()
        field.attributedText = NSAttributedString(string: text, attributes: attributes)
        field.typingAttributes = attributes
        field.accessibilityValue = text
    }

    static func restoring(_ refused: String, before draft: String) -> String
    {
        draft.nonBlank == nil ? refused : refused + "\n\n" + draft
    }
}

final class ComposerState: NSObject, ObservableObject, UITextViewDelegate {
    @Published private(set) var text: String
    @Published private(set) var working = false
    @Published private(set) var runID: String?
    @Published private(set) var meta: SessionMeta?
    @Published private(set) var modelName = ""
    @Published private(set) var agents: [HostAgent] = []
    weak var field: UITextView?
    let picks: DraftPicks
    let files: AttachmentDraft
    @Published private(set) var attachments: AttachmentState
    let queue = QueueState()
    let background = RunningState()
    private let model: any PhoneModel
    private let chat: ScreenChat
    private let feed: TranscriptFeed
    private var lastSerial: Int64?
    private var replacing = false

    init(model: any PhoneModel, chat: ScreenChat, feed: TranscriptFeed)
    {
        self.model = model
        self.chat = chat
        self.feed = feed
        files = model.attachments(sessionId: chat.sessionId)
        attachments = files.state.value
        picks = model.picks(sessionId: chat.sessionId)
        text = model.draft(sessionId: chat.sessionId)
        super.init()
        feed.picks.ticked = picks.ticked.value
    }

    private var current: Bool {
        chat.matches(model.screen.value) && model.picks(sessionId: chat.sessionId) === picks
    }

    func update(session meta: SessionMeta?, modelName: String, working: Bool, runID: String?,
                agents: [HostAgent] = [])
    {
        background.update(meta?.running ?? [])
        queue.update(messages: meta?.queuedMessages ?? [], status: meta?.queueStatus,
                     harness: meta?.harness ?? "", working: working, asking: meta?.pendingQuestion != nil)
        if self.meta?.id != meta?.id || self.meta?.modelSettings != meta?.modelSettings
            || self.meta?.runtimeMode != meta?.runtimeMode || self.meta?.model != meta?.model
            || self.meta?.harness != meta?.harness {
            self.meta = meta
        }
        if self.modelName != modelName { self.modelName = modelName }
        if self.agents.map(\.id) != agents.map(\.id) || self.agents.map(\.name) != agents.map(\.name) {
            self.agents = agents
        }
        if self.working != working { self.working = working }
        if self.runID != runID { self.runID = runID }
    }

    func textViewDidChange(_ textView: UITextView)
    {
        guard !replacing, current else { return }
        text = textView.text
        textView.accessibilityValue = text
        picks.update(draft: text)
        model.saveDraft(sessionId: chat.sessionId, text: text)
    }

    func pick(key: String, text: String, ticked: Bool)
    {
        guard current else { return }
        // The field includes marked input the delegate may not have seen yet.
        let draft = field?.text ?? self.text
        let next = picks.pick(key: key, text: text, ticked: ticked, draft: draft)
        // At once, so that a second quick tap sees the first.
        feed.picks.ticked = picks.ticked.value
        if next != draft || next != self.text {
            replace(next)
        }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }

    private func replace(_ value: String)
    {
        replacing = true
        if let field {
            ComposerText.set(value, in: field)
        }
        text = value
        picks.update(draft: value)
        model.saveDraft(sessionId: chat.sessionId, text: value)
        replacing = false
    }

    func restore() async
    {
        for await waiting in model.unsent {
            guard !Task.isCancelled, current, let serial = waiting[chat.sessionId]?.serial,
                  serial != lastSerial, let refused = model.takeUnsent(sessionId: chat.sessionId) else {
                continue
            }
            lastSerial = serial
            replace(ComposerText.restoring(refused, before: field?.text ?? text))
        }
    }

    func send()
    {
        let message = ComposerText.message(field?.text ?? text)
        let pending = files.state.value
        guard current, !pending.busy, !message.isEmpty || !pending.files.isEmpty else { return }
        if pending.files.isEmpty { replace("") }
        model.send(text: message)
        feed.followEnd()
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }

    func watchQueue() async
    {
        for await pending in model.pendingQueued {
            guard !Task.isCancelled, current else { continue }
            if queue.pending != pending { queue.pending = pending }
        }
    }

    func watchQueueEdits() async
    {
        for await editable in model.queueEdits {
            guard !Task.isCancelled, current else { continue }
            queue.editable = editable.boolValue
        }
    }

    func watchAttachments() async
    {
        for await next in files.state {
            guard !Task.isCancelled, current else { continue }
            if attachments.sent != next.sent && model.draft(sessionId: chat.sessionId).isEmpty { replace("") }
            attachments = next
        }
    }

    func actOnQueue(_ id: String, _ tap: QueueTap)
    {
        guard current else { return }
        if case .keep(let text) = tap { return model.keepEdit(text: text) }
        guard !model.pendingQueued.value.contains(id) else { return }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        switch tap {
        case .send:
            model.sendQueued(messageId: id)
            feed.followEnd()
        case .moveUp:
            model.moveQueuedUp(messageId: id)
        case .remove:
            model.removeQueued(messageId: id)
        case .edit(let text):
            model.editQueued(messageId: id, text: text)
        case .keep: break
        }
    }

    func stop(_ run: String?)
    {
        guard current, let run else { return }
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        model.stop(runId: run)
    }
}

struct Composer: View {
    @ObservedObject var state: ComposerState
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// Why nothing can be sent now, unless something typed waits here.
    let closed: String?

    var body: some View {
        let ready = state.text.nonBlank != nil || !state.attachments.files.isEmpty
        Group {
            // Being offline for a moment must not take the keyboard away.
            if let closed, !ready, !state.attachments.busy, state.attachments.error == nil, state.field?.isFirstResponder != true {
                HStack(alignment: .firstTextBaseline, spacing: 11) {
                    Circle().fill(Mono.textFaint).frame(width: 9, height: 9)
                    Text(verbatim: closed)
                        .font(.subheadline)
                        .foregroundStyle(Mono.textMuted)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 15)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("composer-closed")
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    if let closed {
                        Text(verbatim: closed)
                            .font(.footnote)
                            .foregroundStyle(Mono.needsYou)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.horizontal, 18)
                            .padding(.top, 12)
                    }
                    AttachmentStrip(draft: state.files, state: state.attachments)
                        .padding(.horizontal, 12)
                        .padding(.top, 12)
                    field(ready: ready)
                }
            }
        }
        .background(Mono.surfaceRaised, in: .mono(Mono.radiusComposer))
        .task { await state.restore() }
        .task { await state.watchAttachments() }
    }

    private func field(ready: Bool) -> some View
    {
        let run = state.runID
        return HStack(alignment: .bottom, spacing: 0) {
            AttachmentPicker(draft: state.files).disabled(state.attachments.busy)
            MessageField(delegate: state, text: state.text, identifier: "composer", label: "Message",
                         lines: 6, editable: !state.attachments.uploading && !state.attachments.dispatching,
                         insets: UIEdgeInsets(top: 12, left: 2, bottom: 12, right: 8),
                         files: state.files) { state.field = $0 }
                .frame(maxWidth: .infinity)
                .overlay(alignment: .leading) {
                    if state.text.isEmpty {
                        HStack(spacing: 12) {
                            MessagePlaceholder(text: "Message", font: .body)
                            Spacer(minLength: 0)
                            RunsOn(meta: state.meta, name: state.modelName, agents: state.agents)
                        }
                        .padding(.leading, 2)
                        .padding(.trailing, 8)
                    }
                }
            if state.working {
                action(send: false) { state.stop(run) }
            }
            if ready || !state.working {
                action(send: true, ready: ready && !state.attachments.busy, perform: state.send)
            }
        }
        .padding(.trailing, 1)
    }

    private func action(send: Bool, ready: Bool = true, perform: @escaping () -> Void) -> some View
    {
        Button(action: perform) {
            RoundIcon(symbol: send ? "arrow.up" : "stop.fill", size: 34, main: send && ready, plain: Mono.selected)
                .opacity(ready ? 1 : 0.5)
                .frame(width: 44, height: 46)
                .contentShape(Rectangle())
        }
        .buttonStyle(ChatButtonStyle())
        .disabled(!ready)
        .accessibilityIdentifier(send ? "send" : "stop")
        .accessibilityLabel(send ? "Send" : "Stop")
        .transition((reduceMotion ? AnyTransition.opacity : .opacity.combined(with: .scale(scale: 0.9)))
            .animation(.easeOut(duration: 0.15)))
    }
}

/// What the chat runs on. Leaves the effort out when there is no room.
private struct RunsOn: View {
    let meta: SessionMeta?
    let name: String
    var agents: [HostAgent] = []

    var body: some View {
        if let meta, !name.isEmpty {
            ViewThatFits(in: .horizontal) {
                if let effort = ModelDisplayKt.sessionEffort(settings: meta.modelSettings) {
                    label(meta, "\(name) · \(EffortLevel.name(for: effort))")
                }
                label(meta, name)
                HarnessIcon(harness: meta.harness, name: DisplayNames.agent(meta.harness, agents: agents), size: 16)
            }
            .foregroundStyle(Mono.textMuted)
            .allowsHitTesting(false)
            .accessibilityElement(children: .combine)
        }
    }

    private func label(_ meta: SessionMeta, _ text: String) -> some View
    {
        HStack(spacing: 7) {
            HarnessIcon(harness: meta.harness, name: DisplayNames.agent(meta.harness, agents: agents), size: 14)
            Text(verbatim: text).font(.footnote.weight(.medium))
        }
        .fixedSize()
    }
}

struct MessagePlaceholder: View {
    let text: String
    let font: Font

    var body: some View {
        Text(verbatim: text)
            .font(font)
            .foregroundStyle(Mono.textFaint)
            .lineLimit(1)
            .accessibilityHidden(true)
            .allowsHitTesting(false)
    }
}

struct MessageField: UIViewRepresentable {
    let delegate: any UITextViewDelegate
    let text: String
    let identifier: String
    let label: String
    var lines = 6
    var editable = true
    var style = UIFont.TextStyle.body
    var insets = UIEdgeInsets(top: 12, left: 16, bottom: 12, right: 16)
    /// Takes all the room it is given, instead of growing with its text.
    var fills = false
    /// Opens the keyboard as soon as it is on screen.
    var focuses = false
    var files: AttachmentDraft?
    let attach: (UITextView) -> Void

    func makeUIView(context: Context) -> UITextView
    {
        let field = FocusingTextView()
        field.focuses = focuses
        field.files = files
        ComposerText.configure(field)
        field.backgroundColor = .clear
        field.textColor = UIColor(Mono.text)
        field.tintColor = UIColor(Mono.accent)
        field.font = .preferredFont(forTextStyle: style)
        field.adjustsFontForContentSizeCategory = true
        field.textContainerInset = insets
        field.textContainer.lineFragmentPadding = 0
        field.scrollsToTop = false
        field.accessibilityIdentifier = identifier
        field.accessibilityLabel = label
        ComposerText.set(text, in: field, style: style)
        field.delegate = delegate
        attach(field)
        return field
    }

    func updateUIView(_ field: UITextView, context: Context)
    {
        // The delegate owns edits. Reassigning text here interrupts marked input.
        if field.isEditable != editable { field.isEditable = editable }
        if !fills { field.invalidateIntrinsicContentSize() }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView field: UITextView, context: Context) -> CGSize?
    {
        guard let width = proposal.width, width.isFinite, width > 0 else { return nil }
        if fills { return CGSize(width: width, height: proposal.height ?? 80) }
        let font = field.font ?? UIFont.preferredFont(forTextStyle: style, compatibleWith: field.traitCollection)
        let measured = field.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        let maximum = ceil(CGFloat(lines) * font.lineHeight) + CGFloat(lines - 1) * 2 + insets.top + insets.bottom
        return CGSize(width: width, height: max(46, min(measured.height, maximum)))
    }
}

private final class FocusingTextView: UITextView {
    var focuses = false
    var files: AttachmentDraft?

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool
    {
        if action == #selector(paste(_:)), files != nil, isEditable, UIPasteboard.general.hasImages { return true }
        return super.canPerformAction(action, withSender: sender)
    }

    override func paste(_ sender: Any?)
    {
        if let files, isEditable, UIPasteboard.general.hasImages {
            let providers = UIPasteboard.general.itemProviders.filter { $0.hasItemConformingToTypeIdentifier("public.image") }
            if !providers.isEmpty {
                files.importPictures(providers)
                return
            }
        }
        super.paste(sender)
    }

    override func didMoveToWindow()
    {
        super.didMoveToWindow()
        if focuses && window != nil {
            focuses = false
            becomeFirstResponder()
        }
    }
}
