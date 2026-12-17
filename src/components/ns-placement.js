/**
 * What the player is about to do, and what threatens it: the cells of a bridge piece or a building
 * under the cursor (green where it can go, red where not, and why), the ends a piece joins by, the
 * reach of the gun being laid and of the enemy's guns, Energy rings, the ring under the selected
 * thing and the one under the cursor, with a tooltip.
 *
 * Enemy reach shows while a piece or a building is in hand, for an enemy gun under the cursor or
 * selected, and always when "show enemy ranges" is on (G key). On tiered islands a gun's reach is
 * a sheet on each level it fires at, filled only where it can fire (reach.js); while a piece or a
 * building is in hand only the enemy's sheets on the level it would be laid on show. A cliff's
 * shadow is drawn through the rock (ns-shadow): every cliff's while a piece or a gun is in hand, and
 * the dead ground of the gun being laid or of the one selected. A unit about to be laid off a
 * bridge has its islet's underside outlined in red: one body with it, it can be hit from below.
 */
import { NS, G, ME, defs, facingText, WORLD, wx, wz, origin, errorText, FURY_COLOR } from '../state.js';
import { HEIGHTS, TIER, LEVEL_NAMES, groundAt, placeAt } from '../heights.js';
import { snapPiece, openEnds } from '../snap.js';
import { energyAt, sourceOf, energyTip } from '../energy.js';
import { reachOf, reachOfBuilding, isGun, firesShells } from '../reach.js';
import { seenAt, seenEntity } from '../fog.js';

const { THREE } = AFRAME;
const KIND_COLOR = { mine: '#ffd27a', foe: '#ff5a4a' };
// Energy rings in their Fury's colour ('energy:w' ...), brighter where they count for the site
const ENERGY_LETTERS = { w: 'wind', r: 'rain', t: 'thunder', s: 'sun' };
/** How far below its ground an islet's underside is outlined (ns-terrain draws an islet's rock about
 * so deep). */
const UNDERSIDE = 1.3;

/**
 * The cells of a reach sheet's mask (reach.js) that hold `value`, as flat quads, a run of them
 * along a row one quad, in the scene's cells: the sheet filled only where its gun fires.
 */
function cellsGeometry(mask, value) {
  const pos = [], idx = [];
  for (let j = 0; j < mask.h; j++) {
    for (let i = 0; i < mask.w;) {
      if (mask.cells[j * mask.w + i] !== value) { i++; continue; }
      let e = i;
      while (e < mask.w && mask.cells[j * mask.w + e] === value) e++;
      const x0 = wx(mask.x0 + i), x1 = wx(mask.x0 + e), z0 = wz(mask.y0 + j), n = pos.length / 3;
      pos.push(x0, 0, z0, x1, 0, z0, x1, 0, z0 + 1, x0, 0, z0 + 1);
      idx.push(n, n + 2, n + 1, n, n + 3, n + 2);
      i = e;
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  return geo;
}

/** A grid of cells fading out from the middle: the level a piece is laid on (tiered islands). */
function levelGrid() {
  const cv = document.createElement('canvas'), n = 15, px = 16, size = n * px;
  cv.width = cv.height = size;
  const g = cv.getContext('2d');
  g.strokeStyle = 'rgba(200,230,255,0.9)';
  g.lineWidth = 1.5;
  for (let i = 0; i <= n; i++) {
    g.beginPath(); g.moveTo(i * px, 0); g.lineTo(i * px, size); g.stroke();
    g.beginPath(); g.moveTo(0, i * px); g.lineTo(size, i * px); g.stroke();
  }
  g.globalCompositeOperation = 'destination-in';
  const fade = g.createRadialGradient(size / 2, size / 2, size * 0.1, size / 2, size / 2, size / 2);
  fade.addColorStop(0, 'rgba(0,0,0,0.75)');
  fade.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = fade;
  g.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

AFRAME.registerComponent('ns-placement', {
  init() {
    this.root = new THREE.Group();
    this.el.setObject3D('overlay', this.root);
    const see = (color, opacity) => new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false, side: THREE.DoubleSide });
    this.ok = see('#6fd08c', 0.45);
    this.bad = see('#ff6b5b', 0.45);
    this.mats = {};
    for (const [k, c] of Object.entries(KIND_COLOR)) this.mats[k] = { line: see(c, 0.85), fill: see(c, k === 'foe' ? 0.1 : 0.07) };
    for (const [l, fury] of Object.entries(ENERGY_LETTERS)) {
      this.mats[`energy:${l}`] = { line: see(FURY_COLOR[fury], 0.45), fill: see(FURY_COLOR[fury], 0.03) };
      this.mats[`energy:${l}:on`] = { line: see(FURY_COLOR[fury], 0.95), fill: see(FURY_COLOR[fury], 0.12) };
    }
    this.endOn = see('#f2c14e', 0.95);
    this.endOff = see('#ffffff', 0.55);
    this.endLift = see('#6fc8ff', 0.95);
    // tiered islands: a faint grid on the level a piece is laid on, round the cursor
    this.grid = new THREE.Mesh(new THREE.PlaneGeometry(15, 15), new THREE.MeshBasicMaterial({ map: levelGrid(), transparent: true, depthWrite: false, side: THREE.DoubleSide }));
    this.grid.rotation.x = -Math.PI / 2;
    this.grid.visible = false;
    // the open ends of the player's bridges while a piece is in hand, the one it snaps to brightest;
    // and on tiered islands the shaft of the lift it will need
    this.marks = [];
    this.markGeo = new THREE.OctahedronGeometry(0.28, 0);
    this.markOn = new THREE.MeshBasicMaterial({ color: '#ffd84a' });
    this.markOff = see('#bfe8ff', 0.8);
    this.shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.12, 1, 8), see('#6fc8ff', 0.55));
    this.shaft.visible = false;
    this.cellGeo = new THREE.BoxGeometry(0.94, 0.12, 0.94);
    this.endGeo = new THREE.BoxGeometry(0.7, 0.2, 0.14);
    this.cells = [];
    this.ends = [];
    this.shapes = new Map(); // key → mesh group, reused while the same shape is shown
    this.arrow = new THREE.Mesh(new THREE.ConeGeometry(0.5, 1.2, 4), new THREE.MeshBasicMaterial({ color: '#ffd27a' }));
    this.selRing = new THREE.Mesh(new THREE.RingGeometry(0.8, 1, 40), see('#f2c14e', 0.9));
    this.hoverRing = new THREE.Mesh(new THREE.RingGeometry(0.85, 1, 40), see('#ffffff', 0.5));
    this.selRing.rotation.x = this.hoverRing.rotation.x = -Math.PI / 2;
    this.root.add(this.arrow, this.selRing, this.hoverRing, this.grid, this.shaft);
    // tiered islands: the underside of the islet a unit laid off a bridge would stand on, seen
    // through the rock
    this.underside = new THREE.Group();
    this.underside.visible = false;
    this.undersideMat = new THREE.MeshBasicMaterial({ color: '#ff3b30', transparent: true, opacity: 0.9, depthTest: false, depthWrite: false, side: THREE.DoubleSide });
    this.root.add(this.underside);
    this.tip = document.getElementById('tip');
    this.showEnemyReach = false;
    // a new battle's rings are its own
    this.el.sceneEl.addEventListener('ns-new-game', () => this.dropShapes());
  },

  /** Every reach shape kept for reuse, let go. */
  dropShapes() {
    for (const g of this.shapes.values()) { this.root.remove(g); g.traverse((o) => o.geometry?.dispose()); }
    this.shapes.clear();
  },

  toggleEnemyReach() {
    this.showEnemyReach = !this.showEnemyReach;
    document.getElementById('rangesToggle')?.classList.toggle('on', this.showEnemyReach);
  },

  cell(i, x, y, ok) {
    let m = this.cells[i];
    if (!m) {
      m = new THREE.Mesh(this.cellGeo, this.ok);
      this.root.add(m);
      this.cells[i] = m;
    }
    m.material = ok ? this.ok : this.bad;
    m.position.set(wx(x + 0.5), placeAt(x + 0.5, y + 0.5) + 0.08, wz(y + 0.5));
    m.visible = true;
  },

  /** A bar across the edge a piece's end joins through, bright where it meets ground or bridge, blue
   * where a lift will join it to another level. */
  end(i, x, y, dir, joins, lift = false) {
    let m = this.ends[i];
    if (!m) {
      m = new THREE.Mesh(this.endGeo, this.endOn);
      this.root.add(m);
      this.ends[i] = m;
    }
    const [dx, dy] = NS.DIRS[dir];
    m.material = lift ? this.endLift : joins ? this.endOn : this.endOff;
    m.position.set(wx(x + 0.5 + dx * 0.5), placeAt(x + 0.5, y + 0.5) + 0.2, wz(y + 0.5 + dy * 0.5));
    m.rotation.y = dx ? Math.PI / 2 : 0;
    m.visible = true;
  },

  /**
   * Markers over the open ends of the player's bridges within 30 cells of `at` (none without it),
   * the one the piece snaps to (`joint`, a bridge's or the island's rim) brightest.
   */
  markEnds(joint, at) {
    let n = 0;
    if (at) {
      for (const j of openEnds()) {
        if (n >= 80) break;
        if ((!j.bridge && j !== joint) || Math.abs(j.x - at.x) > 30 || Math.abs(j.y - at.y) > 30) continue;
        let m = this.marks[n];
        if (!m) {
          m = new THREE.Mesh(this.markGeo, this.markOff);
          this.root.add(m);
          this.marks[n] = m;
        }
        const on = j === joint, now = performance.now();
        m.material = on ? this.markOn : this.markOff;
        m.position.set(wx(j.x), j.h + 0.75 + (on ? Math.sin(now / 160) * 0.12 : 0), wz(j.y));
        m.scale.setScalar(on ? 1.5 : 1);
        m.rotation.y = now / 600;
        m.visible = true;
        n++;
      }
    }
    for (let i = n; i < this.marks.length; i++) this.marks[i].visible = false;
  },

  /**
   * A reach shape on the ground: a translucent fill with a bright edge; with tiered islands at the
   * height of the ground it reaches from (its `at`, or the circle's middle), or at its own (`h`),
   * and a gun's filled only on the cells of its `mask` it fires at.
   */
  shape(shape, tone) {
    const [ax, ay] = shape.at ?? shape.circle ?? shape.poly[0], base = shape.h ?? placeAt(ax, ay);
    const key = `${tone}:${JSON.stringify(shape.circle ?? shape.poly)}:${base}:${shape.mask?.key ?? ''}`;
    let g = this.shapes.get(key);
    if (!g) {
      g = new THREE.Group();
      g.position.y = base;
      const m = this.mats[tone];
      if (shape.circle) {
        const [cx, cy, r] = shape.circle;
        const ring = new THREE.Mesh(new THREE.RingGeometry(Math.max(0, r - 0.12), r, 96), m.line);
        const disc = new THREE.Mesh(new THREE.CircleGeometry(r, 96), m.fill);
        for (const mesh of [ring, disc]) { mesh.rotation.x = -Math.PI / 2; mesh.position.set(wx(cx), mesh === ring ? 0.11 : 0.1, wz(cy)); }
        g.add(ring, disc);
      } else {
        const pts = shape.poly.map(([x, y]) => new THREE.Vector2(wx(x), -wz(y)));
        const fill = new THREE.Mesh(shape.mask ? cellsGeometry(shape.mask, 1) : new THREE.ShapeGeometry(new THREE.Shape(pts)), m.fill);
        if (!shape.mask) fill.rotation.x = -Math.PI / 2;
        fill.position.y = 0.1;
        g.add(fill);
        // the edge, as thin flat strips
        for (let i = 0; i < pts.length; i++) {
          const a = pts[i], b = pts[(i + 1) % pts.length], len = a.distanceTo(b);
          const strip = new THREE.Mesh(new THREE.PlaneGeometry(len, 0.14), m.line);
          strip.rotation.x = -Math.PI / 2;
          strip.rotation.z = Math.atan2(b.y - a.y, b.x - a.x);
          strip.position.set((a.x + b.x) / 2, 0.11, -(a.y + b.y) / 2);
          g.add(strip);
        }
      }
      this.root.add(g);
      this.shapes.set(key, g);
    }
    g.visible = true;
    g.userData.used = true;
  },

  /** The outline of an islet's underside under a footprint (w × h cells at x, y), its ground at
   * height `base`. */
  outlineUnder(x, y, w, h, base) {
    const u = this.underside;
    if (u.userData.size !== `${w}x${h}`) {
      for (const strip of [...u.children]) { u.remove(strip); strip.geometry.dispose(); }
      for (const [len, sx, sz, turn] of [[w, w / 2, 0, 0], [w, w / 2, h, 0], [h, 0, h / 2, 1], [h, w, h / 2, 1]]) {
        const strip = new THREE.Mesh(new THREE.PlaneGeometry(len + 0.16, 0.16), this.undersideMat);
        strip.rotation.set(-Math.PI / 2, 0, turn ? Math.PI / 2 : 0);
        strip.position.set(sx, 0, sz);
        strip.renderOrder = 12;
        u.add(strip);
      }
      u.userData.size = `${w}x${h}`;
    }
    u.position.set(wx(x), base - UNDERSIDE, wz(y));
    u.visible = true;
  },

  tick() {
    if (!G.view) return;
    const game = this.el.sceneEl.systems['ns-game'];
    const tool = G.tool, at = G.hover;
    let cells = 0, ends = 0, tip = '', bad = false, power = null;
    for (const g of this.shapes.values()) g.userData.used = false;
    this.arrow.visible = false;
    // (the guns the fog of war hides are not shown: src/fog.js)
    const enemyGuns = () => [...G.view.entities.values()].filter((e) => e.kind === 'building' && e.owner && G.world.hostile(ME, e.owner) && !e.rising && isGun(defs.get(e.type)) && seenEntity(G.world, e));
    let showEnemies = this.showEnemyReach;
    // tiered islands: the level a piece or a building in hand would be laid on (only the enemy's
    // sheets there show), every cliff's shadow while a piece or a gun is in hand, and the dead
    // ground of the gun being laid or selected (ns-shadow)
    let onLevel = null, band = false;
    const dead = [];
    this.grid.visible = false;
    this.shaft.visible = false;
    this.underside.visible = false;
    if (tool.kind !== 'piece' || !at) this.markEnds(null, null);

    if (at && tool.kind === 'piece') {
      const piece = G.world.players.get(ME).hand[tool.hand];
      if (piece) {
        // snapped onto the open end nearest the pointer (snap.js), else where the pointer is
        const snap = snapPiece(G.ray), px = snap?.x ?? at.x, py = snap?.y ?? at.y, rot = snap?.rot ?? G.rot;
        const err = G.view.canDropPiece({ player: ME, hand: tool.hand, x: px, y: py, rot });
        for (const [dx, dy] of NS.rotatePiece(NS.PIECES[piece.piece], rot)) this.cell(cells++, px + dx, py + dy, !err);
        let lifts = 0;
        for (const [cx, cy, dir] of NS.pieceEnds(piece.piece, rot)) {
          const [dx, dy] = NS.DIRS[dir], nx = px + cx + dx, ny = py + cy + dy, inside = nx >= 0 && ny >= 0 && nx < WORLD && ny < WORLD;
          const t = inside ? G.view.terrain[ny * WORLD + nx] : 0, joins = t >= 1 && t <= 4;
          // on tiered islands an end that meets another level gets a lift
          const lift = joins && HEIGHTS.on && G.view.level[ny * WORLD + nx] !== HEIGHTS.active;
          if (lift) lifts++;
          this.end(ends++, px + cx, py + cy, dir, joins, lift);
        }
        const j = snap?.joint, high = HEIGHTS.active * TIER;
        this.markEnds(j ?? null, { x: px, y: py });
        if (j && HEIGHTS.on && j.h !== high) {
          this.shaft.visible = true;
          this.shaft.position.set(wx(j.x), (j.h + high) / 2 + 0.6, wz(j.y));
          this.shaft.scale.set(1, Math.abs(j.h - high) + 1.2, 1);
        }
        const level = HEIGHTS.on ? ` on the ${LEVEL_NAMES[HEIGHTS.active].toLowerCase()} level (Q ▼ E ▲)` : '';
        const by = j && HEIGHTS.on && j.h !== high ? ` on the ${LEVEL_NAMES[j.h / TIER].toLowerCase()} level, by a lift` : '';
        const joined = j ? ` · joins the ${j.bridge ? 'bridge end' : 'island'}${by}` : ' · point at a bridge end (marked) to join it';
        tip = err ? errorText(err) : `Click to lay${level}${joined} · R to rotate`;
        if (lifts && !err && !j) tip += ' · a lift joins each blue end to its level';
        if (HEIGHTS.on) {
          this.grid.visible = true;
          this.grid.position.set(wx(px + 0.5), high + 0.02, wz(py + 0.5));
        }
        bad = !!err;
        showEnemies = true;
        if (HEIGHTS.on) { onLevel = HEIGHTS.active; band = true; }
      }
    } else if (at && tool.kind === 'build') {
      const def = defs.get(tool.type), a = NS.anchorFor(def, at.x, at.y), aims = NS.hasFacing(def);
      const err = G.view.canBuild({ player: ME, type: def.id, ...a, ...(aims ? { facing: G.facing } : {}) });
      for (let i = 0; i < def.footX * def.footY; i++) this.cell(cells++, a.x + (i % def.footX), a.y + Math.floor(i / def.footX), !err);
      for (const s of reachOf(def, a.x, a.y, G.facing)) {
        this.shape(s, s.kind === 'energy' ? `energy:${sourceOf({ kind: 'building', type: def.id, owner: ME })?.letter ?? 's'}:on` : 'mine');
        if (s.mask) dead.push(s.mask);
      }
      // off a bridge's end it would stand on an islet of its own, one body with it: open to fire
      // from below
      const site = { kind: 'building', type: def.id, x: a.x, y: a.y, fx: def.footX, fy: def.footY };
      const islet = HEIGHTS.on && G.view.terrain[a.y * WORLD + a.x] === 0;
      if (HEIGHTS.on) {
        onLevel = NS.levelOf(G.world, site);
        band = firesShells(def);
        if (islet && !err) this.outlineUnder(a.x, a.y, def.footX, def.footY, onLevel * TIER);
      }
      power = energyAt(def, a.x, a.y);
      if (power.need.length) {
        // every ring of Energy the player has, in its Fury's colour; bright where it counts here
        const counts = new Set(power.sources.filter((src) => src.used).map((src) => src.b.id));
        for (const b of G.view.entities.values()) {
          if (b.kind !== 'building' || b.rising > 0 || !b.owner || G.view.hostile(ME, b.owner)) continue;
          const src = sourceOf(b);
          if (src) this.shape({ circle: [b.x + b.fx / 2, b.y + b.fy / 2, G.view.energyRange] }, `energy:${src.letter}${counts.has(b.id) ? ':on' : ''}`);
        }
      }
      if (aims) {
        const [dx, dy] = NS.DIRS[G.facing], cx = wx(a.x + def.footX / 2), cz = wz(a.y + def.footY / 2);
        this.arrow.visible = true;
        this.arrow.position.set(cx + dx * (def.footX / 2 + 1.2), placeAt(a.x + 0.5, a.y + 0.5) + 0.6, cz + dy * (def.footY / 2 + 1.2));
        this.arrow.rotation.set(dy * Math.PI / 2, 0, -dx * Math.PI / 2);
      }
      tip = err === 'no energy' ? energyTip(power)
        : err ? errorText(err)
          : `Click to build ${def.name} (${def.cost})${aims ? ` · ${facingText(def, G.facing)} · R to turn` : ''}${power.need.length ? ` · ${energyTip(power)}` : ''}`;
      if (islet && !err) tip += ' · one body with its islet: it can be hit from below';
      bad = !!err;
      showEnemies = true;
    }

    // the selected gun's reach, and the one under the cursor
    const hov = tool.kind === 'select' ? G.hoverPick ?? (at ? seenAt(G.world, at.x, at.y) : null) : null;
    const sel = G.selected !== null ? G.view.entities.get(G.selected) : null;
    for (const e of [sel, hov]) {
      // a Temple's or Generator's ring of Energy, in its Fury's colour
      const src = e?.kind === 'building' && !e.rising && tool.kind === 'select' ? sourceOf(e) : null;
      if (src) this.shape({ circle: [e.x + e.fx / 2, e.y + e.fy / 2, G.view.energyRange] }, `energy:${src.letter}:on`);
      if (e?.kind !== 'building' || !isGun(defs.get(e.type)) || e.rising) continue;
      for (const s of reachOfBuilding(e)) {
        if (s.kind === 'energy') continue;
        this.shape(s, e.owner === ME ? 'mine' : 'foe');
        if (s.mask && e === sel) dead.push(s.mask);
      }
    }
    if (showEnemies) {
      for (const b of enemyGuns()) {
        for (const s of reachOfBuilding(b)) if (s.kind !== 'energy' && (onLevel === null || s.level === undefined || s.level === onLevel)) this.shape(s, 'foe');
      }
    }
    this.shadow ??= this.el.sceneEl.querySelector('[ns-shadow]')?.components['ns-shadow'];
    this.shadow?.show(band, dead);

    for (let i = cells; i < this.cells.length; i++) this.cells[i].visible = false;
    for (let i = ends; i < this.ends.length; i++) this.ends[i].visible = false;
    for (const [key, g] of this.shapes) {
      if (g.userData.used) continue;
      g.visible = false;
      if (this.shapes.size > 200) { this.root.remove(g); g.traverse((o) => o.geometry?.dispose()); this.shapes.delete(key); }
    }

    // rings under the selected thing and the one under the cursor
    const units = game.units();
    const ringUnder = (mesh, id, pulse) => {
      // a unit added this frame has its component but is not set up yet: no ring until it is
      const unit = id === null || id === undefined ? null : units?.byId.get(id)?.components['ns-unit'];
      mesh.visible = !!unit?.rep;
      if (!unit?.rep) return;
      // an Aerial Transport's ring is as wide as the ship above it
      const el = unit.el, foot = unit.rep.foot, r = foot ? Math.max(...foot) * 0.62 : unit.rep.span ? Math.max(1.6, unit.rep.span * 1.05) : 0.72;
      const p = el.object3D.position;
      mesh.position.set(p.x, groundAt(p.x + origin.x, p.z + origin.z) + 0.12, p.z);
      mesh.scale.setScalar(r * (pulse ? 1 + Math.sin(performance.now() / 200) * 0.04 : 1));
    };
    ringUnder(this.selRing, G.selected, true);
    // a ring under each of several carriers selected together
    const group = G.group.length > 1 ? G.group.slice(1) : [];
    this.groupRings ??= [];
    group.forEach((id, i) => {
      if (!this.groupRings[i]) {
        this.groupRings[i] = new THREE.Mesh(this.selRing.geometry, this.selRing.material);
        this.groupRings[i].rotation.x = -Math.PI / 2;
        this.root.add(this.groupRings[i]);
      }
      ringUnder(this.groupRings[i], id, true);
    });
    for (let i = group.length; i < this.groupRings.length; i++) this.groupRings[i].visible = false;
    ringUnder(this.hoverRing, hov && hov.id !== G.selected ? hov.id : null, false);
    if (hov) tip = game.hud.describe(hov);
    // the tabletop panel shows it too, where there is no mouse
    this.tipText = tip || '';
    this.tipBad = bad;
    if (tip && G.mouse) {
      this.tip.textContent = tip;
      this.tip.className = bad ? 'bad' : '';
      this.tip.style.display = 'block';
      this.tip.style.left = `${G.mouse.x + 16}px`;
      this.tip.style.top = `${G.mouse.y + 14}px`;
    } else this.tip.style.display = 'none';
  },
});
