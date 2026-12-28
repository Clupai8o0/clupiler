package com.clupai.monocode.model

import kotlin.random.Random
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class MarkdownTest
{
    @Test
    fun tablesAlignColumnsAndParseInlineStylesWithoutOuterPipes()
    {
        val text = "**A** | B | C | D\n:- | :--: | --: | -\nx | *y* | `z` | [docs](a.md)"
        val table = parseMarkdown(text).single() as MdBlock.Table
        assertEquals(listOf(MdAlign.Start, MdAlign.Center, MdAlign.End, MdAlign.Start), table.aligns)
        assertEquals(listOf(MdSpan.Bold("A"), MdSpan.Plain("B"), MdSpan.Plain("C"), MdSpan.Plain("D")),
            table.header.map { it.single() })
        assertEquals(listOf(MdSpan.Plain("x"), MdSpan.Italic("y"), MdSpan.Code("z"), MdSpan.Link("docs", "a.md")),
            table.rows.single().map { it.single() })
    }

    @Test
    fun onlyUnescapedPipesSplitCellsEvenInCode()
    {
        val table = parseMarkdown("| A\\|B | C |\n|-|-|\n| `a\\|b` | c\\|\n`x|y`").single() as MdBlock.Table
        assertEquals(listOf(MdSpan.Plain("A|B")), table.header.first())
        assertEquals(listOf(listOf(MdSpan.Code("a|b")), listOf(MdSpan.Plain("c|"))), table.rows.first())
        assertEquals(listOf(listOf(MdSpan.Plain("`x")), listOf(MdSpan.Plain("y`"))), table.rows.last())
    }

    @Test
    fun tableRowsArePaddedOrTrimmedToTheHeader()
    {
        val table = parseMarkdown("A|B|C\n-|-|-\nsolo\n| x | y |\n1||3|4").single() as MdBlock.Table
        assertEquals(listOf(
            listOf(parseInline("solo"), emptyList(), emptyList()),
            listOf(parseInline("x"), parseInline("y"), emptyList()),
            listOf(parseInline("1"), emptyList(), parseInline("3")),
        ), table.rows)
    }

    @Test
    fun tableBreaksApplyOnlyToTextSpans()
    {
        val text = "|a<BR>b|**c<br/>d**|\n|-|-|\n_e<Br />f_ | `g<br>h` [i<br>j](url)"
        val table = parseMarkdown(text).single() as MdBlock.Table
        assertEquals(listOf(listOf(MdSpan.Plain("a\nb")), listOf(MdSpan.Bold("c\nd"))), table.header)
        assertEquals(listOf(listOf(MdSpan.Italic("e\nf")),
            listOf(MdSpan.Code("g<br>h"), MdSpan.Plain(" "), MdSpan.Link("i<br>j", "url"))), table.rows.single())
    }

    @Test
    fun proseRulesAndInvalidDelimitersStayParagraphs()
    {
        for (text in listOf("a - b | c", "A|B\nx|y", "A|B\n---", "|A|\n---", "A|B\n-|-|-",
            "A|B\n|-|\n", "A|B\n|--|:\n", "A|B\n|--|x", "A|B\n|--|-|-", "A|B\n|--|-|:",
            "    A|B\n-|-", "A|B\n    -|-", "\tA|B\n-|-", "A|B\n \t-|-")) {
            assertEquals(text, listOf(MdBlock.Paragraph(parseInline(text.trimEnd()))), parseMarkdown(text))
        }
        assertTrue(parseMarkdown("   A|B\n   -|-").single() is MdBlock.Table)
    }

    @Test
    fun blockOpenersAndFencedPipesCannotStartTables()
    {
        for (line in listOf("- A|B", "1. A|B", "> A|B", "# A|B", "~~~A|B")) {
            assertTrue(parseMarkdown("$line\n-|-").none { it is MdBlock.Table })
        }
        val code = "| A | B |\n| - | - |\n| x | y |"
        assertEquals(MdBlock.Code("md", code), parseMarkdown("```md\n$code\n```").single())
    }

    @Test
    fun tablesKeepOnlyLessIndentedListParentsAndLeaveTaskLabelsAlone()
    {
        val blocks = parseMarkdown("- Pick?\n  - [ ] Ship\n    A|B\n    -|-\n    a|b\n  - [ ] Wait")
        assertEquals(MdBlock.Task(1, parseInline("Ship"), false, "Pick? Ship"), blocks[1])
        assertTrue(blocks[2] is MdBlock.Table)
        assertEquals("Pick? Wait", (blocks.last() as MdBlock.Task).pick)
        val after = parseMarkdown("- [ ] Old\nA|B\n-|-\n  - [ ] New")
        assertEquals(listOf("Old", "New"), after.filterIsInstance<MdBlock.Task>().map { it.pick })
        assertTrue(after[1] is MdBlock.Table)
        assertTrue(parseMarkdown("- Old\nA|B\n    -|-\n").none { it is MdBlock.Table })
    }

    @Test
    fun streamingTableKeepsPipesOutOfParagraphsFromTheFirstDelimiterCharacter()
    {
        val text = "| A | B | C |\n| :-: | --: | - |\n| x | y | z |\n| `a\\|b` |"
        for (end in 0..text.length) {
            val blocks = parseMarkdown(text.take(end))
            if (end > text.indexOf('\n') + 1) {
                assertTrue("prefix $end", blocks.single() is MdBlock.Table)
            }
        }
        val partial = parseMarkdown("A|B|C\n|:-:|-:").single() as MdBlock.Table
        assertEquals(listOf(MdAlign.Center, MdAlign.End, MdAlign.Start), partial.aligns)
        assertTrue(partial.rows.isEmpty())
        val empty = parseMarkdown("A|B\n| |").single() as MdBlock.Table
        assertEquals(listOf(MdAlign.Start, MdAlign.Start), empty.aligns)
        val second = parseMarkdown("A|B\n| |-:").single() as MdBlock.Table
        assertEquals(listOf(MdAlign.Start, MdAlign.End), second.aligns)
        assertTrue(parseMarkdown("A|B\n| |-:\n").single() is MdBlock.Paragraph)
    }

    @Test
    fun longTablesAndPipeParagraphsStayLinear()
    {
        val rows = "| a | b |\n".repeat(2_000)
        val pipes = "|||||\n".repeat(2_000)
        val start = System.nanoTime()
        assertEquals(900, (parseMarkdown("A|B\n-|-\n${rows.take(900 * 10)}").single() as MdBlock.Table).rows.size)
        // Too many cells to draw at once: every line stays, as text.
        assertEquals("A|B\n-|-\n${rows.trimEnd()}", (parseMarkdown("A|B\n-|-\n$rows").single() as MdBlock.Code).text)
        val wide = "|a".repeat(1_000)
        assertTrue(parseMarkdown("$wide\n${"|-".repeat(1_000)}\n${"x\n".repeat(1_000)}").single() is MdBlock.Code)
        assertTrue(parseMarkdown(pipes).single() is MdBlock.Paragraph)
        assertTrue(System.nanoTime() - start < 500_000_000L)
    }

    @Test
    fun tableColumnsCapThenShrinkOnlyWideColumnsUnlessScrolling()
    {
        val widths = listOf(20.0, 90.0, 50.0)
        assertEquals(widths, tableColumns(widths, 160.0, 30.0, 100.0))
        assertEquals(listOf(20.0, 60.0, 50.0), tableColumns(widths, 130.0, 30.0, 100.0))
        assertEquals(listOf(20.0, 40.0, 40.0), tableColumns(widths, 100.0, 30.0, 100.0))
        assertEquals(listOf(20.0, 30.0, 30.0), tableColumns(widths, 60.0, 30.0, 100.0))
        assertEquals(listOf(20.0, 45.0, 45.0), tableColumns(widths, 120.0, 30.0, 45.0))
        assertEquals(listOf(0.0), tableColumns(listOf(-1.0), 10.0, 0.0, 100.0))
        assertTrue(tableColumns(emptyList(), 0.0, 30.0, 100.0).isEmpty())
    }

    @Test
    fun tableStartsOnTheHeaderLineAndStopsAtTheNextBlock()
    {
        val intro = MdBlock.Paragraph(listOf(MdSpan.Plain("First\nSecond")))
        for (end in listOf("# Next", "- Next", "\nNext", "> Next", "~~~\nNext\n~~~")) {
            val blocks = parseMarkdown("First\nSecond\nA | B\n---|---\nx | y\n$end")
            assertEquals(intro, blocks.first())
            assertEquals(3, blocks.size)
            assertEquals(parseMarkdown(end).single(), blocks.last())
        }
    }

    @Test
    fun picturesAndAngleDestinationsAreLinks()
    {
        assertEquals(listOf(
            MdSpan.Plain("See "), MdSpan.Link("chart", "docs/chart(1).png"),
            MdSpan.Plain(" "), MdSpan.Link("a b.png", "docs/a%20b.png#heading"),
            MdSpan.Plain(" "), MdSpan.Link("x", "/tmp/a b.png"),
        ), parseInline("See ![chart](docs/chart(1).png) ![](docs/a%20b.png#heading) [x](</tmp/a b.png>)"))
        assertEquals(listOf(MdSpan.Plain("![incomplete]( [](/x)")), parseInline("![incomplete]( [](/x)"))
        assertEquals(listOf(MdSpan.Link("chart", "chart.png")), parseInline("""![chart](chart.png "Revenue")"""))
        assertEquals(listOf(MdSpan.Link("chart", "chart.png")), parseInline("""![chart](chart.png "Smile :)")"""))
        assertEquals(listOf(MdSpan.Link("chart", "chart.png")), parseInline("""![chart](chart.png "Smile :)" )"""))
        assertEquals(listOf(MdSpan.Link("chart", "chart.png")), parseInline("""![chart](chart.png "Say \"hi\" :)" )"""))
        assertEquals(listOf(MdSpan.Link("x", "/tmp/a b.png")), parseInline("""[x](</tmp/a b.png> "Photo")"""))
        assertEquals(listOf(MdSpan.Link("x", "/tmp/a)b.pdf")), parseInline("[x](</tmp/a)b.pdf>)"))
        assertEquals(listOf(MdSpan.Link("x", "/tmp/a)b.pdf")), parseInline("[x]( </tmp/a)b.pdf> )"))
        assertEquals(listOf(MdSpan.Plain("[x](<   >)")), parseInline("[x](<   >)"))
        assertEquals(listOf(MdSpan.Link("example.com", "https://example.com/")), parseInline("![](https://example.com/)"))
    }

    @Test
    fun linkMatchesAgreeWithOriginalAtEveryOpener()
    {
        val random = Random(34567)
        val alphabet = "[]()*\n abc"
        repeat(5_000) {
            val text = buildString {
                repeat(random.nextInt(100)) { append(alphabet.random(random)) }
            }
            val links = LinkMatcher(text)
            for (start in text.indices) {
                if (text[start] == '[') {
                    assertEquals("index $start in $text", originalLink(text, start), links.matchLink(start))
                }
            }
        }
    }

    // Reference implementation from before parenthesis matching was shared across the paragraph.
    private fun originalLink(text: String, start: Int): LinkMatch?
    {
        var closeBracket = -1
        for (idx in (start + 1) until text.length) {
            val ch = text[idx]
            if (ch == '\n' || ch == '[') {
                return null
            }
            if (ch == ']') {
                closeBracket = idx
                break
            }
        }
        if (closeBracket <= start + 1) {
            return null
        }
        if (closeBracket + 1 >= text.length || text[closeBracket + 1] != '(') {
            return null
        }
        var depth = 0
        var closeParen = -1
        for (idx in (closeBracket + 2) until text.length) {
            val ch = text[idx]
            if (ch == '\n') {
                return null
            }
            if (ch == '(') {
                depth++
            } else if (ch == ')') {
                if (depth == 0) {
                    closeParen = idx
                    break
                }
                depth--
            }
        }
        if (closeParen <= closeBracket + 2) {
            return null
        }
        val label = text.substring(start + 1, closeBracket)
        val url = text.substring(closeBracket + 2, closeParen).trim()
        if (url.isEmpty()) {
            return null
        }
        return LinkMatch(label = label, url = url, endIndex = closeParen + 1)
    }

    @Test
    fun malformedLinksStayLinearAndAllowLaterMatches()
    {
        for (prefix in listOf("[x](".repeat(20_000), "[".repeat(80_000), "[x]((".repeat(60_000))) {
            val start = System.nanoTime()
            assertEquals(listOf(MdSpan.Plain(prefix), MdSpan.Link("ok", "a(b)")), parseInline(prefix + "[ok](a(b))"))
            assertTrue(System.nanoTime() - start < 500_000_000L)
        }
    }

    @Test
    fun bigChatStreamsOneGrowingParagraphThenOneGrowingCodeBlock()
    {
        val demo = FakePhoneModel()
        val original = demo.session.value
        demo.advanceBigChat()
        assertEquals(original, demo.session.value)
        demo.enableBigChat()
        demo.openSession(demo.sessions.value!!.first())
        fun text() = demo.session.value!!.blocks.last().text
        val first = text()
        while (!text().contains("```")) {
            val previous = text()
            demo.advanceBigChat()
            assertTrue(text().startsWith(previous) && text().length in (previous.length + 1)..1_000)
        }
        assertTrue(text().substringBefore("```").trim().length in 300..650)
        for (count in 1..300) {
            val blocks = parseMarkdown(text())
            assertEquals(2, blocks.size)
            assertEquals(count, (blocks.last() as MdBlock.Code).text.lines().size)
            demo.advanceBigChat()
        }
        assertEquals(first, text())
    }

    @Test
    fun unmatchedGlobMarkersStayLinear()
    {
        val text = "*.kt ".repeat(20_000)
        val start = System.nanoTime()
        assertEquals(listOf(MdBlock.Paragraph(listOf(MdSpan.Plain(text)))), parseMarkdown(text))
        assertTrue(System.nanoTime() - start < 500_000_000L)
    }

    @Test
    fun invalidOpenersDoNotSuppressLaterEmphasis()
    {
        assertEquals(listOf(MdSpan.Plain("** "), MdSpan.Bold("b"), MdSpan.Plain(" _ "), MdSpan.Italic("i")),
            parseInline("** **b** _ _i_"))
    }

    @Test
    fun parsesHeadings()
    {
        val blocks = parseMarkdown("# Title\n## Sub **bold**\n### Three ###")
        assertEquals(
            listOf(
                MdBlock.Heading(1, listOf(MdSpan.Plain("Title"))),
                MdBlock.Heading(2, listOf(MdSpan.Plain("Sub "), MdSpan.Bold("bold"))),
                MdBlock.Heading(3, listOf(MdSpan.Plain("Three"))),
            ),
            blocks,
        )
    }

    @Test
    fun parsesBulletsWithDepth()
    {
        val blocks = parseMarkdown("- first\n  - nested\n    * deep\n+ sibling")
        assertEquals(
            listOf(
                MdBlock.Bullet(0, listOf(MdSpan.Plain("first"))),
                MdBlock.Bullet(1, listOf(MdSpan.Plain("nested"))),
                MdBlock.Bullet(2, listOf(MdSpan.Plain("deep"))),
                MdBlock.Bullet(0, listOf(MdSpan.Plain("sibling"))),
            ),
            blocks,
        )
    }

    @Test
    fun parsesNumberedList()
    {
        val blocks = parseMarkdown("1. one\n2. two\n10. ten")
        assertEquals(
            listOf(
                MdBlock.Numbered(1, listOf(MdSpan.Plain("one"))),
                MdBlock.Numbered(2, listOf(MdSpan.Plain("two"))),
                MdBlock.Numbered(10, listOf(MdSpan.Plain("ten"))),
            ),
            blocks,
        )
    }

    @Test
    fun taskMarkersNeedAListItemAndAChoice()
    {
        val tasks = parseMarkdown("- [ ] One\n  * [x]\tTwo\n3. [X] Three")
        assertEquals(listOf(
            MdBlock.Task(0, listOf(MdSpan.Plain("One")), false, "One"),
            MdBlock.Task(1, listOf(MdSpan.Plain("Two")), true, "One: Two"),
            MdBlock.Task(0, listOf(MdSpan.Plain("Three")), true, "Three"),
        ), tasks)
        assertEquals(MdBlock.Bullet(0, listOf(MdSpan.Link("x", "url"))), parseMarkdown("- [x](url)").single())
        for (line in listOf("[ ] One", "- [ ]", "- [x]  ", "- [X]no", "- [o] What", "~~~\n- [x] code\n~~~")) {
            assertTrue(parseMarkdown(line).none { it is MdBlock.Task })
        }
        val stream = "- **Decision for you** (Mac):\n  1. [ ] [Read](docs) (recommended)"
        for (end in stream.indices) {
            parseMarkdown(stream.take(end))
        }
    }

    @Test
    fun choicesCarryOnlyTheirOwnQuestion()
    {
        val blocks = parseMarkdown("""
            - **Decisions for you:**
              - **First screen?**
                - [ ] Cards (recommended): answer right there
                - [ ] Leave it
              - Dot bug on Android:.
                - [ ] Leave it
            - **Decision for you** (Mac):
              - [ ] Run `install(recommended)`
            - Decisions for you:
              - [ ] [Read](docs)   the *report* (RECOMMENDED) (recommended)
            - Decisions for you (Mac): First screen?
              - [ ] (recommended)
        """.trimIndent())
        assertEquals(listOf(
            "First screen? Cards: answer right there", "First screen? Leave it", "Dot bug on Android: Leave it",
            "Mac: Run install(recommended)", "Read the report (recommended)", "Mac: First screen? (recommended)",
        ), blocks.filterIsInstance<MdBlock.Task>().map { it.pick })
    }

    @Test
    fun continuationsBelongToTheNearestItemEvenWithOddIndentation()
    {
        val blocks = parseMarkdown("1. Which\n[view](url)?\n\n 1. [ ] Use\n   **cards**\n\n   - [x] Yes\n - [ ] No")
        assertEquals(listOf(
            MdBlock.Numbered(1, listOf(MdSpan.Plain("Which"))),
            MdBlock.Paragraph(listOf(MdSpan.Link("view", "url"), MdSpan.Plain("?"))),
            MdBlock.Task(0, listOf(MdSpan.Plain("Use "), MdSpan.Bold("cards")), false, "Which view? Use cards"),
            MdBlock.Task(1, listOf(MdSpan.Plain("Yes")), true, "Use cards: Yes"),
            MdBlock.Task(0, listOf(MdSpan.Plain("No")), false, "Which view? No"),
        ), blocks)
        val wrapped = parseMarkdown("- Pick\n\n  a   colour.\n  - [ ] Dark\nblue\n\n    today")
        assertEquals(MdBlock.Task(1, listOf(MdSpan.Plain("Dark blue today")), false, "Pick a colour: Dark blue today"),
            wrapped.last())
    }

    @Test
    fun textAfterCodeInAChoiceIsNotPartOfIt()
    {
        val blocks = parseMarkdown("- [ ] Ship\n  ~~~\n  cmd\n  ~~~\nDo not ship yet.\n- [ ] Wait")
        assertEquals(listOf("Ship", "Wait"), blocks.filterIsInstance<MdBlock.Task>().map { it.pick })
        assertEquals(MdBlock.Paragraph(listOf(MdSpan.Plain("Do not ship yet."))), blocks[2])
        val inside = parseMarkdown("- [ ] Ship\n  ~~~\n  cmd\n  ~~~\n  after that")
        assertEquals("Ship", (inside.first() as MdBlock.Task).pick)
        assertEquals(MdBlock.Paragraph(listOf(MdSpan.Plain("  after that"))), inside.last())
    }

    @Test
    fun codeDeepInAListKeepsItsBoxesAsCode()
    {
        val blocks = parseMarkdown("1. Write it like\n   - this\n     ```md\n     - [ ] Box\n       deeper\n     ```\n- [ ] Real")
        assertEquals(MdBlock.Code("md", "- [ ] Box\n  deeper"), blocks[2])
        assertEquals(listOf("Real"), blocks.filterIsInstance<MdBlock.Task>().map { it.pick })
        assertEquals(listOf(MdBlock.Paragraph(listOf(MdSpan.Plain("    ```")))), parseMarkdown("    ```"))
    }

    @Test
    fun numberedQuestionsKeepTheirIndentationAcrossSiblings()
    {
        val blocks = parseMarkdown("- Outer?\n  1. Inner?\n    - [ ] Yes\n  2. [ ] No")
        assertEquals(listOf("Inner? Yes", "Outer? No"), blocks.filterIsInstance<MdBlock.Task>().map { it.pick })
    }

    @Test
    fun aNewBlockAfterABlankLineEndsTheList()
    {
        for (separate in listOf("# Title", "> Reply", "~~~\n- [ ] code\n~~~", "New paragraph")) {
            val blocks = parseMarkdown("- Old question?\n\n$separate\n  - [ ] New")
            assertEquals("New", blocks.filterIsInstance<MdBlock.Task>().single().pick)
        }
    }

    @Test
    fun parsesQuotes()
    {
        val blocks = parseMarkdown("> first line\n> second *line*")
        assertEquals(
            listOf(
                MdBlock.Quote(
                    listOf(
                        MdSpan.Plain("first line\nsecond "),
                        MdSpan.Italic("line"),
                    ),
                ),
            ),
            blocks,
        )
    }

    @Test
    fun parsesFencedCodeWithLanguage()
    {
        val input = "```kotlin\nval x = 1 * 2\nprintln(x)\n```"
        val blocks = parseMarkdown(input)
        assertEquals(
            listOf(MdBlock.Code(lang = "kotlin", text = "val x = 1 * 2\nprintln(x)")),
            blocks,
        )
    }

    @Test
    fun parsesUnclosedFenceWhileStreaming()
    {
        val input = "Here is code:\n```sh\necho hello\n"
        val blocks = parseMarkdown(input)
        assertEquals(
            listOf(
                MdBlock.Paragraph(listOf(MdSpan.Plain("Here is code:"))),
                MdBlock.Code(lang = "sh", text = "echo hello\n"),
            ),
            blocks,
        )
    }

    @Test
    fun parsesInlineBoldItalicCodeAndLink()
    {
        val input = "Use **bold**, *star*, _under_, `raw *code*`, and [Mono](https://example.com/a(b))."
        val blocks = parseMarkdown(input)
        assertEquals(
            listOf(
                MdBlock.Paragraph(
                    listOf(
                        MdSpan.Plain("Use "),
                        MdSpan.Bold("bold"),
                        MdSpan.Plain(", "),
                        MdSpan.Italic("star"),
                        MdSpan.Plain(", "),
                        MdSpan.Italic("under"),
                        MdSpan.Plain(", "),
                        MdSpan.Code("raw *code*"),
                        MdSpan.Plain(", and "),
                        MdSpan.Link(label = "Mono", url = "https://example.com/a(b)"),
                        MdSpan.Plain("."),
                    ),
                ),
            ),
            blocks,
        )
    }

    @Test
    fun leavesNonEmphasisStarsAndUnderscoresPlain()
    {
        val input = "Compute 2 * 3 * 4 and keep foo_bar_baz intact."
        val blocks = parseMarkdown(input)
        assertEquals(
            listOf(
                MdBlock.Paragraph(
                    listOf(MdSpan.Plain("Compute 2 * 3 * 4 and keep foo_bar_baz intact.")),
                ),
            ),
            blocks,
        )
    }

    @Test
    fun aRuleOrTheEndOfTheListItemEndsATable()
    {
        for (rule in listOf("---", "***", " _ _ _ ")) {
            val blocks = parseMarkdown("A|B\n-|-\nx|y\n$rule\nKeep | all | this")
            assertEquals(1, (blocks.first() as MdBlock.Table).rows.size)
            assertEquals(listOf(MdSpan.Plain("$rule\nKeep | all | this")), (blocks.last() as MdBlock.Paragraph).spans)
        }
        for (outside in listOf("Outside | text | retained", " Outside | text | retained")) {
            val list = parseMarkdown("- Item\n  A|B\n  -|-\n  1|2\n$outside")
            assertEquals(1, (list[1] as MdBlock.Table).rows.size)
            assertEquals(MdBlock.Paragraph(parseInline(outside)), list.last())
        }
        val nested = parseMarkdown("- Item\n    A|B\n    -|-\n    x|y\n    ---\n    keep|all|three")
        assertEquals(1, (nested[1] as MdBlock.Table).rows.size)
        assertTrue((nested.last() as MdBlock.Paragraph).spans.toString().contains("three"))
        assertTrue(parseMarkdown("---\n|---|\nkeep|this").none { it is MdBlock.Table })
    }

    @Test
    fun aTableOfOneColumnNeedsNoPipeInItsHeader()
    {
        for (text in listOf("Name\n|---|\nAlice", "| Name |\n---:\n| Alice |", "Name\n:--\nAlice")) {
            val table = parseMarkdown(text).single() as MdBlock.Table
            assertEquals(listOf(listOf(MdSpan.Plain("Name"))), table.header)
            assertEquals(listOf(listOf(listOf(MdSpan.Plain("Alice")))), table.rows)
        }
        for (text in listOf("Name\n---\nAlice", "Name\n|", "Name\n:", "Two words\n|---|---|\nx")) {
            assertTrue(text, parseMarkdown(text).none { it is MdBlock.Table })
        }
    }

    @Test
    fun aWrittenOutAddressIsALinkWithoutTheSentenceAroundIt()
    {
        fun link(url: String) = MdSpan.Link(url, url)
        for ((text, url) in listOf(
            "Open http://localhost:5173." to "http://localhost:5173",
            "See (https://b.org/a_(b)), then stop" to "https://b.org/a_(b)",
            "HTTPS://A.org/_draft_/*x*/page?" to "HTTPS://A.org/_draft_/*x*/page",
            "\"https://a.org/x\" works" to "https://a.org/x",
        )) {
            val at = text.indexOf(url)
            val rest = listOf(text.take(at), text.drop(at + url.length)).map(MdSpan::Plain)
            assertEquals(listOf(rest[0], link(url), rest[1]).filterNot { it == MdSpan.Plain("") }, parseInline(text))
        }
        for (text in listOf("xhttps://a.org", "https://", "https://...", "http is a protocol", "ftp://a.org")) {
            assertEquals(listOf(MdSpan.Plain(text)), parseInline(text))
        }
        assertEquals(listOf(link("https://a.org")), parseInline("**https://a.org**"))
        assertEquals(listOf(link("https://a.org")), parseInline("_https://a.org_"))
        assertEquals(listOf(MdSpan.Bold("Open https://a.org")), parseInline("**Open https://a.org**"))
        assertEquals(listOf(MdSpan.Link("https://a.org", "https://b.org")), parseInline("[https://a.org](https://b.org)"))
        assertEquals(listOf(MdSpan.Code("https://a.org")), parseInline("`https://a.org`"))
    }

    @Test fun aPromptKeepsItsMarksAndStillHasLinks()
    {
        val text = "Calculate a*b*c and __init__ using https://example.org and [this](https://b.org)"
        val spans = promptSpans(text)
        assertEquals("Calculate a*b*c and __init__ using https://example.org and this",
            spans.joinToString("") { if (it is MdSpan.Link) it.label else (it as MdSpan.Plain).text })
        assertEquals(listOf("https://example.org", "https://b.org"), spans.filterIsInstance<MdSpan.Link>().map { it.url })
    }
}
