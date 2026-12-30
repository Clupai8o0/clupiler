import MonoCore
import SwiftUI

struct LessonSelection: Identifiable, Hashable {
    let pack: String
    let step: String
    var id: Self { self }
}

struct LessonList: View {
    let items: [LessonItem]
    @Binding var selection: LessonSelection?

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                let count = items.count(where: { $0.step.done })
                Text(count == items.count ? "Lessons complete" : "Your lessons")
                    .font(.title.bold())
                    .padding(.top, 20)
                Text("\(count) of \(items.count) done")
                    .font(.subheadline)
                    .foregroundStyle(Mono.textMuted)
                    .padding(.top, 4)
                    .padding(.bottom, 18)
                ForEach(items.indices, id: \.self) { index in
                    let item = items[index]
                    let step = item.step
                    Button {
                        selection = LessonSelection(pack: item.pack, step: step.id)
                    } label: {
                        HStack(spacing: 14) {
                            Group {
                                if step.done {
                                    Image(systemName: "checkmark.circle.fill")
                                        .font(.title2)
                                        .foregroundStyle(Mono.success)
                                } else {
                                    Text("\(index + 1)").font(.subheadline.monospacedDigit().weight(.semibold))
                                        .foregroundStyle(Mono.accent)
                                        .frame(minWidth: 34, minHeight: 34)
                                        .background(Mono.accent.opacity(0.12), in: Circle())
                                }
                            }
                            .frame(minWidth: 34)
                            .accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 4) {
                                Text(verbatim: step.title).font(.headline)
                                let time = step.minutes.map { " · \($0.doubleValue.formatted()) min" } ?? ""
                                Text(verbatim: item.course + time).font(.subheadline).foregroundStyle(Mono.textMuted)
                            }
                            Spacer(minLength: 0)
                            Image(systemName: "chevron.right")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(Mono.textFaint)
                                .accessibilityHidden(true)
                        }
                    }
                    .buttonStyle(ListRowStyle(minimumHeight: 68))
                    .padding(.horizontal, -16)
                    .accessibilityValue(step.done ? "Done" : "Not done")
                    .accessibilityIdentifier("lesson-step-\(step.id)")
                }
            }
            .padding(.horizontal, 20)
        }
        .scrollBounceBehavior(.always)
    }
}

struct LessonReader: View {
    @EnvironmentObject private var app: AppState
    @Environment(\.dismiss) private var dismiss
    let selection: LessonSelection

    // A refresh can replace the course, including while an answer is showing.
    private var item: LessonItem? {
        guard let course = app.recall.courses.first(where: { $0.slug == selection.pack }) else { return nil }
        for unit in course.units {
            if let step = unit.steps.first(where: { $0.id == selection.step }) {
                return LessonItem(pack: course.slug, course: course.title, step: step)
            }
        }
        return nil
    }

    var body: some View {
        NavigationStack {
            Group {
                if let item {
                    LessonPage(item: item)
                        .id(item.step.cards.first)
                        .id(item.step.lesson)
                } else {
                    ContentUnavailableView("Lesson unavailable", systemImage: "book.closed")
                }
            }
            .navigationTitle(item?.course ?? "Learn")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", systemImage: "xmark") { dismiss() }
                        .accessibilityIdentifier("lesson-close")
                }
            }
        }
        .foregroundStyle(Mono.text)
        .presentationDragIndicator(.visible)
    }
}

private struct LessonPage: View {
    @EnvironmentObject private var app: AppState
    let item: LessonItem
    @LocalState private var draft = ""
    @LocalState private var revealed = false
    @FocusState private var writing: Bool

    var body: some View {
        let step = item.step
        let lesson = step.lesson
        let card = step.cards.first
        ScrollViewReader { scroll in
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    Text(verbatim: step.title).font(.title.bold()).accessibilityAddTraits(.isHeader)
                    if let lesson {
                        Text(verbatim: lesson.explanation).lineSpacing(5).textSelection(.enabled)
                    }
                    if let example = lesson?.example {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("Worked example").font(.subheadline.weight(.semibold)).foregroundStyle(Mono.link)
                            Text(verbatim: example).lineSpacing(4).textSelection(.enabled)
                        }
                        .padding(16)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Mono.surface, in: .mono(Mono.radiusField))
                    }
                    if let question = lesson?.question ?? card?.prompt,
                       let answer = lesson?.answer ?? card?.answer {
                        VStack(alignment: .leading, spacing: 12) {
                            Text("Your turn").font(.headline)
                            if let example = step.practiceExample {
                                Text(verbatim: example).lineSpacing(4).textSelection(.enabled)
                            }
                            Text(verbatim: question).lineSpacing(3)
                            TextField("Your answer", text: $draft, axis: .vertical)
                                .lineLimit(2...6)
                                .focused($writing)
                                .padding(14)
                                .background(Mono.fill, in: .mono(Mono.radiusRow))
                                .accessibilityIdentifier("lesson-answer")
                                .toolbar {
                                    ToolbarItemGroup(placement: .keyboard) {
                                        Spacer()
                                        Button("Done") { writing = false }
                                    }
                                }
                            Button(revealed ? "Hide answer" : "Show answer") {
                                writing = false
                                revealed.toggle()
                            }
                            .frame(minHeight: 44)
                            .accessibilityIdentifier("lesson-reveal")
                            if revealed {
                                Text(verbatim: answer).lineSpacing(4).textSelection(.enabled)
                                    .accessibilityIdentifier("lesson-solution")
                                    .id("solution")
                            }
                        }
                    }
                    if let title = step.exerciseTitle {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Practice").font(.headline)
                            Text(verbatim: title)
                        }
                    }
                    if !step.links.isEmpty {
                        VStack(alignment: .leading, spacing: 0) {
                            Text("Resources").font(.headline)
                            RecallLinks(links: step.links)
                        }
                    }
                    if lesson == nil && card == nil && step.exerciseTitle == nil && step.links.isEmpty {
                        Text("No lesson materials for this step yet.").foregroundStyle(Mono.textMuted)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(20)
            }
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: revealed) { _, shown in
                if shown { scroll.scrollTo("solution", anchor: .center) }
            }
        }
        .background(Mono.background)
        .safeAreaInset(edge: .bottom) {
            if !writing {
                Button(step.done ? "Undo completion" : "Mark done") {
                    app.model.setLessonDone(item: item, done: !step.done)
                }
                .buttonStyle(PrimaryButtonStyle())
                .disabled(app.pairingBusy)
                .accessibilityIdentifier("lesson-done")
                .padding(.horizontal, 20)
                .padding(.vertical, 10)
                .background(Mono.background)
            }
        }
    }
}
