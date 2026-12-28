import MonoCore
import SwiftUI

// Only immutable metadata crosses from RowBuilder, never a model or a flow.
nonisolated struct MessageFile: @unchecked Sendable, Equatable {
    let file: RemoteAttachment
}

struct MessageFiles: View {
    let items: [MessageFile]
    let draft: AttachmentDraft
    let open: (RemoteAttachment) -> Void

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                ForEach(items, id: \.file.id) { item in
                    switch item.file.messageKind {
                    case .picture: MessagePicture(item: item, draft: draft, openFile: open)
                    case .folder: FileLabel(name: item.file.name, symbol: "folder")
                    case .file: FileButton(file: item.file, open: open)
                    }
                }
            }
        }
        .defaultScrollAnchor(.trailing)
        .scrollBounceBehavior(.basedOnSize)
        .scrollIndicators(.hidden)
    }
}

private struct FileButton: View {
    let file: RemoteAttachment
    let open: (RemoteAttachment) -> Void

    var body: some View {
        Button { open(file) } label: { FileLabel(name: file.name) }
            .buttonStyle(ChatButtonStyle())
            .accessibilityHint("Opens the file")
            .accessibilityIdentifier("message-file")
    }
}

private struct FileLabel: View {
    let name: String
    var symbol = "doc"

    var body: some View {
        Label(name, systemImage: symbol).lineLimit(1).truncationMode(.middle)
            .font(.subheadline).frame(maxWidth: 200).padding(12)
            .background(Mono.surfaceRaised, in: .mono(16))
    }
}

struct MessagePicture: View {
    let item: MessageFile
    let draft: AttachmentDraft
    var label: String?
    var size = CGSize(width: 116, height: 116)
    var detail = 360
    let openFile: (RemoteAttachment) -> Void
    @State private var preview: UIImage?
    @State private var failed = false
    @State private var open = false
    @State private var full: UIImage?

    var body: some View {
        Group {
            if let preview {
                Button { open = true } label: {
                    Image(uiImage: preview).resizable().scaledToFill()
                        .frame(width: size.width, height: size.height, alignment: .top)
                        .clipShape(.mono(16))
                        .contentShape(.mono(16))
                }
                .accessibilityLabel(label ?? item.file.name)
                .accessibilityIdentifier("message-picture")
                .fullScreenCover(isPresented: $open, onDismiss: { full = nil }) {
                    ZStack(alignment: .topTrailing) {
                        Color.black.ignoresSafeArea()
                        Image(uiImage: full ?? preview).resizable().scaledToFit()
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                            .onTapGesture { open = false }
                            .accessibilityIdentifier("full-picture")
                        CloseButton { open = false }.padding()
                    }
                    .task { full = await load(side: 2000) }
                }
            } else if failed {
                // The viewer says what is wrong, and can ask for a copy.
                FileButton(file: item.file, open: openFile)
            } else {
                ProgressView().frame(width: size.width, height: size.height)
            }
        }
        .task(id: item.file.id) {
            guard preview == nil else { return }
            preview = await load(side: detail)
            failed = preview == nil
        }
    }

    private func load(side: Int) async -> UIImage? {
        // The SKIE async bridge doesn't expose actor isolation. Kotlin reads
        // the pairing on Main and serializes the cache work on its own mutex.
        nonisolated(unsafe) let reader = draft
        guard let path = try? await reader.image(file: item.file) else { return nil }
        return await Task.detached {
            PhotoImport.thumbnail(URL(filePath: path), side: side).map { UIImage(cgImage: $0) }
        }.value
    }
}
