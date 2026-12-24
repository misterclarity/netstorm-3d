/**
 * The player's settings (the main menu's Settings), kept in the browser between visits. A game takes
 * them as it starts: day and night, and how much shorter the guns reach at night (rules); the fog
 * of war over what the player has not explored (the player's view only: src/fog.js); and two
 * playtest settings of fire across levels on tiered islands (rules: sim/heights-fire.ts), whether a
 * Spell cast from a cliff's shadow reaches what stands on the cliff, and how far the shadow of an
 * islet laid off a bridge reaches.
 */
import { G, NS } from './state.js';

const KEY = 'netstorm-3d:settings';
export const SETTINGS_DEFAULTS = { nights: true, nightReach: 25, fog: true, spellShadow: false, isletShadow: NS.SHADOW };
/** The choices for the guns' reach at night, in per cent less than by day. */
export const NIGHT_REACH = [0, 10, 25, 40, 50];
/** The choices for the shadow of an islet laid off a bridge, in cells a level. */
export const ISLET_SHADOW = NS.ISLET_SHADOWS;

export function loadSettings() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY) ?? '{}'); } catch { /* no storage */ }
  const s = { ...SETTINGS_DEFAULTS, ...saved };
  if (!NIGHT_REACH.includes(s.nightReach)) s.nightReach = SETTINGS_DEFAULTS.nightReach;
  if (!ISLET_SHADOW.includes(s.isletShadow)) s.isletShadow = SETTINGS_DEFAULTS.isletShadow;
  s.nights = !!s.nights;
  s.fog = !!s.fog;
  s.spellShadow = !!s.spellShadow;
  return s;
}

/** Keep settings: those given, the rest as they were. */
export function saveSettings(s) {
  try { localStorage.setItem(KEY, JSON.stringify({ ...loadSettings(), ...s })); } catch { /* no storage */ }
}

/** Give a new world the settings' rules (the house rules read `nights`, `nightShare`, `spellShadow`
 * and `isletShadow`). */
export function applySettings(world, s = loadSettings()) {
  world.nights = s.nights;
  world.nightShare = s.nightReach / 100;
  world.spellShadow = s.spellShadow;
  world.isletShadow = s.isletShadow;
  G.settings = s;
}
