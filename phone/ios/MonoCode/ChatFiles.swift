import MonoCore
import SwiftUI

/// Everything in a chat that opens: its pictures, previews, links and files.
final class ChatShelf: ObservableObject {
    // Kotlin's lists are immutable snapshots, so another thread may make them.
    private nonisolated struct Found: @unchecked Sendable {
        let items: ChatItems
    }

    @Published private(set) var items: ChatItems?
    @Published var open = false {
        didSet { gather() }
    }
    /// What runs on the computer for this project. Nil while that isn't known.
    @Published private(set) var sites: [LiveSite]?
    /// This phone can show the computer's own addresses.
    @Published private(set) var live = false
    /// An address that only the computer can open.
    @Published var site: String?
    /// This phone may open the project's files, besides what was sent in the chat.
    @Published var files = false {
        didSet {
            if files != oldValue { changed() }
        }
    }
    private var session: SessionInput?
    private var stale = false
    private var gathering: Task<Void, Never>?

    func receive(_ session: HostSession?)
    {
        self.session = session.map(SessionInput.init)
        changed()
    }

    /// Follows what runs on the computer for as long as the list is open.
    func watchSites(_ list: SiteList?) async
    {
        live = list != nil
        guard let list else {
            sites = nil
            return
        }
        let asking = Task {
            while !Task.isCancelled {
                list.refresh()
                try? await Task.sleep(for: .seconds(5))
            }
        }
        defer { asking.cancel() }
        // Nil is only the start of a new list. The rows from last time stay until it knows better.
        for await case let next? in list.sites where next != sites {
            sites = next
        }
    }

    private func changed()
    {
        stale = true
        gather()
    }

    // A working agent changes the chat many times a second. Only an open list has to follow it.
    private func gather()
    {
        guard open, stale, gathering == nil else { return }
        gathering = Task { [weak self] in
            while let self, open, stale, let session {
                stale = false
                let files = files
                let found = await Task.detached {
                    Found(items: ChatItemsKt.chatItems(blocks: session.session.meta.earlier + session.session.blocks, files: files))
                }.value
                if items != found.items { items = found.items }
                try? await Task.sleep(for: .seconds(1))
            }
            self?.gathering = nil
        }
    }
}

struct ChatFilesButton: View {
    let shelf: ChatShelf

    var body: some View {
        Button { shelf.open = true } label: {
            Image(systemName: "paperclip")
                .font(.system(size: 19, weight: .medium))
                .foregroundStyle(Mono.text)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(ChatButtonStyle())
        .accessibilityLabel("Files and links")
        .accessibilityIdentifier("chat-files")
    }
}

struct ChatFilesSheet: View {
    @EnvironmentObject private var state: AppState
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var textSize
    @ObservedObject var shelf: ChatShelf
    let pictures: AttachmentDraft
    let hint: String
    /// Nil when this phone can't ask, which [hint] explains.
    let ask: ((String) -> Void)?
    let openSite: (String) -> Void
    let open: (ChatItem) -> Void

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("Files and links").font(.title2.bold()).accessibilityAddTraits(.isHeader)
                Spacer()
                CloseButton { dismiss() }
            }
            .padding(.leading, 20)
            .padding(.trailing, 14)
            .padding(.top, 24)
            .padding(.bottom, 8)
            ScrollView {
                let sites = shelf.sites ?? []
                if let items = shelf.items, !(items.isEmpty && shelf.live && shelf.sites == nil) {
                    if items.isEmpty && sites.isEmpty {
                        PageNote(text: "Nothing to open in this chat yet.")
                    }
                    VStack(alignment: .leading, spacing: 24) {
                        running(sites)
                        if !items.pictures.isEmpty {
                            VStack(alignment: .leading, spacing: 8) {
                                heading("Pictures")
                                strip(items.pictures)
                            }
                        }
                        section("Previews", items.previews)
                        section("Links", items.linksBesides(sites: sites))
                        section("Other files", items.files)
                    }
                    .padding(.top, 8)
                    .padding(.bottom, 16)
                } else {
                    PageSpinner()
                }
            }
            .scrollBounceBehavior(.basedOnSize)
            VStack(spacing: 10) {
                Button("Ask for a preview") { ask?(RequestsKt.SHOW_ME) }
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(ask == nil)
                    .accessibilityIdentifier("ask-preview")
                Text(verbatim: hint)
                    .font(.footnote)
                    .foregroundStyle(Mono.textMuted)
                    .multilineTextAlignment(.center)
            }
            .padding(.horizontal, 16)
            .padding(.top, 10)
            .padding(.bottom, 12)
        }
        .foregroundStyle(Mono.text)
        .presentationBackground(Mono.surface)
        // Part of the screen has no room for a list of very large text.
        .presentationDetents(textSize.isAccessibilitySize ? [.large] : [.fraction(0.7), .large])
        .presentationDragIndicator(.visible)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-files-sheet")
        .onAppear { state.covers += 1 }
        .onDisappear { state.covers -= 1 }
        // A file on top of this list shows them itself.
        .modifier(PhoneMessages(visible: state.covers < 2, coversChat: true))
    }

    private func heading(_ title: String) -> some View
    {
        Text(verbatim: title)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(Mono.textMuted)
            .padding(.horizontal, 20)
            .accessibilityAddTraits(.isHeader)
    }

    private func strip(_ items: [ChatItem]) -> some View
    {
        ScrollView(.horizontal) {
            LazyHStack(spacing: 8) {
                ForEach(items, id: \.id) { item in
                    if let file = item.attachment {
                        MessagePicture(item: MessageFile(file: file), draft: pictures) { _ in open(item) }
                    }
                }
            }
            .padding(.horizontal, 16)
        }
        .frame(height: 116)
        .scrollIndicators(.hidden)
    }

    @ViewBuilder private func running(_ sites: [LiveSite]) -> some View
    {
        if !sites.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                heading("Running now")
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(sites, id: \.port) { site in
                        Button { openSite(site.url) } label: {
                            ChatItemRow(symbol: "macwindow", name: "localhost:\(site.port)", detail: site.detail)
                        }
                        .buttonStyle(ListRowStyle(minimumHeight: 52))
                        .accessibilityIdentifier("site-\(site.port)")
                    }
                }
                .background(Mono.surfaceRaised)
                .clipShape(.mono(20))
                .padding(.horizontal, 16)
            }
        }
    }

    @ViewBuilder private func section(_ title: String, _ items: [ChatItem]) -> some View
    {
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                heading(title)
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(items, id: \.id) { item in
                        Button { open(item) } label: { ChatItemRow(item: item, live: shelf.live) }
                            .buttonStyle(ListRowStyle(minimumHeight: 52))
                            .accessibilityIdentifier("item-\(item.name)")
                    }
                }
                .background(Mono.surfaceRaised)
                .clipShape(.mono(20))
                .padding(.horizontal, 16)
            }
        }
    }
}

private struct ChatItemRow: View {
    let symbol: String
    let name: String
    let detail: String
    var leaves = false

    var body: some View {
        HStack(spacing: 14) {
            Image(systemName: symbol)
                .font(.system(size: 17))
                .foregroundStyle(Mono.textMuted)
                .frame(width: 26)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: name)
                    .font(.body)
                    .lineLimit(2)
                    .truncationMode(.middle)
                if !detail.isEmpty {
                    Text(verbatim: detail)
                        .font(.footnote)
                        .foregroundStyle(Mono.textMuted)
                        .lineLimit(1)
                        .truncationMode(.head)
                }
            }
            .multilineTextAlignment(.leading)
            Spacer(minLength: 0)
            if leaves {
                Image(systemName: "arrow.up.right")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Mono.textFaint)
                    .accessibilityHidden(true)
            }
        }
        .foregroundStyle(Mono.text)
    }
}

private extension ChatItemRow {
    init(item: ChatItem, live: Bool)
    {
        let opens = live && item.url.map { ChatItemsKt.livePort(url: $0) != nil } == true
        symbol = switch item.kind {
        case .picture: "photo"
        case .page: "macwindow"
        case .pdf: "doc.richtext"
        case .video: "play.rectangle"
        case .audio: "waveform"
        case .file: "doc.text"
        case .web: "globe"
        case .local: opens ? "macwindow" : "desktopcomputer"
        }
        name = item.name
        detail = item.kind == .local && !opens ? "Only on your computer" : item.detail
        leaves = item.kind == .web
    }
}

/// An address on the computer itself opens nothing here, but the agent can send a copy.
struct SiteQuestion: ViewModifier {
    @ObservedObject var shelf: ChatShelf
    /// The list asks for itself, because it lies on top of the chat.
    let onList: Bool
    let ask: ((String) -> Void)?

    func body(content: Content) -> some View
    {
        content.alert("This only opens on your computer", isPresented: Binding {
            shelf.site != nil && shelf.open == onList
        } set: { shown in
            if !shown { shelf.site = nil }
        }, presenting: shelf.site) { site in
            if let ask {
                Button("Ask for a preview") { ask(RequestsKt.askForSite(url: site)) }
            }
            Button(ask == nil ? "OK" : "Cancel", role: .cancel) {}
        } message: { site in
            Text(verbatim: ask == nil ? site : "\(site)\n\nThe agent can send a picture or a copy of it.")
        }
    }
}
