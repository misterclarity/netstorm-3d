/**
 * Words for the moon and the Furies (the house rules in scripts/house-rules.mjs): tonight's moon,
 * how much reach a night takes from a Fury's guns, how hard a Fury hits now, and what a gun's hit on
 * a target is multiplied by, part by part; and on tiered islands what fire across levels makes of a
 * gun's fire (sim/heights-fire.ts): why it cannot fire at a target, how often its shells stray.
 */
import { NS, defs } from './state.js';
import { firesShells } from './reach.js';

/** The moon's phases as the house rules number them (NS.MOON_PHASES), as icons. */
export const MOON_ICON = ['🌑', '🌓', '🌕', '🌗'];

/** "a full moon", "a first quarter moon": tonight's moon, or by day the coming night's. */
export function moonName(w) {
  const name = NS.MOON_PHASES[w.moonPhase()];
  return name.endsWith('moon') ? `a ${name}` : `a ${name} moon`;
}

/** The share of their reach a Fury's guns lose tonight, out of an Energy ring and not at a flyer a
 * Vander Tower lights up: by the moon, more for the Sun, none for Thunder. */
export function cutFor(w, theme) {
  if (theme === 'thunder') return 0;
  return Math.min(0.9, w.nightShare * (NS.MOON_DARK[w.moonPhase()] + (theme === 'sun' ? NS.SUN_BLIND : 0)));
}

const pct = (x) => `${Math.round(x * 100)}%`;

/** "5th", "3rd". */
export function nth(n) {
  const tens = n % 100 >= 11 && n % 100 <= 13;
  return `${n}${tens ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
}

/** Every how many shells a gun's fire strays at a target its points (MISS_POINTS) below it. */
const strayEvery = (points) => Math.round(NS.MISS_AT / points);

/** A sentence on tonight's reach: "guns reach 13% less (the Sun's 28%, Thunder's not at all)". */
export function reachText(w) {
  const most = cutFor(w, 'wind'), sun = cutFor(w, 'sun');
  if (!sun) return 'guns reach as far as by day';
  return `guns reach ${pct(most)} less (the Sun's ${pct(sun)}, Thunder's not at all; none in your Energy rings)`;
}

/** What hits harder or softer now: "Rain hits ×1.25", "the Sun hits ×1.15". */
export function furyText(w) {
  const parts = [];
  for (const [theme, name] of [['sun', 'the Sun'], ['rain', 'Rain']]) {
    const k = w.furyStrength(theme);
    if (k !== 1) parts.push(`${name} hits ×${k}`);
  }
  return parts.join(', ');
}

/**
 * Why a gun cannot fire at a target across the levels of tiered islands, as words, or '': the Disc
 * Thrower throws level or up, never down; fired up, the island under what stands on it shields it;
 * else a cliff's shadow hides the one from the other. Not at what flies.
 */
function steepText(w, gun, target) {
  const flies = target.kind === 'flyer' || (target.kind === 'transport' && NS.flies(w.def(target.type)));
  if (!w.tiered || flies) return '';
  const up = w.heightOf(target) - w.heightOf(gun), disc = gun.type === 'sunarcher';
  if (disc && up < -0.01) return 'throws level or up, never down';
  if (up > 0.01 && !NS.openBelow(w, target) && (disc || NS.shadowed(w, gun, target))) return 'the island shields it from below';
  return NS.shadowed(w, gun, target) ? "too steep: in the cliff's shadow" : '';
}

/** What a gun's hit on a target is multiplied by, as words: "×0.5 vs units · ×0.85 firing up"; a
 * unit in cover or riding a lift says where the hit goes instead, one a gun cannot fire at across
 * levels why not; fired down at the ground, how often a shell strays, and whether the next does.
 * Fire across levels only of a gun that fires shells: not of the Vander Tower or the Arc Spire. */
export function hitText(w, gun, target) {
  const riding = (target.kind === 'transport' || target.kind === 'priest') && w.liftLevels(target) > 0;
  const shells = firesShells(w.def(gun.type));
  const steep = shells ? steepText(w, gun, target) : '';
  if (steep) return steep;
  const cover = NS.coverFor(w, gun, target);
  if (cover) {
    const what = cover.building ? (defs.get(cover.building.type)?.name ?? 'a building') : w.treeAt(cover.x, cover.y) ? 'a tree' : 'a house';
    return `in cover behind ${what}: no shot gets through`;
  }
  const { against, height, fury } = NS.hitParts(w, gun, target);
  const words = [];
  const what = target.kind === 'building' || riding ? 'buildings' : 'units';
  if (against !== 1) words.push(`×${against} vs ${what}`);
  if (height !== 1 && shells) words.push(`×${+height.toFixed(2)} firing up`);
  if (fury !== 1) {
    const theme = w.def(gun.type).theme;
    words.push(`×${fury} ${theme === 'rain' ? `Rain under ${moonName(w)}` : 'Sun by day'}`);
  }
  if (words.length > 1) words.push(`= ×${+(against * (shells ? height : 1) * fury).toFixed(2)}`);
  const points = shells ? NS.missPoints(w, gun, target) : 0;
  if (points) words.push(`every ${nth(strayEvery(points))} shot strays (next: ${NS.nextShotStrays(w, gun, target) ? 'strays' : 'lands'})`);
  if (shells && target.kind === 'building' && target.islet && w.tiered && w.heightOf(target) > w.heightOf(gun) + 0.01) words.push('one body with its islet: open from below');
  if (riding) {
    const [nx, ny] = target.path[0];
    const left = w.lifts.get(NS.liftKey(target.y * NS.W + target.x, ny * NS.W + nx)) ?? NS.LIFT_HP;
    words.push(`the lift takes it (${Math.ceil(left)}/${NS.LIFT_HP}), not the rider`);
  } else if (target.kind === 'priest') words.push(`at most ${NS.PRIEST_WARD} a hit`);
  return words.join(' · ');
}

/**
 * What the levels of tiered islands make of a gun of a kind, for its card: "A level down: reach 25,
 * every 5th shell strays · two down: 29, every 3rd · fired up ×0.85 a level · never into a cliff's
 * shadow"; the Disc Thrower's own. With the gun standing in world `w`, its reach tonight, as the
 * rules have it (gunReach) and its rings show it: "reach 15 (by day 25)".
 */
export function levelsText(def, w = null, gun = null) {
  const up = `fired up ×${NS.CLIMB_HIT} a level`, shadow = "never into a cliff's shadow";
  if (def.id === 'sunarcher') return `Throws level or up, never down; up only at what has nothing under it, ${up} · ${shadow}`;
  const cut = w && gun ? NS.nightCut(w, gun) : 0;
  const [one, two] = [1, 2].map((down) => {
    const day = NS.reachDown(def.range, down), now = NS.reachDown(def.range * (1 - cut), down);
    return { reach: now === day ? `${day}` : `${now} (by day ${day})`, every: nth(strayEvery(NS.levelPair(down).points)) };
  });
  return `A level down: reach ${one.reach}, every ${one.every} shell strays · two down: ${two.reach}, every ${two.every} · ${up} · ${shadow}`;
}

/** A gun's class, for its card: "siege gun: ×1.5 vs buildings, ×0.5 vs units". */
export function classText(type) {
  if (NS.SIEGE_GUNS.has(type)) return `siege gun: ×${NS.SIEGE_VS_BUILDINGS} vs buildings, ×${NS.SIEGE_VS_UNITS} vs units`;
  if (NS.LIGHT_GUNS.has(type)) return `light gun: ×${NS.LIGHT_VS_BUILDINGS} vs buildings`;
  return '';
}
