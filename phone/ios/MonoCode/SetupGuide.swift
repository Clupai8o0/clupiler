import MonoCore
import SwiftUI

struct SetupIntro: View {
    var body: some View {
        Text("Clupiler runs the coding agents on your computer. This phone starts them, shows their work and lets you answer.")
            .font(.subheadline)
            .foregroundStyle(Mono.textMuted)
    }
}

struct SetupHeading: View {
    let title: String
    var muted = false

    var body: some View {
        Text(verbatim: title)
            .font(.title3.weight(.semibold))
            .foregroundStyle(muted ? Mono.textMuted : Mono.text)
            .accessibilityAddTraits(.isHeader)
    }
}

struct SetupGuidePage: View {
    @EnvironmentObject private var state: AppState
    @EnvironmentObject private var board: FeedState
    let guide: SetupGuide

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                VStack(alignment: .leading, spacing: 8) {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 12) {
                            title.fixedSize()
                            Spacer(minLength: 0)
                            skip.fixedSize()
                        }
                        VStack(alignment: .leading, spacing: 0) {
                            title
                            skip
                        }
                    }
                    SetupIntro()
                }
                .padding(.horizontal, 20)
                .padding(.top, 8)
                ForEach(MachineNote.notes(for: board.feed.machines), id: \.self) { note in
                    NoteCard(text: note, open: state.openMachines)
                }
                VStack(alignment: .leading, spacing: 20) {
                    if let connected = guide.connected { done(connected) }
                    if let projects = guide.projects {
                        done(projects)
                    } else {
                        openProject
                    }
                    firstMessage
                }
                .padding(20)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .foregroundStyle(Mono.text)
        .scrollIndicators(.hidden)
        .refreshable { [state] in await state.refresh() }
        .accessibilityIdentifier("setup-guide")
    }

    private var title: some View {
        Text("Set up Clupiler")
            .font(.title2.weight(.semibold))
            .accessibilityAddTraits(.isHeader)
    }

    private var skip: some View {
        Button(action: state.model.skipSetup) {
            Text("Skip setup")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Mono.textMuted)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(ChatButtonStyle())
        .accessibilityIdentifier("setup-skip")
    }

    private func done(_ text: String) -> some View
    {
        HStack(spacing: 10) {
            Image(systemName: "checkmark")
                .foregroundStyle(Mono.success)
                .accessibilityHidden(true)
            Text(verbatim: text)
        }
        .font(.body)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Done, \(text)")
    }

    private var openProject: some View {
        VStack(alignment: .leading, spacing: 10) {
            SetupHeading(title: "Open a project")
            if guide.mayAddProject {
                Button("Add a project") { state.addingProject = true }
                    .buttonStyle(PrimaryButtonStyle())
                    .accessibilityIdentifier("setup-add-project")
            } else {
                Text("Open a folder in Clupiler on your computer. It shows up here by itself.")
                    .font(.subheadline)
                    .foregroundStyle(Mono.textMuted)
            }
        }
    }

    private var firstMessage: some View {
        VStack(alignment: .leading, spacing: 10) {
            SetupHeading(title: "Send a first message", muted: guide.projects == nil)
            if guide.projects != nil {
                Text("Pick one to start with. You can change it before you send it.")
                    .font(.subheadline)
                    .foregroundStyle(Mono.textMuted)
                ForEach(Array(SetupGuideKt.SETUP_STARTERS.enumerated()), id: \.offset) { index, starter in
                    CardButton(title: starter.title) { state.model.openStarter(starter: starter, project: nil) }
                        .accessibilityIdentifier("setup-starter-\(index)")
                }
            }
        }
    }
}
