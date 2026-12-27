import MonoCore
import SwiftUI

final class RunningState: ObservableObject {
    @Published private(set) var jobs: [RunningJob] = []

    func update(_ next: [RunningJob])
    {
        if jobs != next { jobs = next }
    }
}

struct RunningLine: View {
    @ObservedObject var state: RunningState

    var body: some View {
        if !state.jobs.isEmpty {
            RunningButton(state: state)
        }
    }
}

// Removing the last job removes the presentation and resets the button for the next batch.
private struct RunningButton: View {
    @ObservedObject var state: RunningState
    @LocalState private var open = false

    var body: some View {
        Button { open = true } label: {
            HStack(spacing: 7) {
                RunningDot(size: 6)
                Text("\(state.jobs.count) running")
                    .font(.footnote)
                    .foregroundStyle(Mono.textMuted)
            }
            .padding(.horizontal, 20)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(ChatButtonStyle())
        .accessibilityLabel(RunningJobKt.runningLabel(count: Int32(state.jobs.count)))
        .accessibilityIdentifier("running-jobs")
        .frame(maxWidth: .infinity, alignment: .leading)
        .sheet(isPresented: $open) { RunningSheet(state: state) }
    }
}

private struct RunningSheet: View {
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var state: RunningState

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
                            VStack(alignment: .leading, spacing: 2) {
                                Text(verbatim: job.name).font(.subheadline)
                                let elapsed = job.elapsed(nowMs: Int64(tick.date.timeIntervalSince1970 * 1000))
                                Text(verbatim: "\(job.kind.capitalized) · \(elapsed)")
                                    .font(.footnote.monospacedDigit())
                                    .foregroundStyle(Mono.textMuted)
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
