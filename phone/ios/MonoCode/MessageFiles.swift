import MonoCore
import SwiftUI

// Only immutable metadata crosses from RowBuilder, never a model or a flow.
nonisolated struct MessageFile: @unchecked Sendable, Equatable {
    let file: RemoteAttachment
}

struct MessageFiles: View {
    let items: [MessageFile]
    let draft: AttachmentDraft

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                ForEach(items, id: \.file.id) { item in
                    if item.file.kind == "image" {
                        Picture(item: item, draft: draft)
                    } else {
                        FileLabel(name: item.file.name)
                    }
                }
            }
        }
        .defaultScrollAnchor(.trailing)
        .scrollBounceBehavior(.basedOnSize)
        .scrollIndicators(.hidden)
    }
}

private struct FileLabel: View {
    let name: String

    var body: some View {
        Label(name, systemImage: "doc").lineLimit(1).truncationMode(.middle)
            .font(.subheadline).frame(maxWidth: 200).padding(12)
            .background(Mono.surfaceRaised, in: .mono(16))
    }
}

private struct Picture: View {
    let item: MessageFile
    let draft: AttachmentDraft
    @State private var preview: UIImage?
    @State private var failed = false
    @State private var open = false
    @State private var full: UIImage?

    var body: some View {
        Group {
            if let preview {
                Button { open = true } label: {
                    Image(uiImage: preview).resizable().scaledToFill().frame(width: 116, height: 116)
                        .clipShape(.mono(16))
                }
                .accessibilityLabel(item.file.name)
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
                FileLabel(name: item.file.name)
            } else {
                ProgressView().frame(width: 116, height: 116)
            }
        }
        .task(id: item.file.id) {
            guard preview == nil else { return }
            preview = await load(side: 360)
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
