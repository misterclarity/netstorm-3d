/**
 * Fire across the levels of tiered islands (netstorm-3d): laid into netstorm-web's simulation as
 * rules/heights-fire.ts by scripts/house-rules.mjs, which hooks it into the guns (rules/combat.ts)
 * and the Spells (rules/spells.ts). What is here reads only the cells of a world, so the client and
 * the computer opponent can ask the same of a world or a view of one, and of a gun not yet laid.
 *
 * A gun fires down a level farther (HIGH_REACH, in rules/combat.ts) but less true: each shell fired
 * at a ground target below adds MISS_POINTS to the gun's aim, and the shell that brings it to
 * MISS_AT strays, MISS_AT taken off again: one level down every 5th shell strays, two levels down
 * every 3rd. A stray shell falls STRAY_CELLS a level to the side of the line of fire and harms
 * whatever stands there, friend or foe. A shell fired up lands CLIMB_HIT as hard for each level it
 * climbs. Level, and at air units, everything is as on a level map.
 *
 * And no gun fires straight down: a cliff casts a shadow SHADOW cells a level deep, 45 degrees, on
 * the ground below it, and nothing fires between the shadow and the higher ground across it, either
 * way. The test walks from the lower of the two toward the higher in quarter cells: land of a higher
 * level than the lower one's stops the shot while the walk is shorter than SHADOW cells for each
 * level the land rises above the lower one (up to the higher one's level), so a middle ledge shadows
 * a shot across two levels as well. Firing down, the gun's own ground is land: an islet a gun was
 * laid on off a bridge too. Firing up, the islet of a unit laid off a bridge is never land: the unit
 * is one body with it, and a shell from below that strikes the islet strikes the unit. A walker on a
 * bridge has nothing under it, and a lift is in no shadow: the guns of the cliff a lift climbs hit
 * the lift as its riders go up (the lift takes the hits, rules/combat.ts).
 */
import { H, Terrain, W } from '../state.js';
import { flies, type UnitDef } from '../defs.js';

/* oxlint-disable no-magic-numbers -- netstorm-3d's house rules */
/** How far a cliff's shadow reaches out from it, in cells for each level it rises: a level is 8
 * cells high (LEVEL_CELLS), so this is 45 degrees. */
export const SHADOW = 8;
/** What the shadow of an islet laid off a bridge may be instead, cells a level: a playtest setting
 * (the world's `isletShadow`), SHADOW by default. */
export const ISLET_SHADOWS: readonly number[] = [8, 6, 5];
/** How hard a shell fired up lands for each level it climbs: two levels up CLIMB_HIT of that. */
export const CLIMB_HIT = 0.85;
/** What a shell fired at a ground target adds to its gun's aim, by the levels the target stands
 * below the gun: nothing on its level or above. */
export const MISS_POINTS: readonly number[] = [0, 24, 40];
/** The aim at which a shell strays; it is taken off again. */
export const MISS_AT = 120;
/** How far to the side of the line of fire a stray shell falls, in cells for each level down. */
export const STRAY_CELLS = 2;
/* oxlint-enable no-magic-numbers */

/** The walk's step, a quarter of a cell. */
const STEP = 0.25;

/** What these rules read of a world: the world, or a view of it. */
export interface Ground {
  readonly tiered: boolean;
  readonly isletShadow: number;
  readonly level: ArrayLike<number>;
  readonly terrain: ArrayLike<number>;
  readonly occupant: ArrayLike<number>;
  readonly entities: ReadonlyMap<number, { readonly kind: string; readonly islet?: boolean; }>;
  readonly def: (type: string) => Readonly<UnitDef>;
}

/** A gun or what it fires at: an entity, or a gun about to be laid (a building with no islet yet). */
export type Party = {
  readonly kind: string;
  readonly type?: string;
  readonly x: number;
  readonly y: number;
  readonly fx?: number;
  readonly fy?: number;
  readonly islet?: boolean;
  readonly path?: readonly (readonly number[])[];
  /** The level it stands on, where the cells cannot tell it yet: a place in the sky the computer
   * opponent weighs, at the level its bridge would be laid on (ai/heights.ts). */
  readonly level?: number;
};

/** What a hit is multiplied by for climbing `levels` levels: CLIMB_HIT for each, the share of one
 * for part of one (a walker riding a lift); 1 for none, or for going down. */
export function climbHit(levels: number): number {
  let hit = 1;

  for (let n = levels; n > 0; n--) {
    hit *= n >= 1 ? CLIMB_HIT : 1 - (1 - CLIMB_HIT) * n;
  }

  return hit;
}

/** What a shell adds to its gun's aim (MISS_POINTS) at a ground target `levels` levels below it, a
 * walker riding a lift by the nearest whole level. */
export function pointsDown(levels: number): number {
  const n = Math.round(levels);
  return n <= 0 ? 0 : MISS_POINTS[Math.min(n, MISS_POINTS.length - 1)]!;
}

/** Whether a party flies: what only archers and anti-air guns hit, and what no shadow hides. */
function aloft(ground: Ground, e: Party): boolean {
  return e.kind === 'flyer' || (e.kind === 'transport' && e.type !== undefined && flies(ground.def(e.type)));
}

/** Whether a walker is riding a lift between levels (World.liftLevels). */
function riding(ground: Ground, e: Party): boolean {
  const next = e.path?.[0];

  if ((e.kind !== 'transport' && e.kind !== 'priest') || !next || aloft(ground, e)) {
    return false;
  }

  return ground.level[next[1]! * W + next[0]!] !== ground.level[e.y * W + e.x];
}

/** The level a party stands on: that of its cell (a building's top-left, as World.heightOf has
 * it), or the one it names. A gun about to be laid in the sky stands on the level of the bridge it
 * is laid off, as its islet will (rules/building.ts). */
export function levelOf(ground: Ground, e: Party): number {
  if (e.level !== undefined) {
    return e.level;
  }

  if (e.kind === 'building' && !e.islet && ground.terrain[e.y * W + e.x] === Terrain.Sky) {
    return bridgeLevel(ground, e.x, e.y, e.fx ?? 1, e.fy ?? 1) ?? 0;
  }

  return ground.level[e.y * W + e.x] ?? 0;
}

/** The level of the first bridge about a footprint in the sky, row by row: the level an islet laid
 * there takes (rules/building.ts); null with no bridge beside it. */
export function bridgeLevel(ground: Ground, x0: number, y0: number, fx: number, fy: number): number | null {
  for (let y = y0 - 1; y <= y0 + fy; y++) {
    for (let x = x0 - 1; x <= x0 + fx; x++) {
      const t = x >= 0 && y >= 0 && x < W && y < H ? ground.terrain[y * W + x] : Terrain.Sky;

      if (t === Terrain.Bridge || t === Terrain.CrackedBridge || t === Terrain.HardBridge) {
        return ground.level[y * W + x] ?? 0;
      }
    }
  }

  return null;
}

/** The middle of a party: of a building's footprint, of a walker's cell. */
function middle(e: Party): [number, number] {
  return e.kind === 'building' ? [e.x + (e.fx ?? 1) / 2, e.y + (e.fy ?? 1) / 2] : [e.x + 0.5, e.y + 0.5];
}

/** Whether a land cell is the islet of a unit laid off a bridge. */
function isletAt(ground: Ground, i: number): boolean {
  return ground.entities.get(ground.occupant[i] ?? 0)?.islet === true;
}

/** Whether land stands between `low` (on level `lo`) and `high` (on level `hi`) within its shadow,
 * as the walk from `low` finds it. `own` is the gun firing down, whose own ground is land. */
function walk(ground: Ground, low: Party, high: Party, lo: number, hi: number, own: Party | null): boolean {
  const [ax, ay] = middle(low), [bx, by] = middle(high);
  const dx = bx - ax, dy = by - ay, far = Math.sqrt(dx * dx + dy * dy);
  const most = Math.max(SHADOW, ground.isletShadow) * (hi - lo);
  // a gun about to be laid in the sky stands on its islet as one laid
  const ownIslet = own !== null && (own.islet === true || ground.terrain[own.y * W + own.x] === Terrain.Sky);

  if (far === 0) {
    return false;
  }

  for (let d = 0; d < most && d <= far; d += STEP) {
    const x = Math.floor(ax + (dx * d) / far), y = Math.floor(ay + (dy * d) / far);
    let rise: number, per: number;

    if (own && x >= own.x && x < own.x + (own.fx ?? 1) && y >= own.y && y < own.y + (own.fy ?? 1)) {
      rise = hi;
      per = ownIslet ? ground.isletShadow : SHADOW;
    } else {
      const i = y * W + x, t = x >= 0 && y >= 0 && x < W && y < H ? ground.terrain[i] : Terrain.Sky;

      if (t !== Terrain.Island && t !== Terrain.EdgeFarm) {
        continue;
      }

      const islet = isletAt(ground, i);

      // fired up, a unit's islet is its own body, not rock under it
      if (islet && !own) {
        continue;
      }

      rise = ground.level[i] ?? 0;
      per = islet ? ground.isletShadow : SHADOW;
    }

    if (rise > lo && d < per * (Math.min(rise, hi) - lo)) {
      return true;
    }
  }

  return false;
}

/** Whether a gun and a ground target on different levels are hidden from each other by a cliff's
 * shadow, whichever of them stands higher; never on a level map, at an air unit, or at a walker
 * riding a lift. */
export function shadowed(ground: Ground, gun: Party, target: Party): boolean {
  if (!ground.tiered || aloft(ground, target) || riding(ground, target) || riding(ground, gun)) {
    return false;
  }

  const g = levelOf(ground, gun), t = levelOf(ground, target);

  if (g > t) {
    return walk(ground, target, gun, t, g, gun);
  }

  return g < t && walk(ground, gun, target, g, t, null);
}

/** Whether `high` stands on a higher level than `low` in the shadow of land between them, as fire
 * from `low` finds it (for Spells cast from below: the playtest setting `spellShadow`). A lift is no
 * way round it for a caster who halts in its car: the cliff's guns hit the lift, which reaches up to
 * the rim, he is below it until the car is up. An air ship casts only once it has landed, and is in
 * the shadow then as a walker is (rules/spells.ts castSpell). */
export function shadowedAbove(ground: Ground, low: Party, high: Party): boolean {
  if (!ground.tiered || aloft(ground, high) || riding(ground, high)) {
    return false;
  }

  const lo = levelOf(ground, low), hi = levelOf(ground, high);
  return hi > lo && walk(ground, low, high, lo, hi, null);
}

/** Whether nothing under a ground party shields it from fire from below: a walker on a bridge or
 * riding a lift, a unit laid off a bridge (one body with its islet); not what stands on land. */
export function openBelow(ground: Ground, e: Party): boolean {
  if (riding(ground, e)) {
    return true;
  }

  const [fx, fy] = e.kind === 'building' ? [e.fx ?? 1, e.fy ?? 1] : [1, 1];

  for (let y = e.y; y < e.y + fy; y++) {
    for (let x = e.x; x < e.x + fx; x++) {
      const t = ground.terrain[y * W + x];

      if ((t === Terrain.Island || t === Terrain.EdgeFarm) && !isletAt(ground, y * W + x)) {
        return false;
      }
    }
  }

  return true;
}

/** Where a stray shell falls: to the side of the line of fire (the side `side`, 1 or -1),
 * STRAY_CELLS for each of the `levels` it was fired down past the target's edge, on the map. */
export function strayCell(gun: Party, target: Party, levels: number, side: number): [number, number] {
  const [gx, gy] = middle(gun), [tx, ty] = middle(target);
  // the line of fire turned a quarter, in steps of its longer part
  let sx = (gy - ty) * side, sy = (tx - gx) * side;
  const most = Math.max(Math.abs(sx), Math.abs(sy));
  [sx, sy] = most === 0 ? [side, 0] : [sx / most, sy / most];
  const [w, h] = target.kind === 'building' ? [target.fx ?? 1, target.fy ?? 1] : [1, 1];
  const x = Math.round(target.x + (w - 1) / 2 + sx * ((w - 1) / 2 + STRAY_CELLS * levels));
  const y = Math.round(target.y + (h - 1) / 2 + sy * ((h - 1) / 2 + STRAY_CELLS * levels));
  return [Math.min(W - 1, Math.max(0, x)), Math.min(H - 1, Math.max(0, y))];
}
