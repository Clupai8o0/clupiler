import XCTest
import SwiftUI
@testable import MonoCode

nonisolated final class MarkdownTests: XCTestCase {
    @MainActor private func parse(_ text: String) -> [MarkdownPiece]
    {
        MarkdownPiece.parse(text, fonts: RowFonts(category: .large))
    }

    @MainActor func testHeadingsParagraphsAndQuote()
    {
        let rows = parse("# Title\n## Sub **bold**\n### Three ###\nOne\nTwo\n\nNext\n> first line\n> second *line*")
        XCTAssertEqual(rows.map(\.kind), [.heading(1), .heading(2), .heading(3), .paragraph, .paragraph, .quote])
        XCTAssertEqual(rows.map(\.label), ["Title", "Sub bold", "Three", "One\nTwo", "Next", "first line\nsecond line"])
    }

    @MainActor func testListDepthAndNumbering()
    {
        let rows = parse("- first\n  - nested\n    * deep\n+ sibling\n1. one\n2. two\n10. ten")
        XCTAssertEqual(rows.map(\.kind), [
            .list(marker: "•", depth: 0), .list(marker: "•", depth: 1), .list(marker: "•", depth: 2),
            .list(marker: "•", depth: 0), .list(marker: "1.", depth: 0), .list(marker: "2.", depth: 0),
            .list(marker: "10.", depth: 0)
        ])
    }

    @MainActor func testFencesPreserveNewlinesAndUnfinishedCode()
    {
        let rows = parse("~~~kotlin\nval x = 1 * 2\nprintln(x)\n~~~\nHere is code:\n~~~sh\necho hello\n")
        XCTAssertEqual(rows.map(\.kind), [.code(language: "kotlin"), .paragraph, .code(language: "sh")])
        XCTAssertEqual(rows.map(\.label), ["val x = 1 * 2\nprintln(x)", "Here is code:", "echo hello\n"])
    }

    @MainActor func testTaskUsesTheBlockAndPieceIndexAndKeepsLinks() throws
    {
        let source = "- **Ship?**\n  1. [X] Now (recommended): see [review](https://example.com)\n  - [ ] Wait"
        let rows = MarkdownPiece.parse(source, fonts: RowFonts(category: .large), blockID: "reply")
        let choice = try XCTUnwrap(rows.dropFirst().first)
        XCTAssertEqual(choice.kind, .task(depth: 1, checked: true, pick: "Ship? Now: see review",
                                          key: "reply#1 Ship? Now: see review"))
        XCTAssertEqual(choice.label, "Now (recommended): see review")
        XCTAssertEqual(choice.text.runs.compactMap(\.link).map(\.absoluteString), ["https://example.com"])
        XCTAssertEqual(rows.last?.kind, .task(depth: 1, checked: false, pick: "Ship? Wait", key: "reply#2 Ship? Wait"))
    }

    @MainActor func testLongCodeKeepsEveryLineAndOnlyItsTailChanges()
    {
        let lines = (1...95).map { $0 % 7 == 0 ? "" : "line \($0)" }
        let code = lines.joined(separator: "\n")
        let chunks = MarkdownPiece.codeChunks(code)
        XCTAssertEqual(chunks.count, 3)
        XCTAssertEqual(chunks.joined(separator: "\n"), code)
        XCTAssertEqual(MarkdownPiece.codeChunks(code + "\nnext").prefix(2), chunks.prefix(2))
        XCTAssertEqual(parse("```swift\n\(code)\n```").first?.code, chunks)
        XCTAssertEqual(MarkdownPiece.codeChunks(""), [""])
    }

    @MainActor func testInlineStylesLinksAndLiteralMarkers() throws
    {
        let text = "Use **bold**, *star*, _under_, `raw *code*`, and [Mono](https://example.com/a(b))."
        let piece = try XCTUnwrap(parse(text).first)
        XCTAssertEqual(piece.label, "Use bold, star, under,  raw *code* , and Mono.")
        let runs = piece.text.runs
        XCTAssertEqual(runs.compactMap(\.link).map(\.absoluteString), ["https://example.com/a(b)"])
        XCTAssertTrue(runs.contains { $0.backgroundColor == Mono.surfaceRaised })
        let literal = "Compute 2 * 3 * 4 and keep foo_bar_baz intact."
        XCTAssertEqual(parse(literal).first?.label, literal)
    }

    @MainActor func testTableCellsNameTheirColumnAndTheCursorSitsInTheLastFilledOne() throws
    {
        var piece = try XCTUnwrap(parse("| Name | Time |\n|---|--:|\n| **Ship** `it` | 4 min |\n| [Docs](https://example.com) |").first)
        XCTAssertEqual(piece.kind, .table)
        let table = try XCTUnwrap(piece.table)
        XCTAssertEqual(table.columns, 2)
        XCTAssertEqual(table.cells.map(\.label), ["Name", "Time", "Name: Ship  it ", "Time: 4 min", "Name: Docs", ""])
        XCTAssertEqual(table.cells.map(\.isHeader), [true, true, false, false, false, false])
        XCTAssertEqual(table.cells.prefix(2).map(\.align), [.leading, .trailing])
        XCTAssertEqual(table.cells[4].text.runs.compactMap(\.link).map(\.absoluteString), ["https://example.com"])
        piece.addCursor()
        XCTAssertFalse(piece.separateCursor)
        XCTAssertEqual(piece.table?.cells.map { String($0.text.characters).hasSuffix("▍") },
                       [false, false, false, false, true, false])
    }

    @MainActor func testATableWrapsToTheRoomAndOnlyAWideOneScrolls() throws
    {
        let long = String(repeating: "several words ", count: 20)
        func size(_ source: String) throws -> CGSize
        {
            let piece = try XCTUnwrap(parse(source).first)
            let host = UIHostingController(rootView: MarkdownText(piece: piece) { _, _, _ in })
            return host.sizeThatFits(in: CGSize(width: 361, height: CGFloat.greatestFiniteMagnitude))
        }
        let short = try size("| a | b |\n|---|---|\n| one | two |")
        let wrapped = try size("| a | b |\n|---|---|\n| \(long) | two |")
        let wide = try size("| a | b | c | d |\n|---|---|---|---|\n| \(long) | \(long) | \(long) | \(long) |")
        XCTAssertLessThan(short.height, 90)
        XCTAssertGreaterThan(wrapped.height, short.height + 60)
        XCTAssertGreaterThan(wide.height, wrapped.height)
        for size in [short, wrapped, wide] { XCTAssertEqual(size.width, 361, accuracy: 0.5) }
    }

    @MainActor func testALongTableIsQuickToLayOut() throws
    {
        let rows = (1...100).map { "| Row \($0) | Done | \($0) min | Some words that go on past one line of the phone |" }
        let piece = try XCTUnwrap(parse((["| Name | State | Time | Notes |", "|---|---|--:|---|"] + rows).joined(separator: "\n")).first)
        let began = CACurrentMediaTime()
        let host = UIHostingController(rootView: MarkdownText(piece: piece) { _, _, _ in })
        let size = host.sizeThatFits(in: CGSize(width: 361, height: CGFloat.greatestFiniteMagnitude))
        let took = CACurrentMediaTime() - began
        print("SPEED table100 \(Int(took * 1000)) ms, height \(size.height)")
        XCTAssertLessThan(took, 1)
    }

    @MainActor func testWrittenOutAddressesOpenAndAPromptKeepsItsText() throws
    {
        let fonts = RowFonts(category: .large)
        let source = "Look at **https://a.org/x_y**, `README.md` and *this* https://b.org. `https://c.org`"
        let prompt = MarkdownPiece.userText(source, fonts: fonts)
        XCTAssertEqual(String(prompt.characters), source.replacingOccurrences(of: "`README.md`", with: " README.md "))
        XCTAssertEqual(prompt.runs.compactMap(\.link).filter { $0.scheme == "https" }.map(\.absoluteString),
                       ["https://a.org/x_y", "https://b.org"])
        XCTAssertEqual(prompt.runs.compactMap(\.link).compactMap(ChatFileURL.link).map(\.path), ["README.md"])
        let reply = try XCTUnwrap(MarkdownPiece.parse(source, fonts: fonts).first)
        XCTAssertEqual(reply.text.runs.compactMap(\.link).map(\.absoluteString).filter { $0.hasPrefix("https") },
                       ["https://a.org/x_y", "https://b.org", "https://c.org"])
    }
}
