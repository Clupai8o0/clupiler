import { useCallback, useEffect, useRef, useState, type PointerEvent } from "react";
import { readSave, save } from "../../src/features/games/table/kit";
import type { GridArcade } from "../../src/features/terminal/arcade/gridArcade";
import type { GridGame } from "../../src/features/terminal/arcade/gridGames";
import { ArcadeCanvas, INITIAL_STATS } from "../../src/features/terminal/ui/ArcadeCanvas";

const headings = {
  Left: [-1, 0],
  Right: [1, 0],
  Turn: [0, -1],
  Up: [0, -1],
  Down: [0, 1],
} as const;
type Direction = keyof typeof headings;
const hints = {
  blocks: "Hold left, right or down to keep moving",
  stack: "Tap the board to drop the block",
  pacman: "Swipe to steer or tap the arrows",
};

function bestScore(key: string)
{
  const score = Number(readSave(key));
  return Number.isSafeInteger(score) && score > 0 ? score : 0;
}

function Arrow({ direction }: { direction: Direction })
{
  const [x, y] = headings[direction];
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      {direction === "Turn"
        ? <path d="M5 9V6h3V3h8v3h3V3h3v9h-9V9h4V8h-3V6h-4v2H8v2H6v5h2v2h2v1h5v-2h3v3h-2v2H8v-2H5v-3H3V9z" />
        : <path transform={`rotate(${Math.atan2(y, x) * 180 / Math.PI} 12 12)`}
            d="M3 10h12V8h-2V6h-2V3h4v2h2v2h2v2h2v6h-2v2h-2v2h-2v2h-4v-3h2v-2h2v-2H3z" />}
    </svg>
  );
}

export function Arcade({ game }: { game: GridGame })
{
  const board = useRef<GridArcade | null>(null);
  const held = useRef(new Map<number, () => void>());
  const swipe = useRef<{ id: number; x: number; y: number } | null>(null);
  const [round, setRound] = useState(0);
  const [{ score, lives, over }, setStats] = useState(INITIAL_STATS);
  const bestKey = `monocode.games.best.${game.id}`;
  const [best, setBest] = useState(() => bestScore(bestKey));

  useEffect(() => {
    if (score > best) {
      const stored = bestScore(bestKey);
      if (score > stored) {
        save(bestKey, score);
      }
      setBest(Math.max(score, stored));
    }
  }, [score, best, bestKey]);

  const releaseAll = useCallback(() => {
    for (const release of held.current.values()) {
      release();
    }
    swipe.current = null;
  }, []);

  const controls = useCallback(() => {
    window.addEventListener("blur", releaseAll);
    document.addEventListener("visibilitychange", releaseAll);
    return {
      connect(arcade: GridArcade)
      {
        board.current = arcade;
      },
      dispose()
      {
        releaseAll();
        board.current = null;
        window.removeEventListener("blur", releaseAll);
        document.removeEventListener("visibilitychange", releaseAll);
      },
    };
  }, [releaseAll]);

  useEffect(() => {
    if (over) {
      releaseAll();
    }
  }, [over, releaseAll]);

  function press(event: PointerEvent<HTMLButtonElement>, direction: Direction)
  {
    const arcade = board.current;
    if (!arcade || arcade.gameOver()) {
      return;
    }
    const { pointerId, currentTarget } = event;
    currentTarget.setPointerCapture(pointerId);
    currentTarget.dataset.held = "";
    const [x, y] = headings[direction];
    const key = String(pointerId);
    let timer: number;
    function repeat()
    {
      arcade?.steer(x, y, key);
      timer = window.setTimeout(repeat, 65);
    }
    arcade.steer(x, y, key);
    if (game.id === "blocks" && direction !== "Turn") {
      timer = window.setTimeout(repeat, 175);
    }
    held.current.set(pointerId, () => {
      clearTimeout(timer);
      arcade.steerEnd?.(x, y, key);
      delete currentTarget.dataset.held;
      held.current.delete(pointerId);
    });
  }

  function release(event: PointerEvent)
  {
    held.current.get(event.pointerId)?.();
    if (swipe.current?.id === event.pointerId) {
      swipe.current = null;
    }
  }

  function directionButton(direction: Direction)
  {
    return (
      <button type="button" aria-label={direction} data-direction={direction}
        onPointerDown={event => press(event, direction)}
        onLostPointerCapture={release} onPointerUp={release} onPointerCancel={release}
        onClick={event => {
          if (event.detail === 0) {
            const [x, y] = headings[direction];
            board.current?.steer(x, y);
            board.current?.steerEnd?.(x, y);
          }
        }}>
        <Arrow direction={direction} />
      </button>
    );
  }

  function drop()
  {
    // action also restarts a finished board, even before the next stats frame.
    if (!board.current?.gameOver()) {
      board.current?.action?.();
    }
  }

  function touchBoard(event: PointerEvent)
  {
    if (game.id === "stack") {
      drop();
    } else if (game.id === "pacman" && !swipe.current) {
      event.currentTarget.setPointerCapture(event.pointerId);
      swipe.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
    }
  }

  function steer(event: PointerEvent)
  {
    const start = swipe.current;
    if (!start || event.pointerId !== start.id) {
      return;
    }
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (Math.max(Math.abs(dx), Math.abs(dy)) >= 12) {
      start.x = event.clientX;
      start.y = event.clientY;
      if (Math.abs(dx) > Math.abs(dy)) {
        board.current?.steer(Math.sign(dx), 0);
      } else {
        board.current?.steer(0, Math.sign(dy));
      }
    }
  }

  return (
    <section data-arcade={game.id}>
      <header>
        <span>Score <strong>{score}</strong></span>
        <span>Best <strong>{best}</strong></span>
        {game.lives && <span>Lives <strong>{lives}</strong></span>}
      </header>
      {/* A fast flick can lift before any move is reported, so the lift steers too. */}
      <div className="arcade-board" onPointerDown={touchBoard} onPointerMove={steer}
        onPointerUp={event => {
          steer(event);
          release(event);
        }}
        onPointerCancel={release} onLostPointerCapture={release}>
        <ArcadeCanvas key={round} game={game} active playing controls={controls} onStats={setStats} />
      </div>
      <p>{over ? "Game over" : hints[game.id]}</p>
      <div className="arcade-buttons">
        {game.id === "pacman" ? (
          <>
            {directionButton("Up")}
            {directionButton("Left")}
            {directionButton("Right")}
            {directionButton("Down")}
          </>
        ) : over ? (
          <button type="button" onClick={() => setRound(round + 1)}>Play again</button>
        ) : (
          <>
            {game.id === "blocks" && (
              <>
                {directionButton("Left")}
                {directionButton("Right")}
                {directionButton("Turn")}
                {directionButton("Down")}
              </>
            )}
            <button type="button" aria-label="Drop" onPointerDown={drop} onClick={event => {
              if (event.detail === 0) {
                drop();
              }
            }}>Drop</button>
          </>
        )}
      </div>
    </section>
  );
}
