import SwiftUI

enum SetupPart: Int {
    case computer, ring, project, job, wall

    static let steps: [Self] = [.computer, .ring, .project, .job]

    var color: Color {
        switch self {
        case .computer: Mono.color(0xe8c547)
        case .ring: Mono.color(0x4ade80)
        case .project: Mono.color(0x7dd3fc)
        case .job: Mono.color(0xb9a7f0)
        case .wall: Mono.color(0x171717)
        }
    }

    var label: String {
        switch self {
        case .computer: "Computer"
        case .ring: "Alerts"
        case .project: "Project"
        case .job: "First job"
        case .wall: "Setup"
        }
    }
}

struct SetupWord: Equatable {
    let name: String
    var fill: Double = 1
    var split = false

    var value: String { "\(name), \(fill == 1 ? "ready" : "not set up")" }
}

struct SetupSentence: View {
    let part: SetupPart
    let visited: SetupPart
    let words: [SetupWord]
    let change: (SetupPart, CGRect) -> Void
    @ScaledMetric(relativeTo: .subheadline) private var em: CGFloat = 14

    private var ink: Color { SetupPart.wall.color }
    // Once two buttons can wrap onto neighboring lines, keep their targets apart.
    private var lineHeight: CGFloat { max(em * 1.7, visited.rawValue > 1 ? 44 : 0) }

    var body: some View {
        ChipFlow(spacing: 0) {
            text("Reach")
            word(.computer)
            text("from")
            text("here.")
            word(.ring)
            text("when")
            text("it")
            text("needs")
            text("me.")
            text("Open")
            word(.project, stop: true)
            text("First,")
            word(.job, stop: true)
        }
        .padding(.vertical, (em * 1.7 - lineHeight) / 2)
        .font(.system(size: em, weight: .medium))
        .accessibilityRepresentation {
            Text(verbatim: "Reach \(spoken(.computer)) from here. \(spoken(.ring)) when it needs me. Open \(spoken(.project)). First, \(spoken(.job)).")
            ForEach(SetupPart.steps, id: \.self) { step in
                if step != part && step.rawValue <= visited.rawValue {
                    Button("Change \(step.label.lowercased()), \(spoken(step))") { change(step, .zero) }
                }
            }
        }
    }

    private func spoken(_ step: SetupPart) -> String
    {
        step.rawValue <= visited.rawValue ? words[step.rawValue].name : "\(step.label), still to do"
    }

    private func text(_ string: String) -> some View
    {
        Text(verbatim: string)
            .frame(minHeight: lineHeight)
            .padding(.trailing, em * 0.28)
    }

    private func word(_ step: SetupPart, stop: Bool = false) -> some View
    {
        let title = Text(verbatim: words[step.rawValue].name).fontWeight(.heavy)
        return HStack(spacing: 0) {
            if step == part {
                title
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
                    .foregroundStyle(part.color)
                    .background(ink, in: RoundedRectangle(cornerRadius: 3))
            } else if step.rawValue <= visited.rawValue {
                ChangeWord(title: title) { change(step, $0) }
                    // Keep the 44-point hit area centered on the sentence line.
                    .padding(.vertical, min(0, (lineHeight - 44) / 2))
            } else {
                Canvas { context, size in
                    for y in stride(from: CGFloat.zero, to: size.height, by: 5) {
                        context.fill(Path(CGRect(x: 0, y: y, width: size.width, height: 2)), with: .foreground)
                    }
                }
                .frame(width: 4.2 * em, height: 0.72 * em)
                .opacity(0.55)
            }
            if stop { Text(".") }
        }
        .lineLimit(1)
        .truncationMode(.middle)
        .frame(minHeight: lineHeight)
        .padding(.trailing, em * 0.28)
    }
}

private struct ChangeWord: View {
    let title: Text
    let change: (CGRect) -> Void
    @LocalState private var frame = CGRect.zero

    var body: some View {
        Button { change(frame) } label: {
            title
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .named("setup")) } action: { frame = $0 }
    }
}

struct SetupDotStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var calm
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View
    {
        configuration.label
            .scaleEffect(enabled ? (configuration.isPressed ? 0.95 : 1) : 0.88)
            .animation(calm ? nil : .timingCurve(0.2, 0.8, 0.2, 1, duration: 0.2), value: configuration.isPressed)
    }
}
