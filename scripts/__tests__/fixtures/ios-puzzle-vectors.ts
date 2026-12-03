// Run with pnpm exec tsx scripts/__tests__/fixtures/ios-puzzle-vectors.ts [--check].
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  PuzzleBoard,
  seededRandom,
} from "../../../apps/desktop/src/renderer/shared/ui/loading/puzzle-motion";

const vectors = [
  "studio/feat/command-menu",
  "zeros/main",
  "/fix",
  "réseau/🌱",
  "workspace-runtime-observability/fix/checkpoint-restoration-on-background-resume",
].map((seed) => {
  const handSeed = "hands:" + seed;
  const board = new PuzzleBoard(seededRandom(seed), seededRandom(handSeed));
  const initial = [...board.cellOf];
  const beats = [];
  board.start(0);
  for (let ms = 0; ms <= 6000; ms += 20) {
    const moves = board.step(ms);
    if (moves.length) beats.push({ ms, moves });
  }
  return { seed, handSeed, initial, beats, final: board.cellOf };
});
const path = resolve("apps/ios/AppTests/PuzzleVectors.json");
const json = JSON.stringify(vectors) + "\n";
if (process.argv.includes("--check")) {
  if (readFileSync(path, "utf8") !== json)
    throw new Error("Regenerate iOS puzzle vectors");
} else {
  writeFileSync(path, json);
}
