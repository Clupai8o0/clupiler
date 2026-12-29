import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { createPacmanArcade } from "../../terminal/arcade/pacmanArcade";

it("ships the current games.html (refresh with npm run games:phone)", () => {
  execFileSync(process.execPath, ["phone/games/build.mjs", "--check"], { stdio: "pipe" });
}, 30_000);

it.each([[48, 38], [53, 56], [58, 74]])("shows all four power pellets at %i × %i cells", (cols, rows) => {
  const game = createPacmanArcade({ fitBoard: true });
  game.resize(cols, rows);
  game.takeControl();
  game.step(1125); // The peak of the pulse after the board fades in.
  const cells = new Float32Array(cols * rows);
  game.stamp(cells, cols, rows);
  expect(cells.filter(value => value === 1)).toHaveLength(4 * 3 * 3);
  // The last row and column can be only partially visible on the canvas.
  expect(cells.some((value, i) => value > 0 && (i % cols === cols - 1 || i >= cols * (rows - 1)))).toBe(false);
});
