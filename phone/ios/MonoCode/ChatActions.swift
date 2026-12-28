import MonoCore
import SwiftUI

/// A row can move between sections or leave a search while its alert is open.
@Observable final class ChatEdits {
    let model: any PhoneModel
    var renaming: FeedChat?
    var archiving: FeedChat?
    var title = ""
    var selection: TextSelection?

    init(model: any PhoneModel)
    {
        self.model = model
    }

    func rename(_ chat: FeedChat)
    {
        title = chat.title
        selection = TextSelection(range: title.startIndex..<title.endIndex)
        renaming = chat
    }

    func newTitle(for chat: FeedChat) -> String?
    {
        let name = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name != chat.title, name != chat.row.title else { return nil }
        return name
    }

    func save(_ chat: FeedChat)
    {
        if let name = newTitle(for: chat) {
            model.renameChat(chat: chat, title: name)
        }
    }

    func confirmArchive(_ chat: FeedChat)
    {
        model.archiveChat(chat: chat)
    }
}

/// Installed once on each screen that offers chat actions, outside its lazy rows.
struct ChatActions: ViewModifier {
    @LocalState private var edits: ChatEdits

    init(model: any PhoneModel)
    {
        _edits = LocalState(initialValue: ChatEdits(model: model))
    }

    func body(content: Content) -> some View
    {
        content
            .environment(edits)
            .alert("Rename chat", isPresented: Binding(
                get: { edits.renaming != nil }, set: { if !$0 { edits.renaming = nil } }
            ), presenting: edits.renaming) { chat in
                TextField("Chat title", text: $edits.title, selection: $edits.selection)
                    .accessibilityLabel("Chat title")
                    .accessibilityIdentifier("chat-rename-field")
                Button("Save") { edits.save(chat) }
                    .disabled(edits.newTitle(for: chat) == nil)
                    .accessibilityIdentifier("chat-rename-save")
                Button("Cancel", role: .cancel) {}
            }
            .alert("Archive \"\(edits.archiving?.title ?? "")\"?", isPresented: Binding(
                get: { edits.archiving != nil }, set: { if !$0 { edits.archiving = nil } }
            ), presenting: edits.archiving) { chat in
                Button("Archive") { edits.confirmArchive(chat) }
                    .accessibilityIdentifier("chat-archive-confirm")
                Button("Cancel", role: .cancel) {}
            } message: { _ in
                Text("You can bring it back on the computer.")
            }
    }
}

struct ChatMenuItems: View {
    let chat: FeedChat
    let edits: ChatEdits

    init?(_ chat: FeedChat?, edits: ChatEdits)
    {
        guard let chat, chat.canChange else { return nil }
        self.chat = chat
        self.edits = edits
    }

    var pinLabel: String { chat.row.pinned ? "Unpin" : "Pin" }

    func rename()
    {
        edits.rename(chat)
    }

    func pin()
    {
        edits.model.pinChat(chat: chat, pinned: !chat.row.pinned)
    }

    func archive()
    {
        edits.archiving = chat
    }

    var body: some View {
        Button("Rename", systemImage: "pencil", action: rename)
            .accessibilityIdentifier("chat-rename")
        Button(pinLabel, systemImage: chat.row.pinned ? "pin.slash" : "pin", action: pin)
            .accessibilityIdentifier("chat-pin")
        Button("Archive", systemImage: "archivebox", action: archive)
            .accessibilityIdentifier("chat-archive")
    }
}

struct ChatRowMenu: ViewModifier {
    @Environment(ChatEdits.self) private var edits
    let chat: FeedChat

    func body(content: Content) -> some View
    {
        if let items = ChatMenuItems(chat, edits: edits) {
            content
                .contextMenu { items }
                .accessibilityAction(named: "Rename", items.rename)
                .accessibilityAction(named: Text(verbatim: items.pinLabel), items.pin)
                .accessibilityAction(named: "Archive", items.archive)
        } else {
            content
        }
    }
}
