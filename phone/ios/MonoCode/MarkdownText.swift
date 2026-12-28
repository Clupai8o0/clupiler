import MonoCore
import SwiftUI

nonisolated enum ChatFileURL
{
    static let scheme = "monofile-open"

    // Preserve the original escapes so a literal # or % survives the round trip.
    static func make(_ reference: String) -> URL?
    {
        var parts = URLComponents()
        parts.scheme = scheme
        parts.queryItems = [URLQueryItem(name: "ref", value: reference)]
        return parts.url
    }

    static func link(_ url: URL) -> FileLink?
    {
        guard url.scheme == scheme, let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let reference = parts.queryItems?.first(where: { $0.name == "ref" })?.value else {
            return nil
        }
        return FileLinksKt.fileLink(url: reference)
    }
}

// Resolve sizes once per content-size category, including the two fractional
// sizes that SwiftUI's relative system fonts don't support until iOS 26.
nonisolated struct RowFonts: Equatable, Sendable {
    let body: CGFloat
    let table: CGFloat
    let headings: [CGFloat]

    @MainActor init(category: UIContentSizeCategory)
    {
        let traits = UITraitCollection(preferredContentSizeCategory: category)
        body = UIFont.preferredFont(forTextStyle: .body, compatibleWith: traits).pointSize
        table = UIFont.preferredFont(forTextStyle: .subheadline, compatibleWith: traits).pointSize
        headings = [
            UIFont.preferredFont(forTextStyle: .title3, compatibleWith: traits).pointSize,
            UIFontMetrics(forTextStyle: .title3).scaledValue(for: 18, compatibleWith: traits),
            UIFont.preferredFont(forTextStyle: .callout, compatibleWith: traits).pointSize
        ]
    }
}

nonisolated struct MarkdownTable: Equatable, Sendable {
    struct Cell: Equatable, Sendable {
        var text: AttributedString
        let label: String
        let isHeader: Bool
        let align: HorizontalAlignment
    }

    let columns: Int
    var cells: [Cell]
}

nonisolated struct MarkdownPiece: Equatable, Sendable {
    enum Kind: Equatable {
        case paragraph
        case heading(Int)
        case list(marker: String, depth: Int)
        case task(depth: Int, checked: Bool, pick: String, key: String)
        case quote
        case code(language: String?)
        case table
        case cursor
    }

    let kind: Kind
    var text: AttributedString
    let label: String
    var taskStreaming = false
    var separateCursor = false
    var code: [String] = []
    var table: MarkdownTable?

    static func parse(_ source: String, fonts: RowFonts, blockID: String = "") -> [Self]
    {
        MarkdownKt.parseMarkdown(text: source).enumerated().map { index, block in
            switch onEnum(of: block) {
            case .paragraph(let p):
                formatted(.paragraph, p.spans, fonts)
            case .heading(let h):
                formatted(.heading(Int(h.level)), h.spans, fonts)
            case .bullet(let b):
                formatted(.list(marker: "•", depth: Int(b.depth)), b.spans, fonts)
            case .numbered(let n):
                formatted(.list(marker: "\(n.n).", depth: 0), n.spans, fonts)
            case .task(let t):
                formatted(.task(depth: Int(t.depth), checked: t.checked, pick: t.pick,
                                key: DraftPicksKt.pickKey(blockId: blockID, index: Int32(index), pick: t.pick)),
                          t.spans, fonts)
            case .quote(let q):
                formatted(.quote, q.spans, fonts)
            case .code(let c):
                Self(kind: .code(language: c.lang?.nonBlank), text: AttributedString(c.text), label: c.text,
                     code: codeChunks(c.text))
            case .table(let t):
                tabled(t, fonts)
            }
        }
    }

    private static func tabled(_ source: MdBlockTable, _ fonts: RowFonts) -> Self
    {
        let header = source.header.map { formatted(.table, $0, fonts, header: true) }
        var cells: [MarkdownTable.Cell] = []
        for (index, piece) in (header + source.rows.joined().map { formatted(.table, $0, fonts) }).enumerated() {
            let column = index % header.count
            let isHeader = index < header.count
            // VoiceOver reads one cell at a time, so each one says its column.
            let name = isHeader || header[column].label.isEmpty ? "" : "\(header[column].label): "
            let align: HorizontalAlignment = switch source.aligns[column] {
            case .start: .leading
            case .center: .center
            case .end: .trailing
            }
            cells.append(.init(text: piece.text, label: piece.label.isEmpty ? "" : name + piece.label,
                               isHeader: isHeader, align: align))
        }
        return Self(kind: .table, text: "", label: "", table: MarkdownTable(columns: header.count, cells: cells))
    }

    // Only replace file spans. Everything around them is the prompt as it was typed.
    static func userText(_ source: String, fonts: RowFonts) -> AttributedString
    {
        guard source.contains("](") || source.contains("`") ||
                source.range(of: "https?://", options: [.regularExpression, .caseInsensitive]) != nil else { return plainText(source) }
        var text = AttributedString()
        var rest = source[...]
        for span in MarkdownKt.parseInline(text: source) {
            let end: String.Index
            switch onEnum(of: span) {
            case .code(let code):
                guard let match = rest.range(of: "`\(code.text)`", options: .anchored) else {
                    return AttributedString(source)
                }
                end = match.upperBound
            case .link(let link) where !rest.hasPrefix("[") && !rest.hasPrefix("!["):
                // A bare address, perhaps with emphasis around it.
                let marks = rest.prefix { $0 == "*" || $0 == "_" }.count
                let literal = rest.prefix(link.url.count + marks * 2)
                var part = AttributedString(literal)
                part.link = URL(string: link.url)
                part.foregroundColor = part.link == nil ? nil : Mono.link
                text += part
                rest = rest[literal.endIndex...]
                continue
            case .link(let link):
                guard rest.hasPrefix("[") || rest.hasPrefix("!["), let marker = rest.range(of: "]("),
                      let url = rest[marker.upperBound...].range(of: link.url),
                      let suffix = rest[url.upperBound...].prefixMatch(of: #/>?\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')?\s*\)/#) else {
                    return AttributedString(source)
                }
                end = suffix.range.upperBound
            case .plain(let plain):
                text += AttributedString(plain.text)
                rest = rest.dropFirst(plain.text.count)
                continue
            case .bold(let bold):
                let literal = rest.prefix(bold.text.count + 4)
                text += AttributedString(literal)
                rest = rest[literal.endIndex...]
                continue
            case .italic(let italic):
                let literal = rest.prefix(italic.text.count + 2)
                text += AttributedString(literal)
                rest = rest[literal.endIndex...]
                continue
            }
            let part = formatted(.paragraph, [span], fonts).text
            text += part.link?.scheme == ChatFileURL.scheme ? part : AttributedString(rest[..<end])
            rest = rest[end...]
        }
        text += AttributedString(rest)
        return text
    }

    private static func plainText(_ source: String) -> AttributedString
    {
        var text = AttributedString(source)
        if FileLinksKt.fileInCode(text: source) != nil {
            text.link = ChatFileURL.make(source)
            text.foregroundColor = Mono.link
        }
        return text
    }

    // One Text for a long block is measured and drawn again for every streamed line.
    static func codeChunks(_ text: String, size: Int = 40) -> [String]
    {
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
        return stride(from: 0, to: lines.count, by: size).map { start in
            lines[start..<min(start + size, lines.count)].joined(separator: "\n")
        }
    }

    mutating func addCursor()
    {
        if case .code = kind {
            separateCursor = true
        } else if let last = table?.cells.lastIndex(where: { !$0.label.isEmpty }) {
            // The row being written has its later cells still empty.
            table?.cells[last].text += Self.cursor
        } else if label.isEmpty {
            separateCursor = true
        } else {
            text += Self.cursor
        }
    }

    private static var cursor: AttributedString {
        var cursor = AttributedString(" ▍")
        cursor.foregroundColor = Mono.textFaint
        return cursor
    }

    private static func formatted(_ kind: Kind, _ spans: [any MdSpan], _ fonts: RowFonts, header: Bool = false) -> Self
    {
        var size = kind == .table ? fonts.table : fonts.body
        var weight: Font.Weight = header ? .medium : .regular
        if case .heading(let level) = kind {
            weight = .semibold
            if fonts.headings.indices.contains(level - 1) {
                size = fonts.headings[level - 1]
            }
        }
        let font = Font.system(size: size, weight: weight)
        var text = AttributedString()
        for span in spans {
            var part: AttributedString
            switch onEnum(of: span) {
            case .plain(let p):
                part = spans.count == 1 ? plainText(p.text) : AttributedString(p.text)
                part.font = font
            case .bold(let b):
                part = AttributedString(b.text)
                part.font = font.weight(.semibold)
            case .italic(let i):
                part = AttributedString(i.text)
                part.font = font.italic()
            case .code(let c):
                part = AttributedString(" \(c.text) ")
                part.font = .system(size: size * 0.9, design: .monospaced)
                part.backgroundColor = Mono.surfaceRaised
                if FileLinksKt.fileInCode(text: c.text) != nil {
                    part.link = ChatFileURL.make(c.text)
                } else if ChatItemsKt.isSite(text: c.text) {
                    part.link = URL(string: c.text)
                }
                part.foregroundColor = part.link == nil ? Mono.text : Mono.link
            case .link(let l):
                part = AttributedString(l.label)
                part.font = font
                if FileLinksKt.fileLink(url: l.url) != nil {
                    part.link = ChatFileURL.make(l.url)
                } else if let url = URL(string: l.url), let scheme = url.scheme?.lowercased(),
                          !["file", "javascript", "data", FileWebPath.scheme, ChatFileURL.scheme].contains(scheme) {
                    part.link = url
                }
                if part.link != nil {
                    part.foregroundColor = Mono.link
                    part.underlineStyle = .single
                }
            }
            text += part
        }
        return Self(kind: kind, text: text, label: String(text.characters))
    }
}

struct MarkdownText: View {
    let piece: MarkdownPiece
    let pick: (String, String, Bool) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            switch piece.kind {
            case .paragraph:
                content
            case .heading:
                content.accessibilityAddTraits(.isHeader)
            case .list(let marker, let depth):
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(verbatim: marker).foregroundStyle(Mono.textMuted)
                    content
                }
                .padding(.leading, CGFloat(depth) * 14)
            case .task(let depth, let checked, let choice, let key):
                TaskBox(piece: piece, depth: depth, checked: checked, key: key) { ticked in
                    pick(key, choice, ticked)
                }
            case .quote:
                content
                    .foregroundStyle(Mono.textMuted)
                    .padding(.leading, 12)
                    .overlay(alignment: .leading) {
                        Mono.textFaint.frame(width: 2).accessibilityHidden(true)
                    }
            case .code(let language):
                VStack(alignment: .leading, spacing: 6) {
                    if let language {
                        Text(verbatim: language).font(.caption2.monospaced()).foregroundStyle(Mono.textFaint)
                    }
                    ScrollView(.horizontal) {
                        VStack(alignment: .leading, spacing: 2) {
                            ForEach(piece.code.indices, id: \.self) { index in
                                Text(verbatim: piece.code[index]).fixedSize()
                            }
                        }
                        .font(.footnote.monospaced())
                    }
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(12)
                .background(Mono.surface, in: .mono(Mono.radiusRow))
                .overlay { RoundedRectangle(cornerRadius: Mono.radiusRow).strokeBorder(Mono.stroke) }
            case .table:
                if let table = piece.table {
                    TableBox(table: table)
                }
            case .cursor:
                EmptyView()
            }
            if piece.separateCursor {
                Text("▍").foregroundStyle(Mono.textFaint).accessibilityHidden(true)
            }
        }
        .font(.body)
        .lineSpacing(3)
        .tint(Mono.link)
    }

    private var content: some View {
        Text(piece.text)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityLabel(Text(verbatim: piece.label))
    }
}

private struct TableBox: View {
    let table: MarkdownTable

    var body: some View {
        // The grid's ideal width is its narrowest, so it only scrolls when even that is too wide.
        ViewThatFits(in: .horizontal) {
            grid(least: 140)
            ScrollView(.horizontal) { grid(least: 220) }
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Mono.surface, in: .mono(Mono.radiusRow))
        .clipShape(.mono(Mono.radiusRow))
        .overlay { RoundedRectangle(cornerRadius: Mono.radiusRow).strokeBorder(Mono.stroke) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("table")
    }

    private func grid(least: Double) -> some View
    {
        TableLayout(columns: table.columns, aligns: table.cells.prefix(table.columns).map(\.align), least: least) {
            ForEach(table.cells.indices, id: \.self) { index in
                let cell = table.cells[index]
                Text(cell.text)
                    .foregroundStyle(cell.isHeader ? Mono.textMuted : Mono.text)
                    .multilineTextAlignment(cell.align == .leading ? .leading : cell.align == .center ? .center : .trailing)
                    .accessibilityLabel(Text(verbatim: cell.label))
                    .accessibilityAddTraits(cell.isHeader ? .isHeader : [])
                    .accessibilityHidden(cell.label.isEmpty)
            }
        }
        .lineSpacing(2)
        .padding(12)
    }
}

struct TableLayout: Layout {
    static let gap: CGFloat = 16
    static let rowGap: CGFloat = 14
    let columns: Int
    let aligns: [HorizontalAlignment]
    let least: Double

    struct Cache {
        var natural: [KotlinDouble] = []
        var width: CGFloat?
        var widths: [CGFloat] = []
        var heights: [CGFloat] = []
    }

    func makeCache(subviews: Subviews) -> Cache
    {
        var natural = [CGFloat](repeating: 0, count: columns)
        for (index, cell) in subviews.enumerated() {
            natural[index % columns] = max(natural[index % columns], cell.sizeThatFits(.unspecified).width.rounded(.up))
        }
        return Cache(natural: natural.map { KotlinDouble(value: $0) })
    }

    private func measure(_ width: CGFloat, _ subviews: Subviews, _ cache: inout Cache)
    {
        guard cache.width != width else { return }
        let room = max(0, width - Self.gap * CGFloat(columns - 1))
        let widths = MarkdownKt.tableColumns(natural: cache.natural, room: room, least: least, most: 320)
            .map { CGFloat(truncating: $0) }
        var heights = [CGFloat](repeating: 0, count: subviews.count / columns)
        for (index, cell) in subviews.enumerated() {
            let size = cell.sizeThatFits(ProposedViewSize(width: widths[index % columns], height: nil))
            heights[index / columns] = max(heights[index / columns], size.height)
        }
        cache.width = width
        cache.widths = widths
        cache.heights = heights
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) -> CGSize
    {
        measure(proposal.width ?? 0, subviews, &cache)
        return CGSize(width: cache.widths.reduce(0, +) + Self.gap * CGFloat(columns - 1),
                      height: cache.heights.reduce(0, +) + Self.rowGap * CGFloat(cache.heights.count - 1))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache)
    {
        measure(proposal.width ?? 0, subviews, &cache)
        var y = bounds.minY
        for (row, height) in cache.heights.enumerated() {
            var x = bounds.minX
            for (column, width) in cache.widths.enumerated() {
                let (part, anchor): (CGFloat, UnitPoint) = switch aligns[column] {
                case .center: (0.5, .top)
                case .trailing: (1, .topTrailing)
                default: (0, .topLeading)
                }
                subviews[row * columns + column].place(at: CGPoint(x: x + width * part, y: y), anchor: anchor,
                                                       proposal: ProposedViewSize(width: width, height: height))
                x += width + Self.gap
            }
            y += height + Self.rowGap
        }
    }
}

private struct TaskBox: View {
    @EnvironmentObject private var status: PickStatus
    @Environment(\.openURL) private var openURL
    let piece: MarkdownPiece
    let depth: Int
    let checked: Bool
    let key: String
    let pick: (Bool) -> Void

    private var ticked: Bool { status.ticked[key]?.boolValue ?? checked }

    private func toggle()
    {
        if !piece.taskStreaming { pick(!ticked) }
    }

    var body: some View {
        HStack(spacing: 8) {
            ZStack {
                let mark = RoundedRectangle.mono(5)
                mark.fill(ticked ? Mono.accent : .clear)
                mark.strokeBorder(ticked ? Mono.accent : Mono.textMuted, lineWidth: 1.5)
                if ticked {
                    Image(systemName: "checkmark")
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(Mono.onPrimary)
                }
            }
            .frame(width: 20, height: 20)
            Text(piece.text)
                .fixedSize(horizontal: false, vertical: true)
                .environment(\.isEnabled, true)
        }
        .padding(.leading, CGFloat(depth) * 14)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .contentShape(Rectangle())
        .gesture(TapGesture().onEnded { toggle() }, isEnabled: !piece.taskStreaming)
        .accessibilityElement(children: .ignore)
        .accessibilityIdentifier("task-box")
        .accessibilityLabel(Text(verbatim: piece.label))
        .accessibilityValue(ticked ? "Ticked" : "Not ticked")
        .accessibilityAddTraits([.isButton, .isToggle])
        .accessibilityAction { toggle() }
        .disabled(piece.taskStreaming)
        // The row is one VoiceOver element, so expose each inline link as an action.
        .accessibilityActions {
            ForEach(Array(piece.text.runs.enumerated()), id: \.offset) { _, run in
                if let url = run.link {
                    let label = String(piece.text[run.range].characters).trimmingCharacters(in: .whitespaces)
                    Button("Open \(label)") { openURL(url) }
                }
            }
        }
    }
}
