import MonoCore
import SwiftUI

final class RunningState: ObservableObject {
    @Published private(set) var jobs: [RunningJob] = []

    func update(_ next: [RunningJob])
    {
        if jobs != next { jobs = next }
    }
}

// Removing the last job removes the presentation and resets the button for the next batch.
struct RunningButton: View {
    @ObservedObject var state: RunningState
    var agents: [HostAgent] = []
    @LocalState private var open = false

    var body: some View {
        Button { open = true } label: {
            HStack(spacing: 7) {
                RunningDot(size: 6)
                Text("\(state.jobs.count) running")
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(Mono.textMuted)
            }
            .fixedSize()
            .padding(.leading, 19)
            .padding(.trailing, 8)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(ChatButtonStyle())
        .accessibilityLabel(RunningJobKt.runningLabel(count: Int32(state.jobs.count)))
        .accessibilityIdentifier("running-jobs")
        .sheet(isPresented: $open) { RunningSheet(state: state, agents: agents) }
    }
}

private struct RunningSheet: View {
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var state: RunningState
    var agents: [HostAgent] = []

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("Background jobs").font(.title2.bold()).accessibilityAddTraits(.isHeader)
                Spacer()
                CloseButton { dismiss() }
            }
            .padding(.leading, 20)
            .padding(.trailing, 14)
            .padding(.top, 24)
            .padding(.bottom, 8)
            ScrollView {
                TimelineView(.periodic(from: .now, by: 1)) { tick in
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(state.jobs, id: \.id) { job in
                            HStack(spacing: 12) {
                                if let harness = job.harness {
                                    HarnessIcon(harness: harness, name: DisplayNames.agent(harness, agents: agents), size: 20)
                                        .dynamicTypeSize(...DynamicTypeSize.large)
                                } else {
                                    Image(systemName: job.kind == "shell" ? "terminal" : "wrench")
                                        .resizable().scaledToFit()
                                        .frame(width: 20, height: 20)
                                        .foregroundStyle(Mono.textMuted)
                                        .accessibilityHidden(true)
                                }
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(verbatim: job.name).font(.subheadline)
                                    Text(verbatim: job.detail(nowMs: Int64(tick.date.timeIntervalSince1970 * 1000)))
                                        .font(.footnote.monospacedDigit())
                                        .foregroundStyle(Mono.textMuted)
                                }
                                .fixedSize(horizontal: false, vertical: true)
                            }
                            .padding(.vertical, 9)
                            .accessibilityElement(children: .combine)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 6)
                    .background(Mono.surfaceRaised, in: .mono(20))
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 24)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .foregroundStyle(Mono.text)
        .presentationBackground(Mono.surface)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .onChange(of: state.jobs.isEmpty) { _, empty in
            if empty { dismiss() }
        }
    }
}
