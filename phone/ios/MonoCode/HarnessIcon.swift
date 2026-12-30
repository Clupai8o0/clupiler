import SwiftUI

/// The agent's mark, as on the Mac. An added or unknown agent gets its first letter on a neutral tile.
struct HarnessIcon: View {
    private static let colored: Set<String> = ["claude", "codex", "antigravity", "omp"]
    private static let plain: Set<String> = ["cursor", "grok", "opencode", "pi", "fx", "hermes", "devin"]

    @ScaledMetric private var side: CGFloat
    let harness: String
    let name: String

    init(harness: String, name: String? = nil, size: CGFloat)
    {
        self.harness = harness
        self.name = name ?? DisplayNames.agent(harness)
        _side = ScaledMetric(wrappedValue: size, relativeTo: .caption)
    }

    var body: some View {
        if Self.colored.contains(harness) || Self.plain.contains(harness) {
            mark
                .scaledToFit()
                .foregroundStyle(Mono.text)
                .frame(width: side, height: side)
                .accessibilityHidden(true)
        } else {
            letterTile
        }
    }

    private var letterTile: some View {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let letter = trimmed.first.map { String($0).uppercased() } ?? "?"
        return ZStack {
            RoundedRectangle(cornerRadius: side * 0.28, style: .continuous)
                .fill(Mono.fillStrong)
            Text(verbatim: letter)
                .font(.system(size: side * 0.56, weight: .semibold))
                .foregroundStyle(Mono.text)
                .lineLimit(1)
                .minimumScaleFactor(0.6)
        }
        .frame(width: side, height: side)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: name))
    }

    private var mark: Image {
        if Self.colored.contains(harness) {
            Image("harness-\(harness)").renderingMode(.original).resizable()
        } else {
            Image("harness-\(harness)").renderingMode(.template).resizable()
        }
    }
}
