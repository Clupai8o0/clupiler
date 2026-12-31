import CoreText
import MonoCore
import SwiftUI

// The reference closes 11% of the remaining distance every 16.7 ms.
private nonisolated struct ReelSpring: CustomAnimation {
    func animate<V: VectorArithmetic>(value: V, time: TimeInterval, context: inout AnimationContext<V>) -> V?
    {
        let remaining = pow(0.89, time / 0.0167)
        return remaining < 0.0005 ? nil : value.scaled(by: 1 - remaining)
    }
}

struct SetupReel: View {
    let words: [SetupWord]
    let index: Int
    let select: (Int) -> Void
    let activate: () -> Void
    @Environment(\.accessibilityReduceMotion) private var calm
    @LocalState private var laps = 0
    @LocalState private var entering = true
    @GestureState private var drag = 0.0

    var body: some View {
        let spin = entering && words.count > 1 && !calm ? max(3, words.count) : 0
        let position = Double(index + laps * words.count - spin) + drag
        let fill = words[0].fill
        GeometryReader { box in
            let travel = max(1, box.size.height * 0.5)
            let swipe = DragGesture(minimumDistance: 6)
                .updating($drag) { value, shift, _ in
                    shift = -value.translation.height / travel
                }
                .onEnded { value in
                    let distance = -value.translation.height / travel
                    let velocity = min(2, max(-2, -value.velocity.height * 0.12 / travel))
                    turn(Int((distance + velocity * 0.6).rounded()))
                }
            SetupPoster(words: words, position: position, fill: fill)
                .equatable()
                .animation(calm ? nil : Animation(ReelSpring()), value: position)
                .animation(calm ? nil : .linear(duration: 0.7), value: fill)
                .contentShape(Rectangle())
                .highPriorityGesture(swipe, isEnabled: words.count > 1)
                .onTapGesture { turn(1) }
        }
        .onAppear { entering = false }
        .onChange(of: words.count) { laps = 0 }
        .sensoryFeedback(.selection, trigger: index)
        .accessibilityElement(children: .ignore)
        .accessibilityAction { turn(1) }
        .accessibilityAdjustableAction { direction in
            if words.count > 1 { turn(direction == .increment ? 1 : -1) }
        }
    }

    private func turn(_ amount: Int)
    {
        guard words.count > 1 else { return activate() }
        let target = index + amount
        let choice = (target % words.count + words.count) % words.count
        laps += (target - choice) / words.count
        select(choice)
    }
}

struct SetupPoster: View, Animatable, Equatable {
    let words: [SetupWord]
    var position: Double
    var fill: Double
    var wall = false

    nonisolated var animatableData: AnimatablePair<Double, Double> {
        get { AnimatablePair(position, fill) }
        set { position = newValue.first; fill = newValue.second }
    }

    var body: some View {
        Canvas { context, size in
            let center = Int(position.rounded())
            let radius = words.count > 1 ? 2 : 0
            let rows = ((center - radius)...(center + radius)).compactMap { i -> (Int, Double)? in
                let distance = Double(i) - position
                let weight = exp(-2.3 * distance * distance)
                return weight > 0.02 ? ((i % words.count + words.count) % words.count, weight) : nil
            }
            let total = rows.reduce(0) { $0 + $1.1 }
            var y = 0.0
            for (i, weight) in rows {
                let height = size.height * weight / total
                if height > 5 {
                    let word = words[i]
                    let rect = CGRect(x: 0, y: y, width: size.width, height: height)
                    draw(word, in: rect, fill: i == 0 ? fill : word.fill, context: context)
                }
                y += height
            }
        }
    }

    private func draw(_ word: SetupWord, in rect: CGRect, fill: Double, context: GraphicsContext)
    {
        var pen = context
        if fill < 0.995 {
            let pitch: CGFloat = rect.height > 200 ? 15 : rect.height > 70 ? 10 : 6
            // Stripes travel one point per 40 ms during the 700 ms fill.
            let base = 0.36
            let offset = fill == word.fill ? 0 : (fill - base) / (1 - base) * 17.5
            var stripes = Path()
            for y in stride(from: rect.minY + offset.truncatingRemainder(dividingBy: pitch) - pitch,
                            to: rect.maxY, by: pitch) {
                stripes.addRect(CGRect(x: rect.minX, y: y + pitch * (1 - fill), width: rect.width, height: pitch * fill))
            }
            pen.clip(to: stripes)
        }
        let text = word.name.uppercased()
        let lines = word.split && !wall ? text.components(separatedBy: " ")
            : Self.broken(text, width: wall ? SetupGuideKt.POSTER_WALL : SetupGuideKt.POSTER_PAGE)
        let height = (rect.height - min(8, rect.height * 0.12)) / CGFloat(lines.count)
        for (index, line) in lines.enumerated() {
            let gap = index < lines.count - 1 ? min(8, height * 0.1) : 0
            var brush = pen
            brush.translateBy(x: rect.minX, y: rect.minY + CGFloat(index) * height)
            // Color emoji have no glyph outlines. Keep the entire name together.
            guard let path = Self.outline(line) else {
                let label = brush.resolve(Text(verbatim: line).font(.custom("AvenirNextCondensed-Heavy", fixedSize: 200)))
                let size = label.measure(in: CGSize(width: CGFloat.infinity, height: .infinity))
                brush.scaleBy(x: rect.width / max(1, size.width), y: (height - gap) / max(1, size.height))
                brush.draw(label, at: .zero, anchor: .topLeading)
                continue
            }
            let box = path.boundingBoxOfPath
            guard box.width > 0, box.height > 0 else { continue }
            brush.scaleBy(x: rect.width / box.width, y: -(height - gap) / box.height)
            brush.translateBy(x: -box.minX, y: -box.maxY)
            brush.fill(Path(path), with: .foreground)
        }
    }

    private static let breaks = NSCache<NSString, NSArray>()

    // Asked for on every frame of a spin.
    private static func broken(_ text: String, width: Int32) -> [String]
    {
        let key = "\(width) \(text)" as NSString
        if let cached = breaks.object(forKey: key) as? [String] { return cached }
        let lines = SetupGuideKt.posterLines(name: text, width: width)
        breaks.countLimit = 64
        breaks.setObject(lines as NSArray, forKey: key)
        return lines
    }

    private static let outlines = NSCache<NSString, CGPath>()

    private static func outline(_ text: String) -> CGPath?
    {
        if let cached = outlines.object(forKey: text as NSString) { return cached }
        let face = CTFontCreateWithName("AvenirNextCondensed-Heavy" as CFString, 200, nil)
        let line = CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: [.font: face]))
        let path = CGMutablePath()
        // Use the shaped runs so names keep kerning and fallback fonts.
        for run in CTLineGetGlyphRuns(line) as! [CTRun] {
            let font = (CTRunGetAttributes(run) as NSDictionary)[kCTFontAttributeName] as! CTFont
            if CTFontGetSymbolicTraits(font).contains(.traitColorGlyphs) { return nil }
            let count = CTRunGetGlyphCount(run)
            var glyphs = [CGGlyph](repeating: 0, count: count)
            var points = [CGPoint](repeating: .zero, count: count)
            CTRunGetGlyphs(run, CFRange(), &glyphs)
            CTRunGetPositions(run, CFRange(), &points)
            for i in glyphs.indices {
                if let glyph = CTFontCreatePathForGlyph(font, glyphs[i], nil) {
                    path.addPath(glyph, transform: CGAffineTransform(translationX: points[i].x, y: points[i].y))
                }
            }
        }
        outlines.countLimit = 64
        outlines.setObject(path, forKey: text as NSString)
        return path
    }
}
