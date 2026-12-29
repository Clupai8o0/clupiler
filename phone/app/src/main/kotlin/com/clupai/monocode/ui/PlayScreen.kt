package com.clupai.monocode.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.clupai.monocode.model.GAMES
import com.clupai.monocode.model.Game

@Composable
internal fun CardPair(
    modifier: Modifier = Modifier,
    first: @Composable (Modifier) -> Unit,
    second: @Composable (Modifier) -> Unit,
)
{
    if (largeText) {
        Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            first(Modifier.fillMaxWidth())
            second(Modifier.fillMaxWidth())
        }
    } else {
        Row(modifier.fillMaxWidth().height(IntrinsicSize.Min), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            val cell = Modifier.weight(1f).fillMaxHeight()
            first(cell)
            second(cell)
        }
    }
}

@Composable
internal fun MoreCard(name: String, line: String, open: () -> Unit, modifier: Modifier, picture: @Composable () -> Unit)
{
    val counts = LocalBackCounts.current
    Box(
        modifier.tap { if (counts()) { open() } }.panel(Mono.CardShape)
            .semantics { contentDescription = "$name, $line" },
    ) {
        Column(Modifier.clearAndSetSemantics {}.padding(16.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            picture()
            Text(name, Modifier.padding(top = 14.dp), style = Type.Headline)
            Hint(line)
        }
    }
}

@Composable
internal fun PlayScreen(ui: PhoneUi)
{
    Column(Modifier.fillMaxSize().background(Mono.Background)) {
        PageBar("Play", ui::back)
        LazyColumn(
            Modifier.fillMaxSize().navigationBarsPadding().testTag("play-list"),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            items(GAMES.chunked(2), key = { it.first().id }) { pair ->
                CardPair(first = { GameCard(ui, pair[0], it) }, second = {
                    if (pair.size == 2) {
                        GameCard(ui, pair[1], it)
                    } else if (!largeText) {
                        Spacer(it)
                    }
                })
            }
        }
    }
}

@Composable
private fun GameCard(ui: PhoneUi, game: Game, modifier: Modifier)
{
    MoreCard(game.name, game.line, { ui.openGame(game) }, modifier.testTag("game-${game.id}")) {
        Canvas(Modifier.size(48.dp)) {
            val tint = Color(game.color or 0xFF000000.toInt())
            val step = (size.width / game.picture.size).toInt().toFloat()
            for ((y, row) in game.picture.withIndex()) {
                for ((x, pixel) in row.withIndex()) {
                    val color = when (pixel) {
                        '#' -> tint
                        '+' -> Mono.Text
                        '-' -> tint.copy(alpha = 0.55f)
                        else -> continue
                    }
                    drawRect(color, Offset(x * step, y * step), Size(step, step))
                }
            }
        }
    }
}
