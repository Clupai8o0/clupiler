import MonoCore
import SwiftUI

struct ChatsScreen: View {
    @EnvironmentObject private var state: AppState
    @EnvironmentObject private var board: FeedState

    var body: some View {
        if let guide = state.setupGuide, guide.connected != nil {
            SetupGuidePage(guide: guide)
                .onAppear(perform: state.firstChatAppeared)
        } else {
            chats
        }
    }

    private var chats: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                PageTitle(text: "Chats") {
                    MachineDots(machines: board.feed.machines, open: state.openMachines)
                }
                ChatSearchField()
                TimelineView(.periodic(from: .now, by: 60)) { timeline in
                    ChatList(now: timeline.date)
                }
            }
            .padding(.bottom, 12)
        }
        .scrollIndicators(.hidden)
        .scrollDismissesKeyboard(.immediately)
        .refreshable { [state] in await state.refresh() }
        .accessibilityIdentifier("chats-list")
        .modifier(ChatActions(model: state.model))
    }
}

private struct ChatSearchField: View {
    @EnvironmentObject private var state: AppState
    @FocusState private var focused: Bool

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(Mono.textMuted)
                .accessibilityHidden(true)
            TextField("Search chats", text: Binding(
                get: { state.search.value.query }, set: state.searchChats
            ))
            .focused($focused)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .submitLabel(.search)
            .onSubmit { focused = false }
            .frame(minHeight: 44)
            .accessibilityLabel("Search chats")
            .accessibilityIdentifier("chat-search")
            if !state.search.value.query.isEmpty {
                Button {
                    state.searchChats("")
                    focused = true
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(Mono.textMuted)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear search")
                .accessibilityIdentifier("chat-search-clear")
            }
        }
        .font(.body)
        .padding(.leading, 14)
        .padding(.trailing, 4)
        .background(Mono.surface, in: .mono(Mono.radiusField))
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
        .onChange(of: state.tab) { focused = false }
        .onDisappear { focused = false }
    }
}

private struct ChatList: View {
    @EnvironmentObject private var state: AppState
    let now: Date

    var body: some View {
        let search = state.search.value
        if search.query.isEmpty {
            ChatSections(now: now)
        } else {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(search.chats, id: \.id) { chat in
                    FeedChatRow(chat: chat, now: now, showsProject: true) { state.open(chat) }
                        .onAppear(perform: state.firstChatAppeared)
                }
                if search.searching {
                    ProgressView()
                        .accessibilityLabel("Searching chats")
                        .frame(maxWidth: .infinity)
                        .padding(.top, 24)
                } else if search.chats.isEmpty {
                    Text(verbatim: "No chats match \"\(search.query)\"")
                        .font(.subheadline)
                        .foregroundStyle(Mono.textMuted)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: .infinity)
                        .padding(.horizontal, 32)
                        .padding(.top, 60)
                        .accessibilityIdentifier("chat-search-empty")
                }
            }
        }
    }
}

private struct ChatSections: View {
    @EnvironmentObject private var state: AppState
    @EnvironmentObject private var board: FeedState
    @LocalState private var cards = AnswerGuard()
    let now: Date

    var body: some View {
        let feed = board.feed
        let notes = MachineNote.notes(for: feed.machines)
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(notes, id: \.self) { note in
                NoteCard(text: note, open: state.openMachines)
            }
            if !feed.needsYou.isEmpty {
                SectionTitle(text: "Needs you")
                VStack(spacing: 12) {
                    ForEach(feed.needsYou, id: \.id) { chat in
                        NeedCard(chat: chat, model: state.model, settled: { cards.settled }) { state.open(chat) }
                    }
                }
                .padding(.horizontal, 16)
                .onAppear(perform: state.firstChatAppeared)
            }
            rows("Working", feed.working, now: now)
            rows("Pinned", feed.pinned, now: now)
            rows("Earlier", feed.earlier, now: now)
            if feed.needsYou.isEmpty && feed.working.isEmpty && feed.pinned.isEmpty && feed.earlier.isEmpty {
                nothing(feed)
            }
        }
        .onChange(of: notes + feed.needsYou.map(\.standing), initial: true) {
            cards.moved()
        }
    }

    @ViewBuilder private func rows(_ title: String, _ chats: [FeedChat], now: Date) -> some View
    {
        if !chats.isEmpty {
            SectionTitle(text: title)
            ForEach(chats.map { Placed(section: title, chat: $0) }) { placed in
                FeedChatRow(chat: placed.chat, now: now, showsProject: true) { state.open(placed.chat) }
                    .onAppear(perform: state.firstChatAppeared)
            }
        }
    }

    @ViewBuilder private func nothing(_ feed: Feed) -> some View
    {
        if feed.machines.contains(where: { !$0.loaded && !$0.outdated && ($0.link is LinkConnecting || $0.link is LinkOnline) }) {
            ProgressView()
                .tint(Mono.textMuted)
                .frame(maxWidth: .infinity)
                .padding(.top, 80)
        } else if feed.machines.contains(where: \.loaded) {
            VStack(spacing: 6) {
                Text("No chats yet")
                    .font(.title3.weight(.semibold))
                Text("Start one with the pencil button.")
                    .font(.subheadline)
                    .foregroundStyle(Mono.textMuted)
            }
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 32)
            .padding(.top, 96)
            .onAppear(perform: state.firstChatAppeared)
            .accessibilityIdentifier("chats-empty")
        }
    }
}

/// The lazy list keeps a row by its id. With the same id in two sections, a chat that
/// went from one to the other stayed drawn as it was before.
private struct Placed: Identifiable {
    let id: String
    let chat: FeedChat

    init(section: String, chat: FeedChat)
    {
        id = "\(section)/\(chat.id)"
        self.chat = chat
    }
}

enum MachineNote {
    static func notes(for machines: [FeedMachine]) -> [String]
    {
        var notes = machines.filter(\.outdated).map {
            "Clupiler on \($0.name) needs an update before its chats show here."
        }
        notes += machines.filter { $0.link is LinkUnauthorized }.map {
            "\($0.name) no longer lets this phone in. Connect it again with a new code."
        }
        if !machines.isEmpty, machines.allSatisfy({ $0.link is LinkOffline }) {
            notes.append(machines.count == 1
                ? "\(machines[0].name) can't be reached. This is what it showed last."
                : "None of your machines can be reached. This is what they showed last.")
        }
        return notes
    }
}

struct NoteCard: View {
    let text: String
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            Text(verbatim: text)
                .font(.subheadline)
                .foregroundStyle(Mono.textMuted)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Mono.surface, in: .mono(18))
                .contentShape(Rectangle())
        }
        .buttonStyle(ChatButtonStyle())
        .accessibilityHint("Shows your machines")
        .padding(.horizontal, 16)
        .padding(.top, 8)
    }
}

private extension FeedChat {
    var requestID: String { row.request.map { "\($0.runId)/\($0.requestId)" } ?? "" }
    /// Everything about its card that can move the buttons on it, or on the ones below.
    var standing: String { "\(id) \(requestID) \(row.request?.count ?? 0) \(offline)" }
}

extension FeedMachine {
    var color: Color {
        switch onEnum(of: link) {
        case .online: outdated ? Mono.needsYou : Mono.success
        case .connecting, .offline: Mono.textFaint
        case .unauthorized: Mono.error
        }
    }

    var status: String {
        switch onEnum(of: link) {
        case .online: outdated ? "Needs an update" : "On"
        case .connecting: "Connecting"
        case .offline: "Off"
        case .unauthorized: "Not connected"
        }
    }
}

private struct MachineDots: View {
    let machines: [FeedMachine]
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            HStack(spacing: 5) {
                ForEach(machines, id: \.id) { machine in
                    Circle().fill(machine.color).frame(width: 9, height: 9)
                }
            }
            .padding(.horizontal, 13)
            .frame(minWidth: 36, minHeight: 36)
            .background(Mono.surface, in: Capsule())
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(ChatButtonStyle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Machines")
        .accessibilityValue(machines.map { "\($0.name): \($0.status)" }.joined(separator: ", "))
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier("machines")
    }
}

/// One chat that waits, with its answer right there.
struct NeedCard: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let chat: FeedChat
    let model: any PhoneModel
    let settled: () -> Bool
    let open: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Button(action: open) {
                HStack(spacing: 12) {
                    ProjectMascotView(picture: ProjectMascot(project: chat.project), size: 40)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(verbatim: chat.title)
                            .font(.headline)
                            .foregroundStyle(Mono.text)
                            .lineLimit(typeSize.isAccessibilitySize ? 4 : 2)
                        Text(verbatim: chat.place)
                            .font(.footnote)
                            .foregroundStyle(Mono.textMuted)
                            .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                    }
                    .multilineTextAlignment(.leading)
                    Spacer(minLength: 0)
                    if chat.row.pinned {
                        Image(systemName: "pin.fill")
                            .font(.caption)
                            .foregroundStyle(Mono.textMuted)
                    }
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(ChatButtonStyle())
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(chat.title), \(chat.place)")
            .accessibilityValue(chat.row.pinned ? "Pinned" : "")
            .accessibilityHint("Opens the chat")
            .accessibilityAddTraits(.isButton)
            .accessibilityIdentifier("need-open-\(chat.row.id)")
            .modifier(ChatRowMenu(chat: chat))
            asked
            if chat.offline {
                Text(verbatim: "\(chat.machine) can't be reached, so this can't be answered now.")
                    .font(.footnote)
                    .foregroundStyle(Mono.textMuted)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                ChoiceLayout(spacing: 8) { choices }
                    // New buttons for a new request: a finger already down on the old ones lets go of them.
                    .id(chat.requestID)
                    .disabled(chat.answering)
                    .opacity(chat.answering ? 0.45 : 1)
            }
        }
        .padding(14)
        .background(Mono.surface, in: .mono(Mono.radiusCard))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("need-card-\(chat.row.id)")
    }

    private var isApproval: Bool { chat.row.request?.kind == "approval" }

    /// The question whose options fit on the card: one answer to one question.
    private var question: Question? {
        guard let request = chat.row.request, !request.cut, request.count == 1,
              let question = request.question, !question.multiSelect else { return nil }
        return question
    }

    @ViewBuilder private var asked: some View {
        if let request = chat.row.request {
            if isApproval {
                Text(verbatim: request.title)
                    .font(.footnote.monospaced())
                    .foregroundStyle(Mono.text)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 13)
                    .padding(.vertical, 11)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Mono.background, in: .mono(Mono.radiusRow))
                if let detail = request.detail?.nonBlank {
                    Text(verbatim: detail)
                        .font(.caption.monospaced())
                        .foregroundStyle(Mono.textMuted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            } else {
                Text(verbatim: request.question?.prompt.nonBlank ?? request.title.nonBlank ?? "It has a question for you.")
                    .font(.body)
                    .foregroundStyle(Mono.text)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 2)
            }
            if let more = more(request) {
                Text(verbatim: more)
                    .font(.footnote)
                    .foregroundStyle(Mono.textMuted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        } else {
            Text("It waits for your answer.")
                .font(.body)
                .foregroundStyle(Mono.text)
        }
    }

    private func more(_ request: ChatRequest) -> String?
    {
        if request.kind == "approval" {
            if request.cut { return "There is more to it than fits here. Open the chat to see all of it." }
            return request.count > 1 ? "\(request.count - 1) more after this" : nil
        }
        return request.count > 1 ? "\(request.count) questions" : nil
    }

    @ViewBuilder private var choices: some View {
        if isApproval {
            CardButton(title: "Deny") { approve(.deny) }
                .accessibilityIdentifier("need-deny")
            if chat.row.request?.cut == true {
                CardButton(title: "Open", main: true, action: open)
            } else {
                CardButton(title: "Allow", main: true) { approve(.allow) }
                    .accessibilityIdentifier("need-allow")
            }
        } else if let question {
            ForEach(question.options, id: \.id) { option in
                CardButton(title: option.label, detail: option.detail?.nonBlank) {
                    guard settled() else { return }
                    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                    model.answer(chat: chat, answers: [question.id: [option.id]], custom: [:])
                }
            }
            CardButton(title: "Reply", action: open)
        } else {
            CardButton(title: "Open", main: true, action: open)
        }
    }

    private func approve(_ decision: Decision)
    {
        guard settled() else { return }
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        model.approve(chat: chat, decision: decision)
    }
}

/// Buttons side by side while every one fits on one line, else one below another.
struct ChoiceLayout: Layout {
    var spacing: CGFloat = 8

    private func widths(_ width: CGFloat, _ subviews: Subviews) -> [CGFloat]?
    {
        let ideal = subviews.map { $0.sizeThatFits(.unspecified).width.rounded(.up) }
        let room = width - spacing * CGFloat(max(0, subviews.count - 1))
        let share = (room / CGFloat(max(1, subviews.count))).rounded(.down)
        if ideal.allSatisfy({ $0 <= share }) {
            return ideal.map { _ in share }
        }
        let spare = room - ideal.reduce(0, +)
        guard spare >= 0 else { return nil }
        return ideal.map { $0 + (spare / CGFloat(ideal.count)).rounded(.down) }
    }

    private func height(_ subview: LayoutSubview, _ width: CGFloat) -> CGFloat
    {
        subview.sizeThatFits(ProposedViewSize(width: width, height: nil)).height
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize
    {
        let width = proposal.width ?? 320
        if let widths = widths(width, subviews) {
            return CGSize(width: width, height: zip(subviews, widths).map { height($0, $1) }.max() ?? 0)
        }
        let heights = subviews.map { height($0, width) }
        return CGSize(width: width, height: heights.reduce(0, +) + spacing * CGFloat(max(0, heights.count - 1)))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ())
    {
        if let widths = widths(bounds.width, subviews) {
            var x = bounds.minX
            for (subview, width) in zip(subviews, widths) {
                subview.place(at: CGPoint(x: x, y: bounds.minY),
                              proposal: ProposedViewSize(width: width, height: bounds.height))
                x += width + spacing
            }
            return
        }
        var y = bounds.minY
        for subview in subviews {
            let height = height(subview, bounds.width)
            subview.place(at: CGPoint(x: bounds.minX, y: y), proposal: ProposedViewSize(width: bounds.width, height: height))
            y += height + spacing
        }
    }
}
