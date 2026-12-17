/**
 * A cliff's shadow, seen (`ns-shadow`). On tiered islands no gun fires straight down: a cliff hides
 * the ground within SHADOW cells a level of its foot from the guns on it, and those guns from that
 * ground (the house rules' fire across levels, sim/heights-fire.ts). From the camera that ground
 * mostly lies behind the rock, so it is drawn through it, with no depth test: a hatched band on each
 * level below higher ground.
 *
 * While a bridge piece or a gun is in hand (ns-placement) every cliff's band shows, violet: on each
 * level its own ground and bridges, and over the sky the level a piece is laid on, the cells from
 * which a walk to the higher land finds it within its shadow (an islet of a unit laid off a bridge
 * casting the islet's shadow, a playtest setting). For the gun being laid, and the one selected, its
 * own dead ground within its reach shows in red, on every level (reach.js masks): what it cannot
 * fire at below for the shadow, and above for the island ground that shields what stands on it.
 *
 * Drawn like the fog (ns-fog): a plane over the map for each level, from a texture a texel to a
 * cell, a channel to a level (R, G, B for the lower, middle and upper), one texture for the band
 * and one for the dead ground.
 */
import { G, NS, WORLD, origin } from '../state.js';
import { HEIGHTS, TIER } from '../heights.js';

const { THREE } = AFRAME;
const N = WORLD;
const LEVELS = [-1, 0, 1];
const BAND = '#8a78e8';
const DEAD = '#ff4a3d';
/** How high over its level's ground the band lies. */
const LIFT = 0.2;
/** The rules' walk goes a quarter of a cell at a step (heights-fire.ts). */
const STEP = 0.25;
const SIDES = [[0, -1], [1, 0], [0, 1], [-1, 0]];
const land = (t) => t === 1 || t === 5;

const VERTEX = `
  varying vec2 vCell;
  void main() {
    vCell = position.xz;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }`;

const FRAGMENT = `
  uniform sampler2D band;
  uniform sampler2D dead;
  uniform vec3 channel;
  uniform vec3 bandColor;
  uniform vec3 deadColor;
  uniform float showBand;
  uniform float size;
  varying vec2 vCell;
  void main() {
    vec2 uv = (floor(vCell) + 0.5) / size;
    float b = dot(texture2D(band, uv).rgb, channel) * showBand, d = dot(texture2D(dead, uv).rgb, channel);
    if (b < 0.5 && d < 0.5) discard;
    // hatched: stripes across the cells, at a slant
    float stripe = step(0.55, fract((vCell.x + vCell.y) * 1.25));
    gl_FragColor = d > 0.5 ? vec4(deadColor, 0.18 + 0.5 * stripe) : vec4(bandColor, 0.1 + 0.38 * stripe);
    #include <colorspace_fragment>
  }`;

/** A map-sized texture, a texel to a cell. */
function cellTexture() {
  const bytes = new Uint8Array(N * N * 4);
  const texture = new THREE.DataTexture(bytes, N, N);
  texture.magFilter = texture.minFilter = THREE.NearestFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return { bytes, texture, counts: [0, 0, 0], key: null };
}

AFRAME.registerComponent('ns-shadow', {
  init() {
    this.group = new THREE.Group();
    this.el.setObject3D('shadow', this.group);
    this.band = cellTexture();
    this.dead = cellTexture();
    this.showBand = false;
    // a new battle's bands and dead ground are worked out anew
    this.el.sceneEl.addEventListener('ns-new-game', () => { this.band.key = this.dead.key = null; });
    const geo = new THREE.PlaneGeometry(N, N).rotateX(-Math.PI / 2).translate(N / 2, 0, N / 2);
    this.planes = LEVELS.map((level, k) => {
      const uniforms = {
        band: { value: this.band.texture }, dead: { value: this.dead.texture },
        channel: { value: new THREE.Vector3(k === 0 ? 1 : 0, k === 1 ? 1 : 0, k === 2 ? 1 : 0) },
        bandColor: { value: new THREE.Color(BAND) }, deadColor: { value: new THREE.Color(DEAD) },
        showBand: { value: 0 }, size: { value: N },
      };
      const mesh = new THREE.Mesh(geo, new THREE.ShaderMaterial({ uniforms, vertexShader: VERTEX, fragmentShader: FRAGMENT, transparent: true, depthTest: false, depthWrite: false }));
      // (over the rock of the islands above it, and over the rings)
      mesh.renderOrder = 8;
      mesh.visible = false;
      mesh.frustumCulled = false;
      this.group.add(mesh);
      return mesh;
    });
  },

  /**
   * What shows now: every cliff's band (`all`, a piece or a gun in hand) and the dead ground of
   * guns (`dead`, reach.js masks, each on its level). Called by ns-placement each frame; the
   * textures are made again only when what they show has changed.
   */
  show(all, dead) {
    if (!HEIGHTS.on || !G.view) {
      for (const m of this.planes) m.visible = false;
      return;
    }
    const v = G.view;
    if (all) {
      const key = `${v.terrainRevision}:${HEIGHTS.active}:${G.world.isletShadow}`;
      if (this.band.key !== key) this.cliffs(key);
    }
    const deadKey = dead.map((m) => m.key).join('|');
    if (this.dead.key !== deadKey) this.deadGround(dead, deadKey);
    this.showBand = all;
    this.planes.forEach((m, k) => {
      m.visible = (all && this.band.counts[k] > 0) || this.dead.counts[k] > 0;
      m.material.uniforms.showBand.value = all ? 1 : 0;
      m.position.set(-origin.x, LEVELS[k] * TIER + LIFT, -origin.z);
    });
  },

  /**
   * Every cliff's band: on each level below higher land, the cells of that level (its ground and
   * bridges, and the sky on the level a piece is laid on) nearer to the land than its shadow
   * reaches, measured as the rules' walk measures it, to the land's cell, in quarter cells. Only the
   * land's rim casts it: the nearest land to anything off it is on its rim.
   */
  cliffs(key) {
    const v = G.view, w = G.world, t = v.terrain, { bytes, counts } = this.band;
    bytes.fill(0);
    counts.fill(0);
    for (let i = 0; i < N * N; i++) {
      if (!land(t[i]) || w.level[i] <= LEVELS[0]) continue;
      const x = i % N, y = (i / N) | 0, high = w.level[i];
      const rim = SIDES.some(([dx, dy]) => {
        const nx = x + dx, ny = y + dy;
        return nx < 0 || ny < 0 || nx >= N || ny >= N || !land(t[ny * N + nx]) || w.level[ny * N + nx] < high;
      });
      if (!rim) continue;
      // an islet laid off a bridge casts the islet's shadow (a playtest setting), all else a cliff's
      const per = w.entities.get(w.occupant[i])?.islet ? w.isletShadow : NS.SHADOW;
      for (let low = LEVELS[0]; low < high; low++) {
        const far = per * (high - low), r = Math.ceil(far);
        for (let cy = Math.max(0, y - r); cy <= Math.min(N - 1, y + r); cy++) {
          for (let cx = Math.max(0, x - r); cx <= Math.min(N - 1, x + r); cx++) {
            const c = cy * N + cx, at = c * 4 + low + 1;
            if (bytes[at] || (t[c] === 0 ? low !== HEIGHTS.active : w.level[c] !== low)) continue;
            const ex = Math.max(x - cx - 0.5, 0, cx - x - 0.5), ey = Math.max(y - cy - 0.5, 0, cy - y - 0.5);
            if (Math.ceil(Math.hypot(ex, ey) / STEP) * STEP >= far) continue;
            bytes[at] = 255;
            counts[low + 1]++;
          }
        }
      }
    }
    this.band.key = key;
    this.band.texture.needsUpdate = true;
  },

  /** The dead ground of guns: the cells of their masks the shadow hides (2), on their levels. */
  deadGround(masks, key) {
    const { bytes, counts } = this.dead;
    bytes.fill(0);
    counts.fill(0);
    for (const m of masks) {
      for (let j = 0; j < m.h; j++) {
        for (let i = 0; i < m.w; i++) {
          if (m.cells[j * m.w + i] !== 2) continue;
          const at = ((m.y0 + j) * N + m.x0 + i) * 4 + m.level + 1;
          if (!bytes[at]) counts[m.level + 1]++;
          bytes[at] = 255;
        }
      }
    }
    this.dead.key = key;
    this.dead.texture.needsUpdate = true;
  },

  remove() {
    this.band.texture.dispose();
    this.dead.texture.dispose();
    this.planes[0].geometry.dispose();
    for (const m of this.planes) m.material.dispose();
  },
});
