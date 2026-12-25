/**
 * Fire across the levels of tiered islands for the computer opponent (netstorm-3d): laid into
 * netstorm-web's simulation as ai/heights.ts by scripts/house-rules.mjs. The rules are those of
 * rules/heights-fire.ts and rules/combat.ts (levelPair): a gun reaches HIGH_REACH farther for each
 * level its ground target stands below it, but every so many of its shells stray, so that only the
 * share MISS_AT less its points lands; a shell fired up lands CLIMB_HIT as hard for each level; no
 * gun fires into a cliff's shadow, nor out of one at the cliff; and the Disc Thrower never throws
 * down, and up only at what has nothing under it. Here the opponent reads them cell by cell: where
 * the enemy's guns reach and how much of their fire tells there (its threat map, ai/threat.ts, and
 * the house rules' shotMap in ai.ts), how far a gun of its own would reach a mark from a site (its
 * placing, `reaches` in ai.ts), and how much of the fire of a side's guns tells across the levels
 * between them and the other side's Temple (its push and its siege).
 *
 * A cell in the sky is reckoned at the level a piece of the side's bridge laid there would take: a
 * piece is laid on the level of what it joins (rules/bridges.ts), so the level of the side's own
 * ground or bridge nearest it through the sky, on a side that joins, is carried out to it as its
 * bridges would carry it (but for one toward an enemy above, which climbs, below: till a piece of it
 * hangs there, only `rangeAt` reckons with that). A gun laid there on an islet stands on the level of
 * the bridge beside it (rules/building.ts). A walker at either end of a lift is reckoned as riding it,
 * as those that cross there do: in no shadow, and open below.
 *
 * Its bridge toward an enemy who stands higher climbs to his Temple's level where it leaves the lower
 * ground, by a lift there (`rise`): from below, a gun fires at the Temple only from beyond the shadow
 * of its cliff, 8 cells a level, which leaves most guns nowhere to stand.
 *
 * What is worked out here is kept for one move only: a move reads a copy of the world made for it
 * in the worker, but on the main thread it reads the live world, which goes on. On a level map
 * nothing here changes what netstorm-web's opponent reckons.
 */
import { DIRS, FACINGS, H, Terrain, W, type Building, type Entity, type Facing } from '../state.js';
import { flies, type UnitDef } from '../defs.js';
import type { DeepReadonly, WorldView } from '../view.js';
import { levelPair } from '../rules/combat.js';
import { joins, pieceLevel, pieceSite } from '../rules/bridges.js';
import { bridgeLevel, levelOf, MISS_AT, openBelow, shadowed, type Party } from '../rules/heights-fire.js';

const DISC_THROWER = 'sunarcher';
const CROSSBOW = 'windarcher';
const SUN_CANNON = 'suncannon';
// tan²(30°) is a third: a cell is within the Crossbow's arc when 3·across² <= along² (ai/threat.ts).
const ARC_RATIO = 3;
/** The most levels a shot crosses: the islands stand on three. */
const MOST_LEVELS = 2;
/** A cell of the sky the side's bridges do not reach. */
const UNKNOWN = 127;
/** More than any footprint is wide: a site's footprint is kept in its key. */
const FOOT = 16;

type Gun = DeepReadonly<Building>;

/** What a gun of the opponent is aimed at (ai.ts Mark): a cell, or a building by its top-left cell
 * and footprint. */
type Mark = { readonly x: number; readonly y: number; readonly fx?: number; readonly fy?: number; };

/** A piece of the hand laid somewhere, as the order to lay it has it. */
type Piece = Parameters<typeof pieceSite>[1];

/** What the side's bridge goes for (ai.ts Target): a cell, with the level of the Temple it is about
 * where it is not the cell's own. */
type Aim = { readonly x: number; readonly y: number; readonly level?: number; };

/** The cells a hostile gun fires on, and how much of its fire tells on each, 0 to 1. */
export type Cover = { readonly cells: readonly number[]; readonly shares: readonly number[]; };

/** Fire across levels as one move of the opponent reckons it. */
export interface Heights {
  /** Whether the islands stand on levels; if not, nothing here changes anything. */
  readonly on: boolean;
  /** The level a cell is reckoned at. */
  levelAt(x: number, y: number): number;
  /** Where a hostile gun fires on the ground, and how much of its fire tells there: the cells of
   * its line (a cannon's; the Sun Cannon's four) or of the square of its reach (the Crossbow's arc
   * in it), out as far as it reaches two levels down. A gun's are worked out once a move. */
  cover(gun: Gun): Cover;
  /** How far off a mark a place for guns of a reach is looked for: as far as they reach it from two
   * levels above, each place to be weighed by `rangeAt`. */
  farthest(range: number): number;
  /** The level to ask for a piece of the side's bridge toward an enemy: that of his Temple, or once
   * it has fallen of the ground his Priest stands on, where it is higher than what the piece joins;
   * else none, and the piece goes on the level of what it joins. */
  rise(piece: Piece, toward: Aim): number | undefined;
  /** How far a gun of a kind laid at (x, y), or standing there, reaches a mark across the levels
   * between them: -1 if it cannot fire at it at all, the mark being in a cliff's shadow, or below a
   * Disc Thrower, or above one with ground under it. In the sky, with no bridge beside it yet, it is
   * reckoned at the level the side's bridge toward the mark would have there (`rise`). */
  rangeAt(def: Readonly<UnitDef>, x: number, y: number, mark: Mark): number;
  /** Whether a gun of the side could fire at an enemy where he stands, as far as the levels between
   * them go: not in a cliff's shadow, nor what a Disc Thrower cannot throw at. */
  sees(gun: Gun, e: DeepReadonly<Entity>): boolean;
  /** How much of a gun's fire tells on a mark across the levels between them, or, with none, on
   * the other side's Temple: the enemy's nearest for a gun of the side, the side's own for the
   * enemy's. */
  tells(gun: Gun, at?: Mark): number;
  /** Whether a unit of a kind laid at (x, y) in the sky would stand on an islet over enemy ground
   * a level or two below it, in the islet's own shadow: ground the enemy may fire up from at it,
   * one body with its islet, and not be answered. */
  exposed(def: Readonly<UnitDef>, x: number, y: number): boolean;
  /** The world with no bridge in it, nor a unit's islet: sky they hang in, and sky they have closed
   * off, reads as open sky (`openSky` in ai.ts). None on a level map. */
  readonly unbridged?: WorldView;
}

/** How much of a gun's fire tells on a ground target `down` levels below it (above it, negative):
 * the share of its shells that land, as hard as they land (rules/combat.ts levelPair). */
export function tellsDown(down: number): number {
  const pair = levelPair(down);
  return pair.hit * (1 - pair.points / MISS_AT);
}

/** How far a gun of reach `range` reaches a ground target `down` levels below it, by day, rounded
 * as rules/combat.ts gunReach rounds it. */
export function reachDown(range: number, down: number): number {
  const reach = range * levelPair(down).reach;
  return reach === range ? range : Math.max(1, Math.round(reach));
}

/** On a level map: as netstorm-web's opponent has always reckoned. */
const LEVEL: Heights = {
  on: false,
  levelAt: () => 0,
  cover: () => ({ cells: [], shares: [] }),
  farthest: (range) => range,
  rise: () => undefined,
  rangeAt: (def) => def.range,
  sees: () => true,
  tells: () => 1,
  exposed: () => false,
};

/** Fire across levels for a move of the opponent of side `me`. */
export function heightsOf(world: WorldView, me: number): Heights {
  if (!world.tiered) {
    return LEVEL;
  }

  const covers = new Map<number, Cover>();
  const temple = world.templeOf(me);
  const home = temple ? levelOf(world, temple) : 0;
  const foes = [...world.players.keys()].filter((id) => world.hostile(id, me))
    .map((id) => world.templeOf(id)).filter((t) => t !== undefined);

  // The level of each cell of the sky, as a piece of the side's bridge laid there that asks for none
  // would take it (that of what it joins, rules/bridges.ts): carried out from each cell of
  // the side's own ground and bridges into the sky beside it, on a side that joins, and on through
  // the sky, the nearest first. The sky its bridges cannot reach is on its Temple's level. Worked
  // out the first time a cell of the sky is asked for.
  let skyLevel: Int8Array | null = null;

  const skyLevels = (): Int8Array => {
    const levels = new Int8Array(W * H).fill(UNKNOWN);
    const queue = new Int32Array(W * H);
    let tail = 0;

    for (let i = 0; i < W * H; i++) {
      if (world.terrain[i] === Terrain.Sky || world.owner[i] !== me) {
        continue;
      }

      for (let d = 0; d < DIRS.length; d++) {
        const x = (i % W) + DIRS[d]![0]!, y = ((i / W) | 0) + DIRS[d]![1]!, j = y * W + x;

        if (x >= 0 && y >= 0 && x < W && y < H && world.terrain[j] === Terrain.Sky && levels[j] === UNKNOWN && joins(world, i, d)) {
          levels[j] = world.level[i] ?? 0;
          queue[tail++] = j;
        }
      }
    }

    for (let head = 0; head < tail; head++) {
      const i = queue[head]!;

      for (let d = 0; d < DIRS.length; d++) {
        const x = (i % W) + DIRS[d]![0]!, y = ((i / W) | 0) + DIRS[d]![1]!, j = y * W + x;

        if (x >= 0 && y >= 0 && x < W && y < H && world.terrain[j] === Terrain.Sky && levels[j] === UNKNOWN) {
          levels[j] = levels[i]!;
          queue[tail++] = j;
        }
      }
    }

    return levels;
  };

  const levelAt = (x: number, y: number): number => {
    if (x < 0 || y < 0 || x >= W || y >= H) {
      return home;
    }

    const i = y * W + x;

    if (world.terrain[i] !== Terrain.Sky) {
      return world.level[i] ?? 0;
    }

    skyLevel ??= skyLevels();
    const level = skyLevel[i]!;
    return level === UNKNOWN ? home : level;
  };

  // Whether a cell is an end of a lift: ground joined to ground on another level beside it.
  const liftEnd = (x: number, y: number): boolean => {
    for (let d = 0; d < DIRS.length; d++) {
      const nx = x + DIRS[d]![0]!, ny = y + DIRS[d]![1]!;

      if (world.joined(x, y, d) && world.level[ny * W + nx] !== world.level[y * W + x]) {
        return true;
      }
    }

    return false;
  };

  // How much of a gun's fire tells on what stands on a cell `d` cells out (along a cannon's line,
  // or in the square of a radius gun's reach): none past its reach there, or where it cannot fire.
  const fireOn = (gun: Gun, range: number, high: number, x: number, y: number, d: number, line: boolean): number => {
    const level = levelAt(x, y);
    const down = high - level;
    const reach = reachDown(range, down);

    if (line ? d >= reach : d > reach) {
      return 0;
    }

    if (down === 0) {
      return 1;
    }

    // a walker at a lift's end rides it: in no shadow and open below, as rules/heights-fire.ts has
    // a walker riding a lift
    const riding = liftEnd(x, y);
    const at: Party = { kind: 'transport', x, y, level };

    if (gun.type === DISC_THROWER && (down > 0 || (!riding && !openBelow(world, at)))) {
      return 0;
    }

    return !riding && shadowed(world, gun, at) ? 0 : tellsDown(down);
  };

  const farthest = (range: number): number => reachDown(range, MOST_LEVELS);

  const cover = (gun: Gun): Cover => {
    const known = covers.get(gun.id);

    if (known) {
      return known;
    }

    const def = world.def(gun.type);
    const high = levelOf(world, gun);
    const far = farthest(def.range);
    const cells: number[] = [];
    const shares: number[] = [];
    const add = (x: number, y: number, d: number, line: boolean): void => {
      const share = fireOn(gun, def.range, high, x, y, d, line);

      if (share > 0) {
        cells.push(y * W + x);
        shares.push(share);
      }
    };

    if (def.group === 'cannon') {
      // the line from the muzzle, as ai/threat.ts and rules/combat.ts lineTarget walk it
      const facings: readonly Facing[] = gun.type === SUN_CANNON ? FACINGS : [gun.facing];

      for (const facing of facings) {
        const [dx, dy] = DIRS[facing]!;
        let x = facing === 1 ? gun.x + gun.fx : facing === 3 ? gun.x - 1 : gun.x + (gun.fx >> 1);
        let y = facing === 0 ? gun.y - 1 : facing === 2 ? gun.y + gun.fy : gun.y + (gun.fy >> 1);

        for (let r = 0; r < far && x >= 0 && y >= 0 && x < W && y < H; r++, x += dx, y += dy) {
          add(x, y, r, true);
        }
      }
    } else {
      // the square about its middle cell, and the Crossbow's arc in it, as ai/threat.ts has them
      const cx = gun.x + (gun.fx >> 1);
      const cy = gun.y + (gun.fy >> 1);
      const cx2 = gun.x + gun.x + gun.fx - 1;
      const cy2 = gun.y + gun.y + gun.fy - 1;
      const [ax, ay] = DIRS[gun.facing]!;

      for (let y = Math.max(0, cy - far); y <= Math.min(H - 1, cy + far); y++) {
        for (let x = Math.max(0, cx - far); x <= Math.min(W - 1, cx + far); x++) {
          if (gun.type === CROSSBOW) {
            const along = (x + x - cx2) * ax + (y + y - cy2) * ay;
            const across = (x + x - cx2) * ay - (y + y - cy2) * ax;

            if (along <= 0 || ARC_RATIO * across * across > along * along) {
              continue;
            }
          }

          add(x, y, Math.max(Math.abs(x - cx), Math.abs(y - cy)), false);
        }
      }
    }

    const got = { cells, shares };
    covers.set(gun.id, got);
    return got;
  };

  const rise = (piece: Piece, toward: Aim): number | undefined => {
    const site = pieceSite(world, piece);
    const high = toward.level ?? levelAt(toward.x, toward.y);
    return !('error' in site) && high > pieceLevel(world, {}, site.cells, site.links) ? high : undefined;
  };

  const rangeAt = (def: Readonly<UnitDef>, x: number, y: number, mark: Mark): number => {
    if (x < 0 || y < 0 || x >= W || y >= H) {
      return def.range;
    }

    // the gun standing there, or one to be laid: in the sky on the level of the bridge beside it, or
    // of the one that would come there toward the mark
    const level = levelAt(mark.x, mark.y);
    const there = world.entities.get(world.occupant[y * W + x] ?? 0);
    const sky = world.terrain[y * W + x] === Terrain.Sky;
    const gun: Party = there?.kind === 'building' && there.x === x && there.y === y && there.type === def.id
      ? there
      : {
        kind: 'building', type: def.id, x, y, fx: def.footX, fy: def.footY,
        ...(sky ? { level: bridgeLevel(world, x, y, def.footX, def.footY) ?? Math.max(level, levelAt(x, y)) } : {}),
      };
    const down = levelOf(world, gun) - level;

    if (down === 0) {
      return def.range;
    }

    const at: Party = mark.fx === undefined
      ? { kind: 'transport', x: mark.x, y: mark.y, level }
      : { kind: 'building', x: mark.x, y: mark.y, fx: mark.fx, fy: mark.fy ?? 1, level };

    if (def.id === DISC_THROWER && (down > 0 || !openBelow(world, at))) {
      return -1;
    }

    return shadowed(world, gun, at) ? -1 : reachDown(def.range, down);
  };

  const sees = (gun: Gun, e: DeepReadonly<Entity>): boolean => {
    if (e.kind === 'flyer' || (e.kind === 'transport' && flies(world.def(e.type)))) {
      return true;
    }

    const down = levelOf(world, gun) - levelOf(world, e);
    return gun.type === DISC_THROWER && (down > 0 || (down < 0 && !openBelow(world, e))) ? false : !shadowed(world, gun, e);
  };

  const tells = (gun: Gun, at?: Mark): number => {
    const cx = gun.x + gun.fx / 2;
    const cy = gun.y + gun.fy / 2;
    const near = (t: Mark): number => Math.hypot(t.x + (t.fx ?? 1) / 2 - cx, t.y + (t.fy ?? 1) / 2 - cy);
    const target = at ?? (gun.owner === me
      ? foes.reduce<Mark | undefined>((best, t) => (!best || near(t) < near(best) ? t : best), undefined)
      : temple);

    if (!target) {
      return 1;
    }

    const level = levelAt(target.x, target.y);
    const down = levelOf(world, gun) - level;
    // the Disc Thrower never throws down, and up only at what has nothing under it: never at a
    // Temple, which stands on its island
    const open = (): boolean => openBelow(world, { kind: 'building', x: target.x, y: target.y, fx: target.fx ?? 1, fy: target.fy ?? 1, level });
    return gun.type === DISC_THROWER && (down > 0 || (down < 0 && !open())) ? 0 : tellsDown(down);
  };

  const bare = new Map<number, boolean>();

  const exposed = (def: Readonly<UnitDef>, x: number, y: number): boolean => {
    if (x < 0 || y < 0 || x >= W || y >= H || world.terrain[y * W + x] !== Terrain.Sky) {
      return false;
    }

    // a site a move weighs over and over, for each kind it tries there
    const key = ((y * W + x) * FOOT + def.footX) * FOOT + def.footY;
    const known = bare.get(key);

    if (known !== undefined) {
      return known;
    }

    const level = bridgeLevel(world, x, y, def.footX, def.footY) ?? levelAt(x, y);
    const site: Party = { kind: 'building', type: def.id, x, y, fx: def.footX, fy: def.footY, level };
    const far = world.isletShadow * MOST_LEVELS;
    let open = false;

    for (let cy = Math.max(0, y - far); cy < Math.min(H, y + def.footY + far) && !open; cy++) {
      for (let cx = Math.max(0, x - far); cx < Math.min(W, x + def.footX + far) && !open; cx++) {
        const i = cy * W + cx;
        const low = world.level[i] ?? 0;

        if (world.terrain[i] === Terrain.Sky || low >= level || !world.hostile(world.owner[i] ?? 0, me)) {
          continue;
        }

        // the islet's own shadow: other land between hides the one from the other both ways
        const below: Party = { kind: 'transport', x: cx, y: cy, level: low };
        open = shadowed(world, site, below) && !shadowed(world, below, site);
      }
    }

    bare.set(key, open);
    return open;
  };

  let open: WorldView | null = null;

  const unbridged = (): WorldView => {
    const terrain = Uint8Array.from(world.terrain, (t, i) => {
      const islet = t === Terrain.Island && (world.entities.get(world.occupant[i] ?? 0) as Gun | undefined)?.islet;
      return islet || t === Terrain.Bridge || t === Terrain.CrackedBridge || t === Terrain.HardBridge ? Terrain.Sky : t;
    });
    return Object.create(world, { terrain: { value: terrain } }) as WorldView;
  };

  return {
    on: true, levelAt, cover, farthest, rise, rangeAt, sees, tells, exposed,
    get unbridged() {
      return open ??= unbridged();
    },
  };
}
