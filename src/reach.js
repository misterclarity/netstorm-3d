/**
 * Where a unit reaches, measured as the simulation measures it (after netstorm-web's
 * controls.ts drawReach): a Generator's or Temple's Energy and an air base's hunting ground as
 * circles round its middle; for a shooter a square of its range round its centre cell, the
 * Crossbow's 30° arc, or a cannon's straight line from the muzzle: shorter at night, by the moon
 * and the gun's Fury, unless an Energy ring lights it (the house rules' nightCut). All in world
 * cells.
 *
 * On tiered islands a shooter's reach is drawn on every level it fires at (the house rules' fire
 * across levels, sim/heights-fire.ts): farther on the levels below it, as far on those above, each
 * sheet over its own level's ground and bridges and the open sky, and filled only where the gun can
 * fire at what stands there (a sheet's `mask`, a byte a cell: 1 where it fires, 2 where a cliff's
 * shadow hides the cell from it, or fired up the island ground under it shields it; 0 off the
 * sheet). So a ring below begins at the shadow's edge, and a ring above leaves out the island
 * ground that shields what stands on it, but not the islets of units laid off bridges, which are one
 * body with them. The cells are asked of the rules themselves (`shadowed`, `openBelow`).
 */
import { NS, G, WORLD, ME } from './state.js';
import { HEIGHTS, TIER } from './heights.js';

const ARC_TAN = Math.tan(Math.PI / 6);
/** tan²(30°) is a third: a cell is in the Crossbow's arc when 3·across² <= along² (rules/combat.ts inArc). */
const ARC_RATIO = 3;
/** The masks worked out, by gun and level, kept while the world, its terrain and the islet's shadow
 * stay as they were: each cell is walked once. */
const MASKS = { world: null, rev: -1, islet: 0, kept: new Map() };
const MOST_KEPT = 400;
/** A number for each world masks are worked out in, for their keys: a new battle's are its own. */
const WORLDS = new WeakMap();
let worlds = 0;

/** Where a cannon's line starts along one axis (controls.ts lineStart). */
function lineStart(d, origin, foot, centre, range) {
  if (d > 0) return origin + foot;
  return d < 0 ? origin - range : centre;
}

/**
 * The shapes a unit of type `def` reaches if laid at (x, y) (its top-left cell) facing `facing`:
 * { circle: [cx, cy, r], kind } or { poly: [[x, y], …], kind }, kind 'energy', 'hunt' or 'fire';
 * on tiered islands a 'fire' sheet for each level it fires at, with its `level`, its height `h` and
 * its `mask`. `built`, the building itself when it stands (whether it stands on an islet).
 */
export function reachOf(def, x, y, facing = 0, owner = ME, built = null) {
  const shapes = [];
  const mx = x + def.footX / 2, my = y + def.footY / 2, at = [x + 0.5, y + 0.5];
  const t = G.view.terrain[y * WORLD + x], own = t >= 1 && t <= 5 ? G.world.level[y * WORLD + x] : HEIGHTS.active;
  if (def.cls === 'Energy' || def.group === 'battery') shapes.push({ circle: [mx, my, G.view.energyRange], kind: 'energy' });
  const hunt = NS.huntRadius(def.id, (type) => G.world.def(type));
  if (hunt !== null) {
    shapes.push({ circle: [mx, my, hunt], kind: 'hunt' });
    // on tiered islands flyers hunt in a sphere: on the levels above and below, the circle where it
    // cuts them (house rules)
    if (HEIGHTS.on) {
      for (const level of [-1, 0, 1]) {
        const up = Math.abs(level - own) * TIER;
        if (level !== own && hunt > up) shapes.push({ circle: [mx, my, Math.sqrt(hunt * hunt - up * up)], kind: 'hunt', h: level * TIER });
      }
    }
  }
  if (!def.dps || !def.range) return shapes;
  // how far it reaches now, as the rules measure it (gunReach): at night less by the moon and its
  // Fury, unless it stands in a lit Energy ring; at a level below HIGH_REACH farther for each level
  // down (reachDown, rounded as gunReach rounds it)
  const gun = built ?? { kind: 'building', type: def.id, owner, x, y, fx: def.footX, fy: def.footY, facing };
  const cut = G.world?.isNight?.() ? NS.nightCut(G.world, gun) : 0;
  const reach = (down) => (down > 0 ? NS.reachDown(def.range * (1 - cut), down) : NS.gunReach(G.world, gun, def.range));
  const cx = x + (def.footX >> 1), cy = y + (def.footY >> 1);
  const fire = (r, h) => {
    if (def.id === 'windarcher') {
      const [ax, ay] = NS.DIRS[facing], spread = r * ARC_TAN;
      const corner = (side) => [cx + 0.5 + ax * r - ay * spread * side, cy + 0.5 + ay * r + ax * spread * side];
      return { poly: [[cx + 0.5, cy + 0.5], corner(-1), corner(1)], kind: 'fire', h };
    }
    if (def.group !== 'cannon') return { poly: rect(cx - r, cy - r, r * 2 + 1, r * 2 + 1), kind: 'fire', h };
    const [dx, dy] = NS.DIRS[facing];
    const sx = lineStart(dx, x, def.footX, cx, r), sy = lineStart(dy, y, def.footY, cy, r);
    return { poly: rect(sx, sy, dx ? r : 1, dy ? r : 1), kind: 'fire', h };
  };
  if (!HEIGHTS.on || !firesShells(def)) {
    // (the Vander Tower shoots at flyers only, which no level or shadow keeps from it, and an Arc
    // Spire's pulse runs to the post it pairs with on any level)
    shapes.push(fire(reach(0)));
  } else {
    // its own level first, then those below (not for the Disc Thrower, which throws level or up),
    // then those above, where it reaches as on its own; not a sheet where no cell of that level lies
    // in reach
    const level = NS.levelOf(G.world, gun);
    const levels = [level, ...[-1, 0, 1].filter((l) => l !== level && (l > level || def.id !== 'sunarcher'))];
    for (const l of levels) {
      const r = reach(level - l), s = fire(r, l * TIER);
      s.level = l;
      s.mask = maskOf(def, gun, facing, level, l, r);
      if (l === level || s.mask.cells.some((c) => c !== 0)) shapes.push(s);
    }
  }
  // each from the ground it is laid on (with tiered islands, the shapes are drawn at its height)
  for (const s of shapes) s.at = at;
  return shapes;
}

/**
 * A sheet's mask (above): over the cells of the shape a gun of kind `def` (the party `gun`, on level
 * `level`, facing `facing`) fires at on level `l`, out to `r`, as the rules aim (radiusTarget's
 * rings, the Crossbow's arc, a cannon's line): { x0, y0, w, h, cells, level, key }. Its key names
 * the world, its terrain and the islet's shadow as well: a ring or dead ground drawn from it
 * (ns-placement, ns-shadow) is drawn again when any of them changes.
 */
function maskOf(def, gun, facing, level, l, r) {
  const v = G.view, w = G.world;
  if (MASKS.world !== w || MASKS.rev !== v.terrainRevision || MASKS.islet !== w.isletShadow || MASKS.kept.size > MOST_KEPT) {
    MASKS.kept.clear();
    MASKS.world = w;
    MASKS.rev = v.terrainRevision;
    MASKS.islet = w.isletShadow;
  }
  if (!WORLDS.has(w)) WORLDS.set(w, ++worlds);
  const key = `${WORLDS.get(w)}:${v.terrainRevision}:${w.isletShadow}:${def.id}:${gun.x}:${gun.y}:${facing}:${gun.islet ? 1 : 0}:${l}:${r}`;
  const kept = MASKS.kept.get(key);
  if (kept) return kept;
  const cx = gun.x + (def.footX >> 1), cy = gun.y + (def.footY >> 1);
  const [dx, dy] = NS.DIRS[facing];
  let x0 = cx - r, y0 = cy - r, mw = r * 2 + 1, mh = r * 2 + 1;
  if (def.group === 'cannon') {
    x0 = lineStart(dx, gun.x, def.footX, cx, r);
    y0 = lineStart(dy, gun.y, def.footY, cy, r);
    mw = dx ? r : 1;
    mh = dy ? r : 1;
  }
  // the Crossbow's middle, in half cells (rules/combat.ts centre2)
  const gx = 2 * gun.x + def.footX - 1, gy = 2 * gun.y + def.footY - 1;
  const up = l > level, disc = def.id === 'sunarcher', cells = new Uint8Array(mw * mh);
  for (let j = 0; j < mh; j++) {
    for (let i = 0; i < mw; i++) {
      const x = x0 + i, y = y0 + j, c = y * WORLD + x;
      // off the map, or another level's ground or bridge (on that level's sheet)
      if (x < 0 || y < 0 || x >= WORLD || y >= WORLD || (v.terrain[c] !== 0 && w.level[c] !== l)) continue;
      if (def.id === 'windarcher') {
        const along = (2 * x - gx) * dx + (2 * y - gy) * dy, across = (2 * x - gx) * dy - (2 * y - gy) * dx;
        if (along <= 0 || ARC_RATIO * across * across > along * along) continue;
      }
      // what would stand there on that level: in a cliff's shadow, or fired up at by a Disc Thrower
      // with ground under it
      const mark = { kind: 'transport', x, y, level: l };
      const hidden = l !== level && (NS.shadowed(w, gun, mark) || (disc && up && !NS.openBelow(w, mark)));
      cells[j * mw + i] = hidden ? 2 : 1;
    }
  }
  const mask = { x0, y0, w: mw, h: mh, cells, level: l, key };
  MASKS.kept.set(key, mask);
  return mask;
}

/** The reach of a building in the world. */
export function reachOfBuilding(b) {
  return reachOf(G.world.def(b.type), b.x, b.y, b.facing ?? 0, b.owner, b);
}

/** Whether a gun fires shells, which fire across levels takes to (sim/heights-fire.ts): a cannon's
 * or an archer's; not the Vander Tower's bolts at flyers, nor an Arc Spire's pulse. */
export function firesShells(def) {
  return !!(def?.dps && def.range && (def.group === 'cannon' || def.group === 'archer'));
}

/** Whether a building fires on anything (guns, anti-air, air bases). */
export function isGun(def) {
  return !!(def && ((def.dps && def.range) || NS.huntRadius(def.id, (type) => G.world.def(type)) !== null));
}

function rect(x, y, w, h) {
  return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
}
