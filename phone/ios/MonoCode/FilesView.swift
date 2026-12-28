import MonoCore
import SwiftUI

/// One folder's files. For inside a lazy stack.
struct FilesRows: View {
    @ObservedObject var files: Held<FilesModel, FilesState>
    let machine: String

    var body: some View {
        if let state = files.value, let model = files.model {
            if !state.folder.isEmpty {
                Button(action: model.up) {
                    HStack(spacing: 14) {
                        Image(systemName: "chevron.left")
                            .font(.system(size: 15, weight: .semibold))
                            .frame(width: 26)
                        Text(verbatim: state.folder)
                            .font(.subheadline.weight(.semibold))
                            .lineLimit(1)
                            .truncationMode(.head)
                        Spacer(minLength: 0)
                    }
                    .foregroundStyle(Mono.textMuted)
                    .frame(minHeight: 44)
                    .padding(.horizontal, 20)
                    .contentShape(Rectangle())
                }
                .buttonStyle(ChatButtonStyle())
                .accessibilityLabel("Back from \(state.folder)")
                .accessibilityIdentifier("folder-up")
            }
            if let problem = state.problem {
                PageNote(text: problem, again: model.load)
            } else if let entries = state.entries {
                if entries.isEmpty {
                    PageNote(text: "This folder is empty.")
                }
                ForEach(entries, id: \.path) { entry in row(entry, model) }
            } else {
                PageSpinner()
            }
        } else {
            PageNote(text: "\(machine) is no longer on this phone.")
        }
    }

    private func row(_ entry: HostFile, _ model: FilesModel) -> some View
    {
        Button { model.open(entry: entry) } label: {
            HStack(spacing: 14) {
                Image(systemName: entry.isDir ? "folder.fill" : "doc.text")
                    .font(.system(size: 17))
                    .foregroundStyle(entry.isDir ? Mono.accent : Mono.textFaint)
                    .frame(width: 26)
                Text(verbatim: entry.name)
                    .font(.body)
                    .foregroundStyle(Mono.text)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                Spacer(minLength: 0)
                if entry.isDir {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(Mono.textFaint)
                }
            }
            .opacity(entry.ignored ? 0.5 : 1)
            .padding(.horizontal, 20)
            .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(ChatButtonStyle())
        .accessibilityLabel(entry.name)
        .accessibilityValue(entry.isDir ? "Folder" : "File")
        .accessibilityIdentifier("file-\(entry.path)")
    }
}

/// Keep the last file on screen while the sheet slides away.
struct FileSheet: View {
    @EnvironmentObject private var state: AppState
    @ObservedObject var files: Held<FilesModel, FilesState>
    /// Asks the agent of the chat this was opened from.
    var ask: ((String) -> Void)?
    @LocalState private var shown: FileView?

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(verbatim: shown?.name ?? "")
                        .font(.headline)
                        .foregroundStyle(Mono.text)
                    if let folder = shown?.path.split(separator: "/").dropLast().joined(separator: "/").nonBlank {
                        Text(verbatim: folder)
                            .font(.footnote)
                            .foregroundStyle(Mono.textMuted)
                            .truncationMode(.head)
                    }
                }
                .lineLimit(1)
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 0)
                if let asset = shown?.asset {
                    ShareLink(item: URL(filePath: asset.path)) {
                        Image(systemName: "square.and.arrow.up")
                            .font(.system(size: 20, weight: .medium))
                            .foregroundStyle(Mono.text)
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel("Share")
                    .accessibilityIdentifier("file-share")
                }
                CloseButton { files.model?.closeFile() }
            }
            .padding(.leading, 20)
            .padding(.trailing, 14)
            .padding(.top, 14)
            .padding(.bottom, 8)
            content.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        }
        .presentationBackground(Mono.surface)
        .presentationDetents([.large])
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("file-sheet")
        .onChange(of: files.value?.file, initial: true) { _, file in
            if let file { shown = file }
        }
        .onAppear { state.covers += 1 }
        .onDisappear { state.covers -= 1 }
        .modifier(PhoneMessages(visible: true, coversChat: true))
    }

    private var copy: (() -> Void)? {
        guard let ask, let request = shown?.request else { return nil }
        return { ask(request) }
    }

    @ViewBuilder private var content: some View {
        if let lines = shown?.lines {
            FileText(lines: lines, line: shown?.line?.intValue)
        } else if let problem = shown?.problem {
            ScrollView {
                VStack(spacing: 10) {
                    PageNote(text: problem)
                    if let copy {
                        Button("Ask for a copy", action: copy)
                            .buttonStyle(PrimaryButtonStyle())
                            .accessibilityIdentifier("ask-copy")
                        Text("The agent sends one that opens here.")
                            .font(.footnote)
                            .foregroundStyle(Mono.textMuted)
                            .multilineTextAlignment(.center)
                    }
                }
                .padding(.horizontal, 32)
                .padding(.bottom, 16)
            }
            .scrollBounceBehavior(.basedOnSize)
        } else if let shown, let asset = shown.asset, let model = files.model {
            FileViewer(asset: asset, model: model, path: shown.path, copy: copy).id(asset.path)
        } else if let waiting = shown?.waiting {
            let size = waiting.int64Value.formatted(.byteCount(style: .file, spellsOutZero: false))
            VStack(spacing: 10) {
                Text(verbatim: shown?.name ?? "").font(.headline).foregroundStyle(Mono.text)
                Text(size).font(.subheadline).foregroundStyle(Mono.textMuted)
                Button("Get file (\(size))") { files.model?.fetch() }
                    .buttonStyle(PrimaryButtonStyle())
                    .accessibilityIdentifier("file-get")
                    .padding(.top, 12)
                if let copy {
                    CopyButton(ask: copy)
                }
            }
            .multilineTextAlignment(.center)
            .padding(32)
        } else if let progress = shown?.progress?.floatValue {
            ProgressView(value: progress) {
                Text(progress, format: .percent.precision(.fractionLength(0)))
                    .font(.subheadline.monospacedDigit())
                    .foregroundStyle(Mono.textMuted)
            }
            .tint(Mono.accent)
            .padding(32)
            .accessibilityIdentifier("file-progress")
        } else {
            PageSpinner().accessibilityIdentifier("file-progress")
        }
    }
}

private struct FileText: View
{
    let lines: [String]
    let line: Int?

    var body: some View {
        ScrollViewReader { reader in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(lines.indices, id: \.self) { index in
                        let text = lines[index]
                        let marked = line == index + 1
                        CodeLine(number: String(index + 1), text: text, color: Mono.text)
                            .background(marked ? Mono.accent.opacity(0.14) : .clear)
                            .accessibilityElement(children: .ignore)
                            .accessibilityLabel(text.isEmpty ? "Empty line" : text)
                            .accessibilityAddTraits(marked ? .isSelected : [])
                            .id(index)
                    }
                }
                .padding(.vertical, 8)
            }
            .task {
                await Task.yield()
                if !Task.isCancelled, let line, lines.indices.contains(line - 1) {
                    reader.scrollTo(line - 1, anchor: .center)
                }
            }
        }
    }
}
