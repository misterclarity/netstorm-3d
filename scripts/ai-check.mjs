/**
 * The computer opponent with and without the worker's cache (scripts/ai-memo.mjs): a skirmish of
 * some minutes at Normal and one at Hard, and two at Hard on tiered islands (src/heights.js), where
 * it reckons fire across levels (sim/heights-ai.ts): one it plays from both sides, and a siege of an
 * idle player whose home stands two levels above its own. The computer's moves are worked out as the
 * worker does (on a copy of the world made for the move). Fails unless both play exactly the same
 * moves, unless the cache is really in the one bundle and not in the other, unless the siege lays
 * its bridge on the higher level and fires at the Temple, and if on a level map a piece asks for a
 * level; prints the time a move takes each way. The games are played side by side, as many at a time
 * as the machine has processors, each in a thread of its own.
 *
 *   node scripts/ai-check.mjs [minutes]     (8 by default)
 */
import * as esbuild from 'esbuild';
import { availableParallelism } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { mkdirSync } from 'node:fs';
import { houseRules } from './house-rules.mjs';

const VENDOR = resolve('vendor/netstorm-web');
const minutes = Number(process.argv[2] ?? 8);
const entry = `
import * as NS from './src/engine.js';
import DATA from './build/game-data.json';
export async function play(difficulty, ticks, { tiered = false, seed = 42, sides = [2] } = {}) {
  const defs = NS.loadDefs(DATA.units);
  const options = { ...NS.DEFAULT_OPTIONS, lang: 'en', mode: 'skirmish', opponent: 'ai', theme: 'wind', enemyTheme: 'rain', islands: 4, difficulty, storm: 2000, seed };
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
  // the pieces that asked for a level, and the minute the first shell flew at side 1's Temple
  const temple = world.templeOf(1).id;
  let raised = 0, struck = null;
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
      raised += got.filter((c) => c.t === 'dropPiece' && c.level !== undefined).length;
      commands.push(...got);
    }
    world.step(commands);
    world.drainEvents();
    if (struck === null && world.shots.some((s) => s.target === temple)) struck = world.tick / NS.TPS / 60;
  }
  return { digest, average: ms / moves, worst, moves, entities: world.view().entities.size, homes, levels: new Set(world.level).size, raised, struck };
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
const file = (name) => resolve(`build/ai-check-${name}.mjs`);
for (const [name, memo] of [['plain', null], ['kept', 'gated']]) await esbuild.build({ ...common, outfile: file(name), plugins: [messages, houseRules({ memo })] });

/** What a function of a bundle gives, called in a thread of its own once a processor is free. A thread
 * has an engine of its own, as the page's worker has for its one match: the opponent keeps some of
 * what it works out of a map (the open sky) from one world to the next, and two games in one engine
 * would share it. */
const waiting = [];
let free = availableParallelism();
const next = () => {
  if (!free || !waiting.length) return;
  free--;
  const { name, call, args, done, broken } = waiting.shift();
  const thread = new Worker(`
    const { parentPort, workerData: { url, call, args } } = require('node:worker_threads');
    import(url).then((bundle) => bundle[call](...args)).then((got) => parentPort.postMessage(got));`,
  { eval: true, workerData: { url: pathToFileURL(file(name)).href, call, args } });
  thread.once('message', done);
  thread.once('error', broken);
  thread.once('exit', () => { free++; next(); });
};
const ask = (name, call, ...args) => new Promise((done, broken) => { waiting.push({ name, call, args, done, broken }); next(); });

let failed = false;
// the cache is really there: asked twice during a move, the kept bundle gives the same answer
// back, the plain one works it out again (a cache that is quietly left out compares as equal)
for (const [name, want] of [['plain', false], ['kept', true]]) {
  const got = await ask(name, 'keeps');
  if (got !== want) failed = true;
  console.log(`${got === want ? '✓' : '✗'} the ${name} bundle ${got ? 'keeps' : 'does not keep'} connectedToTemple's answer for a move`);
}
const games = [
  // the computer plays both sides, so that each has the other's guns to reckon with
  ['hard', { tiered: true, seed: 5, sides: [1, 2] }],
  // a siege: from the level of its own home no gun fired at this Temple in the first minutes
  ['hard', { tiered: true, seed: 30, siege: 6 }],
  ['hard', {}],
  ['normal', {}],
].map(([level, setup]) => ({ level, setup, played: ['plain', 'kept'].map((name) => ask(name, 'play', level, Math.round(minutes * 60 * 10), setup)) }));
for (const { level, setup: { tiered = false, siege = Infinity }, played } of games) {
  const [a, b] = await Promise.all(played);
  // on tiered islands the homes stand on two levels of the three, so fire crosses levels from the start
  const same = a.digest === b.digest && a.entities === b.entities && (!tiered || (a.levels === 3 && a.homes[0] !== a.homes[1]));
  // a siege of a Temple above: its bridge asks for a level, and a gun fires at the Temple by the minute `siege`
  const above = minutes < siege || (a.raised > 0 && a.struck !== null && a.struck <= siege && a.homes[0] > a.homes[1]);
  const ok = same && above && (tiered || a.raised === 0);
  if (!ok) failed = true;
  console.log(`${ok ? '✓' : '✗'} ${level}${tiered ? `, tiered (homes on levels ${a.homes.join(' and ')})` : ''}, ${minutes} min, ${a.moves} moves: ${same ? 'the same moves' : 'DIFFERENT moves'}; `
    + `a move ${a.average.toFixed(0)} ms (worst ${a.worst.toFixed(0)}) → ${b.average.toFixed(0)} ms (worst ${b.worst.toFixed(0)}) with the cache; `
    + `${a.raised} pieces asked for a level${siege < Infinity ? `, the first shell at the Temple ${a.struck === null ? 'never' : `at ${a.struck.toFixed(1)} min`}` : ''}`);
}
process.exit(failed ? 1 : 0);
