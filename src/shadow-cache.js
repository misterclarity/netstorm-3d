/**
 * The sun's shadow map, most of it drawn once. three.js draws the map anew each time: every caster
 * on the battlefield, in sight or not, some 250 draw calls on a large one. But the sun stands still
 * (only its colour and its strength change with the night), and so does most of what casts a
 * shadow: the islands' rock, the plants, the bridges, the buildings but for the parts of them that
 * turn. So what has stood still for a little while is drawn into a second depth map and kept there,
 * the cache; each time the shadow map is due, the cache is copied back over it where something has
 * moved away, and only what is not kept is drawn on top. The map comes out as if all of it had been
 * drawn, texel for texel (scripts/playtest.mjs compares the two).
 *
 * Nothing has to say that it has moved: every caster's place, and its instances', is compared here
 * with what it was at the last update (its shape by the version three.js counts for its corners).
 * If one that is kept moves, is hidden or is taken down, the cache is drawn anew without it, which
 * costs about what each update cost before. One that keeps doing it (a gun that recoils at each
 * shot) has to stand still twice as long each time before it is kept again; but not one of many
 * instances (the bridges, laid and lost all through a battle), which is dear to draw every time.
 *
 * This works through three.js's own shadow pass (WebGLShadowMap.render), told what to draw
 * (castShadow), where (the light's shadow.map) and what to do in place of clearing it
 * (renderer.clear); the names it leans on are those of the release A-Frame brings (r184).
 */
import { THREE } from './state.js';

/** How many updates of the map a caster stands still for before it is kept: at first, and at most. */
const WAIT = 10, LONGEST = 1024;
/** Those that have stood still long enough are looked for once in so many updates, to be drawn into the cache together. */
const GATHER = 5;
/**
 * The cache is copied back in rectangles, each round where a caster was: up to so many of them, and
 * up to this share of the map; beyond either, or for a caster of more instances than `CROWD`, all
 * over. Two that lie together are one, if that copies no more than `SPARE` texels in vain (another
 * copy costs more than that).
 */
const RECTS = 128, SHARE = 0.4, CROWD = 128, SPARE = 16384;

/** How many numbers a caster is known by: its place, its shape, its material, how many instances it has. */
const SIGNS = 24;
const NOW = new Float64Array(SIGNS), VP = new THREE.Matrix4(), M4 = new THREE.Matrix4(), PLACE = new THREE.Matrix4();

/** What a caster was at the last update: compared with what it is now. */
class Caster {
  constructor(o) {
    this.o = o;
    this.was = new Float64Array(SIGNS).fill(NaN);
    this.places = null; // and its instances' places, as they were last written
    this.written = -1;
    this.at = -1; // the update it was last seen at
    this.since = 0; // and the one since which it has stood still
    this.wait = WAIT;
    this.kept = false; // is it in the cache?
    this.marks = []; // if not, the rectangles of the map it was last drawn in ([x0, y0, x1, y1, ...]; null: anywhere)
  }

  /** What bends as it is drawn, or has several materials: never taken to stand still (nothing does yet). */
  get odd() {
    const { o } = this;
    return !o.isMesh || o.isSkinnedMesh || o.morphTargetInfluences?.length > 0 || Array.isArray(o.material);
  }

  /** Whether it has changed since this was last asked. */
  changed() {
    const { o, was } = this, m = o.matrixWorld.elements, g = o.geometry, p = g.attributes.position, inst = o.instanceMatrix;
    for (let i = 0; i < 16; i++) NOW[i] = m[i];
    NOW[16] = g.id;
    NOW[17] = (p.data ?? p).version;
    NOW[18] = g.index ? g.index.version : -1;
    NOW[19] = g.drawRange.start;
    NOW[20] = g.drawRange.count;
    NOW[21] = this.odd ? NaN : o.material.id;
    NOW[22] = o.material.visible ? 1 : 0;
    NOW[23] = inst ? o.count : -1;
    let changed = false;
    for (let i = 0; i < SIGNS; i++) if (was[i] !== NOW[i]) { was[i] = NOW[i]; changed = true; }
    // (written again, they may stand where they stood: the bridges every ten seconds, a lift's car every frame)
    if (inst && (changed || inst.version !== this.written)) {
      const { array } = inst;
      if (this.places?.length !== array.length) this.places = new Float32Array(array.length);
      for (let i = 0; i < o.count * 16; i++) if (this.places[i] !== array[i]) { this.places[i] = array[i]; changed = true; }
      this.written = inst.version;
    }
    return changed;
  }
}

/** The box round a geometry, measured again when its corners have changed. */
const BOXES = new WeakMap();
function boxOf(geometry) {
  const p = geometry.attributes.position, version = (p.data ?? p).version;
  let b = BOXES.get(geometry);
  if (!b) BOXES.set(geometry, b = { version: -1, box: new THREE.Box3() });
  if (b.version !== version) { b.box.setFromBufferAttribute(p); b.version = version; }
  return b.box;
}

/** Add a rectangle to `out`: with one it lies by, as one round both, if little is lost by it. */
function put(out, x0, y0, x1, y1) {
  for (let i = 0; i < out.length; i += 4) {
    const a = Math.min(x0, out[i]), b = Math.min(y0, out[i + 1]), c = Math.max(x1, out[i + 2]), d = Math.max(y1, out[i + 3]);
    if ((c - a) * (d - b) > (x1 - x0) * (y1 - y0) + (out[i + 2] - out[i]) * (out[i + 3] - out[i + 1]) + SPARE) continue;
    out[i] = a; out[i + 1] = b; out[i + 2] = c; out[i + 3] = d;
    return;
  }
  out.push(x0, y0, x1, y1);
}

/** A depth map for the sun: 16 bits are plenty (steps of a two-hundredth of a cell), and its colour, which nothing reads, is as small as may be. */
function depthMap(width, height, name) {
  const target = new THREE.WebGLRenderTarget(width, height, {
    format: THREE.RedFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false,
  });
  target.texture.name = name;
  const depth = target.depthTexture = new THREE.DepthTexture(width, height, THREE.UnsignedShortType);
  // as three.js sets up its own for soft (PCF) shadows
  depth.name = name;
  depth.format = THREE.DepthFormat;
  depth.compareFunction = THREE.LessEqualCompare;
  depth.minFilter = depth.magFilter = THREE.LinearFilter;
  return target;
}

export class ShadowCache {
  /** @param sun a function that gives the sun's light: it may not be there yet */
  constructor(renderer, sun) {
    this.renderer = renderer;
    this.sun = sun;
    this.on = true;
    this.casters = new WeakMap(); // each caster's mesh → its Caster
    this.found = []; // the casters shown at this update
    this.last = []; // and at the one before
    this.n = 0;
    this.light = new Float64Array(12); // where the sun stood, and its box
    this.map = this.cache = null;
    this.stats = { updates: 0, skipped: 0, rebuilt: 0, added: 0, whole: 0, kept: 0, loose: 0, rects: 0 };
    this.wrap();
    // three.js starts over with a shadow map of its own when a lost context comes back
    renderer.domElement.addEventListener('webglcontextrestored', () => { this.wrap(); this.forget(); });
  }

  wrap() {
    const sm = this.renderer.shadowMap;
    this.plain = sm.render;
    sm.render = (lights, scene, camera) => this.render(lights, scene, camera);
  }

  /** Start over, as with a new battle: nothing is known to stand still, and the cache is drawn anew. */
  forget() {
    this.light.fill(NaN);
    this.casters = new WeakMap();
  }

  /** In place of three.js's own: the sun's map from the cache, any other light's as ever. */
  render(lights, scene, camera) {
    const sm = this.renderer.shadowMap, sun = this.sun();
    if (!sm.enabled || (!sm.autoUpdate && !sm.needsUpdate)) return;
    if (!sun || !lights.includes(sun)) this.plain.call(sm, lights, scene, camera);
    else if (!this.on || sm.type !== THREE.PCFShadowMap || this.renderer.state.buffers.depth.getReversed()) {
      // the sun's map drawn as three.js does: whatever is in it, the cache does not know
      this.forget();
      this.plain.call(sm, lights, scene, camera);
    } else {
      const others = lights.filter((l) => l !== sun);
      if (others.length) this.plain.call(sm, others, scene, camera);
      this.update(sun, scene, camera);
    }
    sm.needsUpdate = false;
  }

  update(sun, scene, camera) {
    const { stats } = this, n = ++this.n, resized = this.resize(sun.shadow), anew = this.turned(sun) || resized;
    [this.found, this.last] = [this.last, this.found];
    const { found, last } = this, left = []; // (what has moved or gone leaves the map to be put right where it was)
    found.length = 0;
    this.gather(scene, camera.layers);
    stats.updates++;
    let changed = anew, lost = anew, kept = 0;
    const leave = (c) => {
      changed = true;
      if (!c.kept) { left.push(c.marks); return; }
      lost = true;
      c.kept = false;
      // (when the table is turned everything moves, and the sun with it: that is not theirs)
      if (!anew) c.wait = Math.min(LONGEST, c.wait * 2);
    };
    for (const c of found) {
      const moved = c.changed(), came = c.at !== n - 1;
      if (moved || came) { c.since = n; changed = true; }
      if (moved && !came) leave(c);
      c.at = n;
      if (c.kept) kept++;
    }
    for (const c of last) if (c.at !== n) leave(c);

    const ripe = (c) => !c.kept && n - c.since >= (c.o.count > CROWD ? WAIT : c.wait);
    if (lost) {
      for (const c of found) if (ripe(c)) { c.kept = true; kept++; }
      if (kept) { this.pass(sun, scene, camera, this.cache, (c) => c.kept); stats.rebuilt++; }
    } else if (n % GATHER === 0 && found.some(ripe)) {
      // (into the cache as it is: the nearer depth wins, in whatever order they are drawn)
      const more = new Set(found.filter(ripe));
      this.pass(sun, scene, camera, this.cache, (c) => more.has(c), kept ? () => {} : null);
      for (const c of more) c.kept = true;
      kept += more.size;
      stats.added++;
    }
    stats.kept = kept;
    stats.loose = found.length - kept;
    // nothing has moved: the map is right as it is
    if (!changed) { stats.skipped++; return; }

    if (!kept) this.pass(sun, scene, camera, this.map, () => true);
    else {
      const back = lost ? null : this.join(left);
      if (!back) stats.whole++;
      stats.rects = back ? back.length / 4 : -1;
      this.pass(sun, scene, camera, this.map, (c) => !c.kept, () => this.copyBack(back));
    }
    const cam = sun.shadow.camera;
    VP.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    for (const c of found) if (!c.kept && (lost || c.since === n)) this.mark(c);
  }

  /** The two maps, made anew when the sun's is to be of another size; true if they were. */
  resize(shadow) {
    const { width, height } = shadow.mapSize;
    if (this.map && shadow.map === this.map && this.map.width === width && this.map.height === height) return false;
    for (const target of new Set([this.cache, this.map, shadow.map])) {
      target?.depthTexture?.dispose();
      target?.dispose();
    }
    this.cache = depthMap(width, height, 'sun.cache');
    shadow.map = this.map = depthMap(width, height, 'sun.shadowMap');
    return true;
  }

  /** Whether the sun stands elsewhere than at the last update, or its box has changed. */
  turned(sun) {
    const at = this.light, a = sun.matrixWorld.elements, b = sun.target.matrixWorld.elements, c = sun.shadow.camera;
    let turned = false;
    [a[12], a[13], a[14], b[12], b[13], b[14], c.left, c.right, c.top, c.bottom, c.near, c.far].forEach((v, i) => {
      if (at[i] !== v) { at[i] = v; turned = true; }
    });
    return turned;
  }

  /** The casters shown in `o` and under it, as three.js finds them. */
  gather(o, layers) {
    if (!o.visible) return;
    if (o.castShadow && (o.isMesh || o.isLine || o.isPoints) && o.layers.test(layers)) {
      let c = this.casters.get(o);
      if (!c) this.casters.set(o, c = new Caster(o));
      this.found.push(c);
    }
    const kids = o.children;
    for (let i = 0; i < kids.length; i++) this.gather(kids[i], layers);
  }

  /** One shadow pass of three.js's own, of the casters `draws` says, into `target`; `begin` in place of clearing it. */
  pass(sun, scene, camera, target, draws, begin) {
    const { renderer, found } = this, sm = renderer.shadowMap, color = renderer.state.buffers.color, { clear } = renderer, { map } = sun.shadow;
    for (const c of found) if (!draws(c)) c.o.castShadow = false;
    sun.shadow.map = target;
    if (begin) renderer.clear = begin;
    color.setMask(false);
    color.setLocked(true);
    sm.needsUpdate = true;
    try { this.plain.call(sm, [sun], scene, camera); } finally {
      color.setLocked(false);
      color.setMask(true);
      renderer.clear = clear;
      sun.shadow.map = map;
      for (const c of found) c.o.castShadow = true;
    }
  }

  /** The cache's depth over the map's (the target bound), in the rectangles given or all over. */
  copyBack(rects) {
    const { renderer, map } = this, gl = renderer.getContext(), { state } = renderer;
    const copy = (x0, y0, x1, y1) => gl.blitFramebuffer(x0, y0, x1, y1, x0, y0, x1, y1, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
    state.bindFramebuffer(gl.READ_FRAMEBUFFER, renderer.properties.get(this.cache).__webglFramebuffer);
    if (!rects) copy(0, 0, map.width, map.height);
    else for (let i = 0; i < rects.length; i += 4) copy(rects[i], rects[i + 1], rects[i + 2], rects[i + 3]);
    state.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  }

  /** Note where on the map a caster has been drawn: round the box it is in, in texels. */
  mark(c) {
    const { width: W, height: H } = this.map, { o } = c;
    if (c.odd || o.count > CROWD) { c.marks = null; return; }
    const { min, max } = boxOf(o.geometry), out = c.marks ??= [];
    out.length = 0;
    for (let i = 0; i < (o.isInstancedMesh ? o.count : 1); i++) {
      M4.copy(o.matrixWorld);
      if (o.isInstancedMesh) M4.multiply(PLACE.fromArray(o.instanceMatrix.array, i * 16));
      const e = M4.premultiply(VP).elements;
      // the middle of the box and how far it reaches each way, on the map
      const x = (min.x + max.x) / 2, y = (min.y + max.y) / 2, z = (min.z + max.z) / 2, dx = max.x - x, dy = max.y - y, dz = max.z - z;
      const mx = (e[0] * x + e[4] * y + e[8] * z + e[12] + 1) / 2 * W, rx = (Math.abs(e[0]) * dx + Math.abs(e[4]) * dy + Math.abs(e[8]) * dz) / 2 * W;
      const my = (e[1] * x + e[5] * y + e[9] * z + e[13] + 1) / 2 * H, ry = (Math.abs(e[1]) * dx + Math.abs(e[5]) * dy + Math.abs(e[9]) * dz) / 2 * H;
      const x0 = Math.max(0, Math.floor(mx - rx) - 1), y0 = Math.max(0, Math.floor(my - ry) - 1);
      const x1 = Math.min(W, Math.ceil(mx + rx) + 1), y1 = Math.min(H, Math.ceil(my + ry) + 1);
      if (x1 > x0 && y1 > y0) put(out, x0, y0, x1, y1);
    }
  }

  /** The marks of several casters as one list of rectangles; null if that is as good as all of the map. */
  join(marks) {
    const out = [];
    for (const m of marks) {
      if (!m) return null;
      // (the parts of one unit lie over each other, and units stand together)
      for (let i = 0; i < m.length; i += 4) put(out, m[i], m[i + 1], m[i + 2], m[i + 3]);
      if (out.length > RECTS * 4) return null;
    }
    let area = 0;
    for (let i = 0; i < out.length; i += 4) area += (out[i + 2] - out[i]) * (out[i + 3] - out[i + 1]);
    return area > this.map.width * this.map.height * SHARE ? null : out;
  }
}
