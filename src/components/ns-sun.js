import { THREE, G, NS, WORLD, wx, wz } from '../state.js';
import { heightOfCell } from '../heights.js';

/** Seconds a dusk or a dawn takes: it ends as the night (or the day) begins by the rules. */
const TWILIGHT = 24;
// the day: a golden sun, light from the sky a little green where the islands' gardens throw it back
const DAY = { sun: '#ffe4b8', sunI: 2.7, sky: '#eaf6ee', ground: '#76804e', skyI: 1.2, fog: '#c9e2dc' };
const NIGHT = { sun: '#a9bcff', sunI: 0.9, sky: '#7686bc', ground: '#3a3848', skyI: 0.85, fog: '#232d48' };
/** How bright the moonlight is by the moon's phase (NS.MOON_PHASES): new, first quarter, full, third quarter. */
const MOONLIGHT = [0.55, 0.85, 1.15, 0.85];

/**
 * How dark it is at second `s` of the battle, 0 (day) to 1 (night): with days and nights on
 * (settings.js, the house rules), the light fades over the TWILIGHT before nightfall and comes back
 * over the TWILIGHT before dawn.
 */
export function nightness(s) {
  const cycle = NS.DAY_SECONDS + NS.NIGHT_SECONDS, x = s % cycle;
  const fade = (from) => { const k = Math.min(1, Math.max(0, (x - from) / TWILIGHT)); return k * k * (3 - 2 * k); };
  if (x < NS.DAY_SECONDS - TWILIGHT) return 0;
  if (x < NS.DAY_SECONDS) return fade(NS.DAY_SECONDS - TWILIGHT);
  if (x < cycle - TWILIGHT) return 1;
  return 1 - fade(cycle - TWILIGHT);
}

/**
 * The sun's shadow box: what of the battlefield its shadow map takes in, in cells as the sun sees
 * them (x across, y up, z toward it). It is fitted to the ground there is, so that every island has
 * its shadows, the outermost too. Around the ground, room for a tall building (`tall` up the map)
 * and for what flies over it (`sky` toward the sun); and `side` all round, for the bridges to come:
 * one laid beyond the box makes it `grow` that way.
 */
const ROOM = { side: 6, tall: 9, sky: 24, grow: 16 };
/**
 * How finely the shadow map is drawn: so many texels a cell, on a map of no more than `LARGEST` each
 * way, or `SMALL` on a phone and in a headset, which draws every frame twice.
 */
const FINE = 24, LARGEST = 4096, SMALL = 2560;
/**
 * What keeps a surface from shading itself in stripes: a shadow's test is moved `bias` cells toward
 * the sun, and `normalBias` off the surface. Enough for a map of texels up to `COARSE` cells
 * wide; with larger ones (a small map over a wide battlefield) both grow as they do.
 */
const BIAS = 0.132, COARSE = 0.093;
const VIEW = new THREE.Matrix4(), CORNER = new THREE.Vector3(), UP = new THREE.Vector3(0, 1, 0), MIDDLE = new THREE.Vector3();

/**
 * The sun: its shadow box and map, fitted to the battlefield (settings the light component does not
 * take); and day and night, which turn the sun to a pale moon, brighter as it waxes to full, the
 * sky light down and blue, the fog and the sky dark with stars and the moon in its phase.
 */
AFRAME.registerComponent('ns-sun', {
  schema: { normalBias: { default: 0.04 } },

  init() {
    this.box = null;
    this.scale = 1;
    this.floor = 0;
    this.worn = false; // is it seen in a headset?
    this.unfit = null;
    this.dark = -1;
    this.c = new THREE.Color();
    this.from = new THREE.Color();
    const scene = this.el.sceneEl;
    // (at the next frame: the ground is still being built when these are heard)
    scene.addEventListener('ns-new-game', () => { this.unfit = 'anew'; });
    scene.addEventListener('ns-terrain', () => { this.unfit ??= 'wider'; });
  },

  /** The battlefield seen in a headset, or on the screen again: the shadow map to go with it. */
  headset(on) {
    this.worn = on;
    this.place();
  },

  /**
   * Fit the box to the battlefield: `anew` for another map, else only `wider`, if a bridge has
   * been laid beyond it. (The box does not shrink in a battle: each change of it draws all the
   * shadows anew, on other texels.)
   */
  fit(how) {
    if (!G.view) return;
    // the battlefield as the sun sees it (it shines on the middle: index.html)
    const at = this.el.object3D.position;
    VIEW.lookAt(at, MIDDLE, UP).setPosition(at).invert();
    const box = new THREE.Box3();
    const add = (x, y, z) => box.expandByPoint(CORNER.set(x, y, z).applyMatrix4(VIEW));
    if (how === 'anew' || !this.box) {
      // the islands with the rock under them, and a city's buildings, corner by corner (they are
      // built in the battlefield's own cells)
      for (const id of ['terrain', 'city']) {
        document.getElementById(id)?.object3D.traverse((o) => {
          if (!o.isMesh || o.isInstancedMesh || !o.receiveShadow) return;
          const p = o.geometry.attributes.position;
          for (let i = 0; i < p.count; i++) add(p.getX(i), p.getY(i), p.getZ(i));
        });
      }
    }
    // and the bridges
    const t = G.view.terrain;
    for (let i = 0; i < WORLD * WORLD; i++) {
      if (!t[i]) continue;
      const x = i % WORLD, y = (i / WORLD) | 0;
      add(wx(x + 0.5), heightOfCell(x, y), wz(y + 0.5));
    }
    if (box.isEmpty()) return;
    const { side, tall, sky, grow } = ROOM;
    box.min.x -= side; box.max.x += side;
    box.min.y -= side; box.max.y += tall;
    box.min.z -= side; box.max.z += sky;
    if (how !== 'anew' && this.box) {
      if (this.box.containsBox(box)) return;
      for (const k of ['x', 'y', 'z']) {
        if (box.min[k] < this.box.min[k]) box.min[k] -= grow;
        if (box.max[k] > this.box.max[k]) box.max[k] += grow;
      }
      box.union(this.box);
    }
    this.box = box;
    this.place();
  },

  /**
   * Put the box where the battlefield is, and its map with it. On a table (ns-xr) that is at `s`
   * metres a cell, and the islands' shadows fall on something else than the islands: the table, or the
   * paving it stands on, `floor` metres under the battlefield's middle. The box reaches down to it.
   */
  place(s = this.scale, floor = this.floor) {
    this.scale = s;
    this.floor = floor;
    const shadow = this.el.getObject3D('light')?.shadow, box = this.box;
    if (!shadow || !box) return;
    let deep = box.min.z;
    if (floor) {
      // the rays along the box's upper edge have farthest to go: where they reach the floor, by how
      // much the box's y and its z rise
      const [, , , , , rise, climb] = VIEW.elements;
      deep = Math.min(deep, (-floor / s - this.el.object3D.position.y - box.max.y * rise) / climb);
    }
    const cam = shadow.camera, W = box.max.x - box.min.x, H = box.max.y - box.min.y, D = box.max.z - deep;
    cam.left = box.min.x * s;
    cam.right = box.max.x * s;
    cam.bottom = box.min.y * s;
    cam.top = box.max.y * s;
    cam.near = -box.max.z * s;
    cam.far = -deep * s;
    cam.updateProjectionMatrix();
    // (a phone is known by its screen: a window may be low or narrow on any)
    const small = this.worn || Math.min(screen.width, screen.height) < 600;
    const most = Math.min(small ? SMALL : LARGEST, this.el.sceneEl.renderer?.capabilities.maxTextureSize ?? LARGEST);
    const size = (cells) => Math.min(most, Math.ceil(cells * FINE / 64) * 64);
    // (a map of another size is made anew: src/shadow-cache.js)
    shadow.mapSize.set(size(W), size(H));
    const k = Math.max(1, Math.max(W / shadow.mapSize.x, H / shadow.mapSize.y) / COARSE);
    shadow.bias = -BIAS * k / D;
    shadow.normalBias = this.data.normalBias * k * s;
  },

  tick() {
    if (this.unfit) {
      this.fit(this.unfit);
      this.unfit = null;
    }
    // below, in a dungeon, the deep has its light and fog (ns-dungeon.js)
    if (G.below) return;
    const w = G.world, dark = w?.nights ? nightness(w.clockSeconds()) : 0, phase = w?.nights ? w.moonPhase() : 2;
    if (Math.abs(dark - this.dark) < 0.003 && phase === this.phase) return;
    this.dark = dark;
    this.phase = phase;
    const moon = MOONLIGHT[phase];
    const mix = (a, b) => this.c.set(a).lerp(this.from.set(b), dark);
    const sun = this.el.getObject3D('light');
    if (sun) {
      sun.color.copy(mix(DAY.sun, NIGHT.sun));
      sun.intensity = DAY.sunI + (NIGHT.sunI * moon - DAY.sunI) * dark;
    }
    const sky = document.getElementById('skylight')?.getObject3D('light');
    if (sky) {
      sky.color.copy(mix(DAY.sky, NIGHT.sky));
      sky.groundColor.copy(mix(DAY.ground, NIGHT.ground));
      sky.intensity = DAY.skyI + (NIGHT.skyI * (0.75 + 0.25 * moon) - DAY.skyI) * dark;
    }
    const fog = this.el.sceneEl.object3D.fog;
    if (fog) fog.color.copy(mix(DAY.fog, NIGHT.fog));
    const dome = document.querySelector('a-sky')?.getObject3D('mesh')?.material;
    if (dome?.uniforms?.night) dome.uniforms.night.value = dark;
    if (dome?.uniforms?.moon) dome.uniforms.moon.value = phase;
  },
});
