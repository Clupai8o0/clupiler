import { useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import Chess from "../../src/features/games/chess/ChessGame";
import Poker from "../../src/features/games/poker/PokerGame";
import Solitaire from "../../src/features/games/solitaire/SolitaireGame";
import Sort from "../../src/features/games/sort/SortGame";
import { GRID_GAMES } from "../../src/features/terminal/arcade/gridGames";
import { createPacmanArcade } from "../../src/features/terminal/arcade/pacmanArcade";
import { Arcade } from "./Arcade";
import "./phone.css";

const arcades = GRID_GAMES.map(game => game.id === "pacman"
  ? { ...game, load: async () => () => createPacmanArcade({ fitBoard: true }) }
  : game);

function watchVisibility(update: () => void)
{
  document.addEventListener("visibilitychange", update);
  return () => document.removeEventListener("visibilitychange", update);
}

function Game({ id }: { id: string })
{
  const active = useSyncExternalStore(watchVisibility, () => !document.hidden);
  switch (id) {
    case "chess":
      return <Chess active={active} />;
    case "poker":
      return <Poker active={active} />;
    case "solitaire":
      return <Solitaire active={active} />;
    case "sort":
      return <Sort active={active} />;
    default: {
      const game = arcades.find(game => game.id === id) ?? arcades.find(game => game.id === "blocks")!;
      return <Arcade key={game.id} game={game} />;
    }
  }
}

const main = document.querySelector("main")!;
const root = createRoot(main);
function render()
{
  const [id, ...params] = location.hash.slice(1).split("&");
  const bottom = Number(new URLSearchParams(params.join("&")).get("bottom"));
  main.style.paddingBottom = Number.isSafeInteger(bottom) && bottom > 0 ? `${bottom}px` : "0";
  root.render(<Game id={id} />);
}

document.addEventListener("contextmenu", event => event.preventDefault());
window.addEventListener("hashchange", render);
render();
