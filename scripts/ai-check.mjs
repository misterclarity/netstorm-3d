/**
 * The computer opponent with and without the worker's cache (scripts/ai-memo.mjs): a skirmish of
 * some minutes at each level, and one at Hard on tiered islands (src/heights.js), where it reckons
 * fire across levels (sim/heights-ai.ts), the computer's moves worked out as the worker does (on a
 * copy of the world made for the move). Fails unless both play exactly the same moves, and unless
 * the cache is really in the one bundle and not in the other; prints the time a move takes each way.
 *
 *   node scripts/ai-check.mjs [minutes]     (8 by default)
 */
import * as esbuild from 'esbuild';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdirSync } from 'node:fs';
import { houseRules } from './house-rules.mjs';

const VENDOR = resolve('vendor/netstorm-web');
const minutes = Number(process.argv[2] ?? 8);
const entry = `
import * as NS from './src/engine.js';
import DATA from './build/game-data.json';
export async function play(difficulty, ticks, tiered = false) {
  const defs = NS.loadDefs(DATA.units);
  // tiered, a map whose homes stand two levels apart at Hard
  const options = { ...NS.DEFAULT_OPTIONS, lang: 'en', mode: 'skirmish', opponent: 'ai', theme: 'wind', enemyTheme: 'rain', islands: 4, difficulty, storm: 2000, seed: tiered ? 5 : 42 };
  const known = [...NS.AI_ALIGNMENTS.find((a) => a.name === 'Wind').tech];
  const world = NS.createMatchWorld(defs, DATA.maps, DATA.missions, options, { known, altarLevel: 1 });
  // islands on three levels as the skirmish menu sets them (at Hard the homes too, by the seed)
  if (tiered) {
    globalThis.AFRAME ??= { THREE: {} };
    const { G } = await import('./src/state.js');
    const { resetHeights } = await import('./src/heights.js');
    G.world = world;
    resetHeights(true, options.seed, difficulty);
  }
  const homes = [1, 2].map((p) => { const t = world.templeOf(p); return world.level[t.y * NS.W + t.x]; });
  // tiered, the computer plays both sides, so that each has the other's guns to reckon with
  const sides = tiered ? [1, 2] : [2];
  const memory = { 1: NS.createAiMemory(options.seed + 1), 2: NS.createAiMemory(options.seed + 2) }, every = Math.round(NS.DIFFICULTY[difficulty].moveSeconds * NS.TPS);
  let digest = 0, ms = 0, worst = 0, moves = 0;
  for (let i = 0; i < ticks; i++) {
    const commands = [];
    for (const p of sides) {
      if ((world.tick - p) % every !== 0) continue;
      const raw = structuredClone(world.handoff());
      for (const g of ['terrain', 'owner', 'links', 'wear', 'occupant']) raw[g] = Array.from(raw[g]);
      const copy = NS.World.fromSnapshot(raw);
      const start = performance.now();
      globalThis.__nsAiMove = true;
      const got = NS.aiMove(copy.view(), { player: p, difficulty }, memory[p], () => {});
      globalThis.__nsAiMove = false;
      const took = performance.now() - start;
      ms += took; worst = Math.max(worst, took); moves++;
      for (const c of JSON.stringify(got)) digest = (Math.imul(digest, 31) + c.charCodeAt(0)) | 0;
      commands.push(...got);
    }
    world.step(commands);
    world.drainEvents();
  }
  return { digest, average: ms / moves, worst, moves, entities: world.view().entities.size, homes, levels: new Set(world.level).size };
}
export function keeps() {
  const defs = NS.loadDefs(DATA.units);
  const options = { ...NS.DEFAULT_OPTIONS, lang: 'en', mode: 'skirmish', opponent: 'ai', theme: 'wind', enemyTheme: 'rain', islands: 4, difficulty: 'normal', storm: 2000, seed: 42 };
  const world = NS.createMatchWorld(defs, DATA.maps, DATA.missions, options, { known: [], altarLevel: 1 });
  globalThis.__nsAiMove = true;
  const same = NS.connectedToTemple(world.view(), 2) === NS.connectedToTemple(world.view(), 2);
  globalThis.__nsAiMove = false;
  return same && NS.connectedToTemple(world.view(), 2) !== NS.connectedToTemple(world.view(), 2);
}`;

const common = {
  stdin: { contents: entry, resolveDir: resolve('.'), loader: 'js' },
  bundle: true, platform: 'node', format: 'esm', logLevel: 'warning',
  alias: {
    '@netstorm/sim': `${VENDOR}/packages/sim/src/index.ts`,
    'ns-client': `${VENDOR}/packages/client/src`,
    'ns-messages': `${VENDOR}/packages/client/messages`,
  },
};
const messages = { name: 'messages', setup(b) { b.onResolve({ filter: /paraglide\/messages\.js$/ }, () => ({ path: resolve('src/messages.js') })); } };

mkdirSync('build', { recursive: true });
const load = async (name, memo) => {
  const out = resolve(`build/ai-check-${name}.mjs`);
  await esbuild.build({ ...common, outfile: out, plugins: [messages, houseRules({ memo })] });
  return import(`${pathToFileURL(out).href}?${Date.now()}`);
};
const plain = await load('plain', null);
const kept = await load('kept', 'gated');

let failed = false;
// the cache is really there: asked twice during a move, the kept bundle gives the same answer
// back, the plain one works it out again (a cache that is quietly left out compares as equal)
for (const [name, bundle, want] of [['plain', plain, false], ['kept', kept, true]]) {
  const got = bundle.keeps();
  if (got !== want) failed = true;
  console.log(`${got === want ? '✓' : '✗'} the ${name} bundle ${got ? 'keeps' : 'does not keep'} connectedToTemple's answer for a move`);
}
for (const [level, tiered] of [['normal', false], ['hard', false], ['hard', true]]) {
  const ticks = Math.round(minutes * 60 * 10);
  const a = await plain.play(level, ticks, tiered), b = await kept.play(level, ticks, tiered);
  // on tiered islands the homes stand on two levels of the three, so fire crosses levels from the start
  const same = a.digest === b.digest && a.entities === b.entities && (!tiered || (a.levels === 3 && a.homes[0] !== a.homes[1]));
  if (!same) failed = true;
  console.log(`${same ? '✓' : '✗'} ${level}${tiered ? `, tiered (homes on levels ${a.homes.join(' and ')})` : ''}, ${minutes} min, ${a.moves} moves: ${same ? 'the same moves' : 'DIFFERENT moves'}; `
    + `a move ${a.average.toFixed(0)} ms (worst ${a.worst.toFixed(0)}) → ${b.average.toFixed(0)} ms (worst ${b.worst.toFixed(0)}) with the cache`);
}
process.exit(failed ? 1 : 0);
