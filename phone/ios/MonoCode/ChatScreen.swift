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
                    Transcript(feed: state.feed, files: state.composer.files, pick: state.composer.pick) { approval, decision in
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
        .background {
            if let files = state.files {
                ChatFileSheet(files: files)
            }
        }
        .modifier(ChatBar(header: state.header, projectID: state.chat.projectId, placeChanged: state.placeChanged))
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

private struct ChatFileSheet: View
{
    @ObservedObject var files: Held<FilesModel, FilesState>

    var body: some View {
        Color.clear.sheet(isPresented: files.showsFile) { FileSheet(files: files) }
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
    let projectID: String
    let placeChanged: (WorkPlace?) -> Void

    func body(content: Content) -> some View
    {
        let project = state.projects?.first { $0.id == projectID }
        let place = [project?.displayName, project?.machine?.name ?? state.hostName].compactMap { $0 }
        let folder = header.place(in: state, projectID: projectID)
        // A machine that went off in the middle of a turn never says that the turn ended.
        let away = state.link is LinkOffline || project?.machine?.online == false
        content.pageBar(title: header.title, subtitle: place.joined(separator: " · "), running: header.working && !away,
                        depth: state.chatDepth) {
            if let folder {
                menu(folder)
            }
        }
        .onChange(of: folder) { _, next in placeChanged(next) }
    }

    private func menu(_ place: WorkPlace) -> some View
    {
        Menu {
            if place.rights.files {
                Button("Changes", systemImage: "plusminus") { state.open(.folder(place, .changes)) }
                Button("Files", systemImage: "folder") { state.open(.folder(place, .files)) }
            }
            if place.rights.terminal {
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

private struct ChatComposer: View {
    @EnvironmentObject private var app: AppState
    let state: ComposerState
    let replies: ReplyStatus
    let projectID: String
    let available: CGFloat

    private var away: String? {
        if app.link is LinkOffline { return app.hostName }
        let machine = app.projects?.first { $0.id == projectID }?.machine
        return machine?.online == false ? machine?.name : nil
    }

    var body: some View {
        let closed = away.map { "\($0) can't be reached. You can read this chat, but not write in it." }
        QueueSlot(state: state.queue, online: closed == nil && app.link is LinkOnline,
                  available: available, act: state.actOnQueue)
            .task { await state.watchQueue() }
        if closed == nil && app.link is LinkOnline {
            RunningLine(state: state.background)
        }
        Composer(state: state, closed: closed)
            .onChange(of: closed, initial: true) { _, text in
                if replies.away != (text != nil) { replies.away = text != nil }
                if let text { AccessibilityNotification.Announcement(text).post() }
            }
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
    @Published private(set) var files: Held<FilesModel, FilesState>?
    private var filePlace: WorkPlace?

    var isCurrent: Bool { model.screen.value as? ScreenChat == chat }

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
        guard isCurrent, let place = header.place(in: app, projectID: chat.projectId), place.rights.files else {
            return false
        }
        if place != filePlace {
            guard let reader = model.files(machineId: place.machineId, projectId: place.projectId,
                                           cwd: place.cwd, sessionId: chat.sessionId) else { return false }
            filePlace = place
            files = Held(reader)
        }
        files?.model?.openLink(link: link)
        return true
    }

    func placeChanged(_ place: WorkPlace?)
    {
        if let filePlace, place != filePlace {
            files?.model?.closeFile()
            files = nil
            self.filePlace = nil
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
            let harness = session?.meta.harness ?? ""
            let title = DisplayNames.sessionTitle(session?.meta.title ?? chat.title, harness: harness)
            let modelName = session.map {
                DisplayNames.modelName(model: model, projectId: chat.projectId,
                                       harness: $0.meta.harness, modelId: $0.meta.model)
            } ?? ""
            let working = session?.status == "running" || session?.meta.busy == true
            if header.title != title { header.title = title }
            if header.working != working { header.working = working }
            if header.session != session?.meta { header.session = session?.meta }
            composer.update(session: session?.meta, modelName: modelName, working: working, runID: session?.runId)
            question.update(prompt: session?.meta.pendingQuestion, runID: session?.runId)
        }
    }
}
