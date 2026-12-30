import SwiftUI
import MonoCore

struct ChatScreen: View {
    @EnvironmentObject private var app: AppState
    @StateObject private var state: ChatState
    @LocalState private var height: CGFloat = 0

    init(chat: ScreenChat, model: any PhoneModel, tap: Speed?)
    {
        _state = StateObject(wrappedValue: ChatState(chat: chat, model: model, tap: tap))
    }

    private var openURL: OpenURLAction {
        OpenURLAction { [weak app, weak state] url in
            if ChatItemsKt.localSite(url: url.absoluteString) {
                state?.openSite(url.absoluteString)
                return .handled
            }
            guard url.scheme == ChatFileURL.scheme else { return .systemAction }
            guard let app, let state, let link = ChatFileURL.link(url), state.open(link, in: app) else {
                return .discarded
            }
            return .handled
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            ChatLinkLine()
            GeometryReader { space in
                VStack(spacing: 0) {
                    Transcript(feed: state.feed, files: state.composer.files, pick: state.composer.pick) { file in
                        state.open(file, in: app)
                    } approve: { approval, decision in
                        guard let run = approval.runID, state.isCurrent else { return }
                        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                        state.model.approve(runId: run, requestId: approval.requestID, decision: decision)
                    }
                    .environment(\.openURL, openURL)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .overlay(alignment: .top) {
                        LinearGradient(
                            colors: [Mono.background, Mono.background.opacity(0)],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                        .frame(height: 14)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                    }
                    .overlay(alignment: .bottom) { NoticeBubble(bottom: 8) }
                    QuestionSlot(state: state.question, available: space.size.height, model: state.model)
                        .environmentObject(state.feed.replies)
                }
            }
            ChatComposer(state: state.composer, replies: state.feed.replies, projectID: state.chat.projectId,
                         available: height)
        }
        .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { height = $0 }
        .background(Mono.background)
        .background { ChatFiles(state: state, shelf: state.shelf) }
        .modifier(ChatBar(header: state.header, chat: state.chat, shelf: state.shelf, placeChanged: state.placeChanged))
        .modifier(ChatActions(model: state.model))
        .task { await state.collect() }
        .task {
            for await ticked in state.composer.picks.ticked {
                state.feed.picks.ticked = ticked
            }
        }
        .task {
            for await pending in state.model.pendingReplies {
                state.feed.replies.pending = pending
            }
        }
        #if DEBUG || SPEED_LOG
        .task {
            guard state.chat.sessionId == "bigchat", let demo = state.model as? FakePhoneModel else { return }
            while !Task.isCancelled && state.isCurrent {
                do {
                    try await Task.sleep(for: .milliseconds(80))
                } catch {
                    return
                }
                if state.isCurrent { demo.advanceBigChat() }
            }
        }
        #endif
    }
}

/// What lies on top of the chat: the list of all that opens, one open file, and the question about an address.
private struct ChatFiles: View {
    @EnvironmentObject private var app: AppState
    @EnvironmentObject private var board: FeedState
    @ObservedObject var state: ChatState
    @ObservedObject var shelf: ChatShelf

    /// Why this phone can't ask the agent. The answer comes as a file in the project's folder.
    private var cantAsk: String? {
        let machine = app.machines.first(where: \.current)?.id
        if board.feed.machines.contains(where: { $0.id == machine && !$0.chat }) {
            return "This phone can only read chats."
        }
        if !(app.link is LinkOnline) || app.away(projectID: state.chat.projectId) != nil {
            return "Your computer can't be reached."
        }
        return shelf.files ? nil : "This phone can't open this project's files."
    }

    private var ask: ((String) -> Void)? {
        guard cantAsk == nil else { return nil }
        return { [weak state] text in state?.ask(text) }
    }

    var body: some View {
        Color.clear
            .sheet(isPresented: $shelf.open) {
                ChatFilesSheet(shelf: shelf, pictures: state.composer.files,
                               hint: cantAsk ?? "The agent sends a picture or a page that opens here.", ask: ask,
                               openSite: state.openSite) {
                    state.open($0, in: app)
                }
                    .task { await shelf.watchSites(state.sites()) }
                    .background { file(onList: true) }
                    .modifier(SiteQuestion(shelf: shelf, onList: true, ask: ask))
            }
            .background { file(onList: false) }
            .modifier(SiteQuestion(shelf: shelf, onList: false, ask: ask))
            .onChange(of: app.alerted) { state.uncover() }
    }

    @ViewBuilder private func file(onList: Bool) -> some View
    {
        if let files = state.files {
            ChatFileSheet(files: files, here: shelf.open == onList, ask: ask)
        }
        Color.clear.fullScreenCover(item: Binding {
            shelf.open == onList ? state.live : nil
        } set: { shown in
            if shown == nil { state.closeSite() }
        }) { page in
            LiveSiteScreen(page: page, ask: ask, close: state.closeSite)
        }
    }
}

private struct ChatFileSheet: View {
    @ObservedObject var files: Held<FilesModel, FilesState>
    let here: Bool
    let ask: ((String) -> Void)?

    var body: some View {
        Color.clear.sheet(isPresented: here ? files.showsFile : .constant(false)) { FileSheet(files: files, ask: ask) }
    }
}

private final class ChatHeader: ObservableObject {
    @Published var title: String
    @Published var working = false
    @Published var session: SessionMeta?

    init(title: String)
    {
        self.title = title
    }

    func place(in state: AppState, projectID: String) -> WorkPlace?
    {
        guard let project = state.projects?.first(where: { $0.id == projectID }),
              let folder = session?.folder(project: project),
              let machine = state.machines.first(where: { $0.current })?.id,
              var place = state.places.first(where: { $0.projectId == projectID && $0.machineId == machine }),
              place.rights.files || place.rights.terminal else { return nil }
        place.cwd = folder.cwd
        return place
    }
}

private struct ChatBar: ViewModifier {
    @EnvironmentObject private var state: AppState
    @ObservedObject var header: ChatHeader
    let chat: ScreenChat
    let shelf: ChatShelf
    let placeChanged: (WorkPlace?) -> Void

    func body(content: Content) -> some View
    {
        let project = state.projects?.first { $0.id == chat.projectId }
        let place = [project?.displayName, project?.machine?.name ?? state.hostName].compactMap { $0 }
        let folder = header.place(in: state, projectID: chat.projectId)
        // A machine that went off in the middle of a turn never says that the turn ended.
        let away = state.link is LinkOffline || project?.machine?.online == false
        let title = header.session == nil ? (state.screen as? ScreenChat)?.title : nil
        content.pageBar(title: title.map {
            DisplayNames.sessionTitle($0, harness: "", agents: state.model.host.value?.agents ?? [])
        } ?? header.title,
                        subtitle: place.joined(separator: " · "), running: header.working && !away,
                        depth: state.chatDepth) {
            ChatFilesButton(shelf: shelf)
            ChatMore(chat: chat, session: header.session, place: folder)
        }
        .onChange(of: folder, initial: true) { _, next in placeChanged(next) }
    }
}

extension ScreenChat {
    /// A rename can take an older chat out of the search that opened it.
    func menuRow(in state: AppState, feed: Feed, session: SessionMeta?) -> FeedChat?
    {
        guard let current = state.screen as? ScreenChat, matches(current),
              let machine = state.machines.first(where: \.current)?.id else { return nil }
        func here(_ item: FeedChat) -> Bool
        {
            item.machineId == machine && item.row.projectId == projectId && item.row.id == sessionId
        }
        let rows = feed.chatRows
        if let row = rows.first(where: here) { return row }
        let results = state.search.value.chats
        if let hit = results.first(where: here) { return hit }
        guard let project = feed.projects.first(where: { $0.machineId == machine && $0.project.id == projectId })
        else { return nil }
        let source = state.openedRow.flatMap { here($0) ? $0 : nil }
        let allowed = rows.canChangeChats(on: machine) ?? results.canChangeChats(on: machine) ?? source?.canChange ?? false
        if state.chatDepth == 2, let summary = state.sessions?.first(where: { $0.projectId == projectId && $0.id == sessionId }) {
            return project.chat(summary, canChange: allowed)
        }
        guard allowed else { return nil }
        let previous = source?.row
        let row = MonoCore.ChatRow(id: sessionId, projectId: projectId, title: session?.title ?? current.title,
                                   harness: session?.harness ?? previous?.harness ?? "", model: session?.model ?? previous?.model,
                                   status: previous?.status ?? "idle", revision: previous?.revision ?? 0, runId: previous?.runId,
                                   updatedAt: previous?.updatedAt ?? 0, pinned: previous?.pinned ?? false,
                                   needsInput: false, draft: false, runtimeMode: session?.runtimeMode, line: "", request: nil,
                                   background: previous?.background ?? 0)
        return project.chat(row, canChange: allowed)
    }
}

/// Keep feed and search updates out of the transcript and composer.
private struct ChatMore: View {
    @EnvironmentObject private var state: AppState
    @EnvironmentObject private var board: FeedState
    @Environment(ChatEdits.self) private var edits
    let chat: ScreenChat
    let session: SessionMeta?
    let place: WorkPlace?

    var body: some View {
        let row = chat.menuRow(in: state, feed: board.feed, session: session)
        let items = ChatMenuItems(row, edits: edits)
        if place != nil || items != nil {
            Menu {
                if let items { items }
                if let place, place.rights.files {
                    Button("Changes", systemImage: "plusminus") { state.open(.folder(place, .changes)) }
                    Button("Files", systemImage: "folder") { state.open(.folder(place, .files)) }
                }
                if let place, place.rights.terminal {
                    Button("Terminal", systemImage: "terminal") { state.open(.terminal(place)) }
                }
            } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: 20, weight: .medium))
                    .foregroundStyle(Mono.text)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("More")
            .accessibilityIdentifier("chat-more")
        }
    }
}

private extension AppState {
    /// The computer this project is on, while it can't be reached.
    func away(projectID: String) -> String?
    {
        if link is LinkOffline { return hostName }
        let machine = projects?.first { $0.id == projectID }?.machine
        return machine?.online == false ? machine?.name : nil
    }
}

private struct ChatComposer: View {
    @EnvironmentObject private var app: AppState
    let state: ComposerState
    let replies: ReplyStatus
    let projectID: String
    let available: CGFloat

    var body: some View {
        let closed = app.away(projectID: projectID).map { "\($0) can't be reached. You can read this chat, but not write in it." }
        // One box: what runs and what waits sit behind the field, on the same edges as its buttons.
        VStack(spacing: 0) {
            WaitingTray(queue: state.queue, background: state.background,
                        online: closed == nil && app.link is LinkOnline, available: available,
                        agents: state.agents, act: state.actOnQueue)
                .task { await state.watchQueue() }
                .task { await state.watchQueueEdits() }
            Composer(state: state, closed: closed)
                .onChange(of: closed, initial: true) { _, text in
                    if replies.away != (text != nil) { replies.away = text != nil }
                    if let text { AccessibilityNotification.Announcement(text).post() }
                }
        }
        .background(Mono.surface, in: .mono(Mono.radiusComposer))
        .padding(.horizontal, 12)
        .padding(.top, 8)
        .padding(.bottom, 6)
        .background(Mono.background)
    }
}

// The screen owns these objects but each child subscribes only to its own changes.
private final class ChatState: ObservableObject {
    let model: any PhoneModel
    let chat: ScreenChat
    let header: ChatHeader
    let question = QuestionState()
    let composer: ComposerState
    let feed: TranscriptFeed
    let shelf = ChatShelf()
    @Published private(set) var files: Held<FilesModel, FilesState>?
    /// A site of the computer that is open here.
    @Published private(set) var live: LiveSitePage?
    /// Nil while the phone may only open what was sent in the chat.
    private var fileFolder: WorkPlace?

    var isCurrent: Bool { chat.matches(model.screen.value) }

    init(chat: ScreenChat, model: any PhoneModel, tap: Speed?)
    {
        self.model = model
        self.chat = chat
        header = ChatHeader(title: DisplayNames.sessionTitle(chat.title, harness: ""))
        feed = TranscriptFeed(tap: tap)
        composer = ComposerState(model: model, chat: chat, feed: feed)
    }

    func open(_ link: FileLink, in app: AppState) -> Bool
    {
        guard folder(in: app) != nil, let reader = reader(in: app) else { return false }
        reader.openLink(link: link)
        return true
    }

    func open(_ file: RemoteAttachment, in app: AppState)
    {
        reader(in: app)?.openAttachment(file: file)
    }

    func open(_ item: ChatItem, in app: AppState)
    {
        if let file = item.attachment {
            open(file, in: app)
        } else if let link = item.file {
            _ = open(link, in: app)
        } else if item.kind == .local, let url = item.url {
            openSite(url)
        } else if let url = item.url.flatMap(URL.init(string:)) {
            UIApplication.shared.open(url)
        }
    }

    /// Nil when this phone can't show the computer's sites.
    func sites() -> SiteList?
    {
        isCurrent ? model.sites(projectId: chat.projectId, sessionId: chat.sessionId) : nil
    }

    /// Without a way to show it here, the agent can still send a copy.
    func openSite(_ url: String)
    {
        guard isCurrent else { return }
        if let page = model.openSite(projectId: chat.projectId, sessionId: chat.sessionId, url: url) {
            live = LiveSitePage(page: Held(page))
        } else {
            shelf.site = url
        }
    }

    func closeSite()
    {
        live = nil
    }

    /// Closes everything that lies on top of the chat.
    func uncover()
    {
        files?.model?.closeFile()
        live = nil
        shelf.site = nil
        shelf.open = false
    }

    /// Sends the agent a request from what lies on top of the chat, and shows the chat again.
    func ask(_ text: String)
    {
        guard isCurrent else { return }
        uncover()
        model.ask(text: text)
        feed.followEnd()
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }

    private func folder(in app: AppState) -> WorkPlace?
    {
        guard let place = header.place(in: app, projectID: chat.projectId), place.rights.files else { return nil }
        return place
    }

    private func reader(in app: AppState) -> FilesModel?
    {
        guard isCurrent, let machine = app.machines.first(where: \.current)?.id else { return nil }
        placeChanged(folder(in: app))
        if files == nil, let reader = model.files(machineId: machine, projectId: chat.projectId,
                                                  cwd: fileFolder?.cwd, sessionId: chat.sessionId) {
            files = Held(reader)
        }
        return files?.model
    }

    func placeChanged(_ place: WorkPlace?)
    {
        let folder = place?.rights.files == true ? place : nil
        shelf.files = folder != nil
        if folder != fileFolder {
            files?.model?.closeFile()
            files = nil
            fileFolder = folder
        }
    }

    func collect() async
    {
        for await session in model.session {
            guard !Task.isCancelled, isCurrent else { continue }
            if let session, session.meta.id != chat.sessionId || session.projectId != chat.projectId {
                continue
            }
            feed.receive(session)
            shelf.receive(session)
            let harness = session?.meta.harness ?? ""
            let agents = model.host.value?.agents ?? []
            let title = DisplayNames.sessionTitle(session?.meta.title ?? chat.title, harness: harness, agents: agents)
            let modelName = session.map {
                DisplayNames.modelName(model: model, projectId: chat.projectId,
                                       harness: $0.meta.harness, modelId: $0.meta.model)
            } ?? ""
            let working = session?.status == "running" || session?.meta.busy == true
            if header.title != title { header.title = title }
            if header.working != working { header.working = working }
            if header.session != session?.meta { header.session = session?.meta }
            composer.update(session: session?.meta, modelName: modelName, working: working, runID: session?.runId,
                            agents: agents)
            question.update(prompt: session?.meta.pendingQuestion, runID: session?.runId)
        }
    }
}
