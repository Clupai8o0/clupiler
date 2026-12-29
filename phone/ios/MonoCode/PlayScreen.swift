import MonoCore
import SwiftUI

struct MoreCard<Picture: View>: View {
    let name: String
    let line: String
    let open: () -> Void
    @ViewBuilder let picture: () -> Picture

    var body: some View {
        Button(action: open) {
            VStack(alignment: .leading, spacing: 2) {
                picture()
                    .accessibilityHidden(true)
                    .padding(.bottom, 14)
                Text(verbatim: name)
                    .font(.headline)
                Text(verbatim: line)
                    .font(.footnote)
                    .foregroundStyle(Mono.textMuted)
            }
            .multilineTextAlignment(.leading)
            .foregroundStyle(Mono.text)
            .padding(16)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(Mono.surface, in: .mono(Mono.radiusCard))
            .contentShape(Rectangle())
        }
        .buttonStyle(ChatButtonStyle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(name), \(line)")
        .accessibilityAddTraits(.isButton)
    }
}

struct PlayScreen: View {
    @EnvironmentObject private var state: AppState
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let columns = Array(repeating: GridItem(.flexible(), spacing: 12), count: typeSize.isAccessibilitySize ? 1 : 2)
        ScrollView {
            LazyVGrid(columns: columns, spacing: 12) {
                ForEach(GamesKt.GAMES, id: \.id) { game in
                    MoreCard(name: game.name, line: game.line, open: { state.open(.game(game)) }) {
                        GamePicture(game: game)
                    }
                    .accessibilityIdentifier("game-\(game.id)")
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 24)
        }
        .accessibilityIdentifier("play-list")
        .background(Mono.background)
        .pageBar(title: "Play")
    }
}

private struct GamePicture: View {
    @Environment(\.displayScale) private var scale
    let game: Game

    var body: some View {
        let rows = game.picture
        let tint = Color(red: Double(game.color >> 16) / 255,
                         green: Double((game.color >> 8) & 255) / 255,
                         blue: Double(game.color & 255) / 255)
        Canvas { context, size in
            let step = floor(size.width * scale / CGFloat(rows.count)) / scale
            for (y, row) in rows.enumerated() {
                for (x, pixel) in row.enumerated() {
                    let color: Color
                    switch pixel {
                    case "#": color = tint
                    case "+": color = Mono.text
                    case "-": color = tint.opacity(0.55)
                    default: continue
                    }
                    let rect = CGRect(x: CGFloat(x) * step, y: CGFloat(y) * step, width: step, height: step)
                    context.fill(Path(rect), with: .color(color), style: FillStyle(antialiased: false))
                }
            }
        }
        .frame(width: 48, height: 48)
    }
}
