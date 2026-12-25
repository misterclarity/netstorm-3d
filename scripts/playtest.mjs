/**
 * Plays the built page in headless Chromium and fails on any error.
 *
 *   npm run build && npm run playtest
 *
 * Nothing is fetched from the network: A-Frame comes from node_modules and netstorm-web's sprites,
 * sounds and music from the submodule, answered in place of the CDN and GitHub. Each scenario drives
 * the game through the same functions the clicks use (window.NS3D); the debug staging of the
 * endgame (cannons, an Altar, a downed Priest) only saves the minutes of a real battle.
 */
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';

const PUBLIC = resolve('vendor/netstorm-web/packages/client/public');
const AFRAME = resolve('node_modules/aframe/dist/aframe-v1.8.0.min.js');
const only = process.argv[2];

if (!existsSync('dist/index.html')) {
  console.error('dist/index.html is missing: run `npm run build` first.');
  process.exit(1);
}

const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  const file = { '/': 'index.html', '/index.html': 'index.html', '/version.json': 'version.json' }[path];
  if (!file || !existsSync(`dist/${file}`)) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': file.endsWith('.json') ? 'application/json' : 'text/html' }).end(readFileSync(`dist/${file}`));
}).listen(0);
const url = `http://localhost:${server.address().port}/`;

// CHROMIUM=/path/to/chrome plays in that browser instead of the one Playwright installed; launched
// when a scenario first opens a page (the runner of several at once, below, needs none of its own)
let browser = null;
const launchBrowser = async () => (browser ??= await chromium.launch({
  executablePath: process.env.CHROMIUM || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'],
}));

const pages = [];

async function open(viewport = { width: 1000, height: 640 }) {
  const page = await (await launchBrowser()).newPage({ viewport });
  pages.push(page);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && m.text().includes('[netstorm-3d]')) errors.push(m.text()); });
  // (what WebGL refuses to draw is left out of the picture, and only the console says so, call by call)
  page.on('console', (m) => { if (/GL_INVALID/.test(m.text()) && !errors.some((e) => /GL_INVALID/.test(e))) errors.push(m.text()); });
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.includes('cdn.jsdelivr.net/npm/aframe@')) return route.fulfill({ path: AFRAME, contentType: 'application/javascript' });
    if (u.includes('raw.githubusercontent.com/')) {
      const rel = u.split('/packages/client/public/')[1] ?? '';
      const file = resolve(PUBLIC, rel);
      if (!rel || !file.startsWith(PUBLIC) || !existsSync(file)) return route.fulfill({ status: 404 });
      return route.fulfill({ path: file, contentType: rel.endsWith('.mp3') ? 'audio/mpeg' : 'image/png', headers: { 'access-control-allow-origin': '*' } });
    }
    if (u.startsWith(url) || u.startsWith('blob:') || u.startsWith('data:')) return route.continue();
    return route.abort();
  });
  await page.goto(url);
  await page.waitForFunction(() => window.NS3D?.G.world && document.querySelector('#modal button.main'), null, { timeout: 60000 });
  return { page, errors };
}

/** From the main menu into the mission, past its briefing. */
async function startMission(page) {
  await page.click('[data-start="mission"]');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent === 'The War Begins!');
  await page.click('#modal button.main');
}

/** Run n ticks at once, the computer's moves worked out in place. */
const fastForward = (page, n) => page.evaluate((ticks) => {
  const { G, stepWorld, flushPendingAi } = window.NS3D;
  G.worker?.terminate();
  G.worker = null;
  for (let i = 0; i < ticks; i++) if (!stepWorld()) { flushPendingAi(); stepWorld(); }
  return G.world.tick;
}, n);

/** Wait until the camera has stopped gliding, so that a point aimed at stays where it was (the
 * rig knows: comparing its position between polls fails where no frame was drawn in between). */
const cameraStill = (page) => page.waitForFunction(() => !document.getElementById('camera').components['orbit-rig'].moving(),
  null, { polling: 200, timeout: 30000 });

/**
 * The sun's shadow map comes from a cache (src/shadow-cache.js), and must be the one three.js would
 * draw: the battle goes on for a few frames, `times` over, and each time the map is compared texel for
 * texel with one drawn in full by three.js itself. `meddle` (a function of the page, of the cache and
 * the time round) may change something first. And all the ground there is lies in the sun's box, the
 * islands' rock with it, so that no island goes without shadows.
 */
async function shadowsTrue(page, where, { times = 4, frames = 4, meddle = null } = {}) {
  const got = await page.evaluate(([rounds, steps, fn]) => {
    const THREE = AFRAME.THREE, scene = document.querySelector('a-scene'), { renderer } = scene, gl = renderer.getContext(), sm = renderer.shadowMap;
    const cache = scene.systems['ns-game'].shadows, sun = document.getElementById('sun').getObject3D('light'), change = fn && (0, eval)(`(${fn})`);
    // a whole frame, in a picture of one pixel (the shadow map is drawn first, as large as ever)
    const viewport = renderer.getViewport(new THREE.Vector4());
    const frame = () => { sm.needsUpdate = true; renderer.setViewport(0, 0, 1, 1); renderer.render(scene.object3D, scene.camera); renderer.setViewport(viewport); };
    const inFull = (target) => {
      const { map } = sun.shadow, { render } = sm;
      sun.shadow.map = target;
      sm.render = cache.plain;
      frame();
      sm.render = render;
      sun.shadow.map = map;
    };
    // the depths of the two maps side by side: a picture of what differs, TILE × TILE texels to a pixel
    // (both copied first: a shadow map answers only whether something is nearer, not how near)
    const TILE = 64, depths = (w, h, shadows = false) => {
      const t = new THREE.WebGLRenderTarget(w, h, { format: THREE.RedFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
      t.depthTexture = new THREE.DepthTexture(w, h, THREE.UnsignedShortType);
      if (shadows) t.depthTexture.compareFunction = THREE.LessEqualCompare;
      renderer.initRenderTarget(t);
      return t;
    };
    const { state, properties } = renderer, copy = (from, to) => {
      state.bindFramebuffer(gl.READ_FRAMEBUFFER, properties.get(from).__webglFramebuffer);
      state.bindFramebuffer(gl.DRAW_FRAMEBUFFER, properties.get(to).__webglFramebuffer);
      gl.blitFramebuffer(0, 0, from.width, from.height, 0, 0, from.width, from.height, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
      state.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      state.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    };
    const wide = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    const differ = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3, depthTest: false, depthWrite: false, uniforms: { a: { value: null }, b: { value: null } },
      vertexShader: 'in vec3 position; void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: `precision highp float; precision highp sampler2D; uniform sampler2D a, b; out vec4 count;
        void main() {
          int wrong = 0, drawn = 0;
          for (int i = 0; i < ${TILE * TILE}; i++) {
            ivec2 p = ivec2(gl_FragCoord.xy) * ${TILE} + ivec2(i % ${TILE}, i / ${TILE});
            if (any(greaterThanEqual(p, textureSize(a, 0)))) continue;
            float x = texelFetch(a, p, 0).r, y = texelFetch(b, p, 0).r;
            if (x != y) wrong++;
            if (y < 1.0) drawn++;
          }
          count = vec4(wrong & 255, wrong >> 8, drawn & 255, drawn >> 8) / 255.0;
        }`,
    });
    const plane = new THREE.Mesh(wide, differ), sheet = new THREE.Scene().add(plane), eye = new THREE.Camera();
    plane.frustumCulled = false;
    let mine = null, theirs = null, full = null, tally = null;
    const compare = () => {
      const { width: w, height: h } = cache.map;
      if (mine?.width !== w || mine.height !== h) {
        for (const t of [mine, theirs, full, tally]) t?.dispose();
        mine = depths(w, h);
        theirs = depths(w, h);
        full = depths(w, h, true);
        tally = new THREE.WebGLRenderTarget(Math.ceil(w / TILE), Math.ceil(h / TILE));
      }
      copy(cache.map, mine);
      inFull(full);
      copy(full, theirs);
      differ.uniforms.a.value = mine.depthTexture;
      differ.uniforms.b.value = theirs.depthTexture;
      renderer.setRenderTarget(tally);
      renderer.render(sheet, eye);
      const px = new Uint8Array(tally.width * tally.height * 4);
      renderer.readRenderTargetPixels(tally, 0, 0, tally.width, tally.height, px);
      renderer.setRenderTarget(null);
      let wrong = 0, drawn = 0;
      for (let i = 0; i < px.length; i += 4) { wrong += px[i] + px[i + 1] * 256; drawn += px[i + 2] + px[i + 3] * 256; }
      return { wrong, drawn: drawn / w / h };
    };
    const out = { wrong: [], drawn: 0, map: '', kept: 0, loose: 0, outside: 0, most: 0 };
    for (let n = 0; n < rounds; n++) {
      change?.(cache, n);
      for (let i = 0; i < steps; i++) { scene.tick(scene.time, 33); frame(); }
      const is = compare();
      if (is.wrong) out.wrong.push(`${is.wrong} texels the ${n + 1}. time`);
      out.drawn = is.drawn;
      out.kept = Math.max(out.kept, cache.stats.kept);
      out.loose = cache.stats.loose;
    }
    for (const t of [mine, theirs, full, tally]) t.dispose();
    differ.dispose();
    wide.dispose();
    out.map = `${cache.map.width}x${cache.map.height}`;
    // every corner of the islands' rock and of a city, and the four of each cell of ground or bridge, on the map
    const { G, groundAt, wx, wz } = window.NS3D, cam = sun.shadow.camera, at = new THREE.Vector3();
    const see = (matrix) => { at.applyMatrix4(matrix).project(cam); const far = Math.max(Math.abs(at.x), Math.abs(at.y), Math.abs(at.z)); out.most = Math.max(out.most, far); if (!(far < 1)) out.outside++; };
    for (const id of ['terrain', 'city']) document.getElementById(id)?.object3D.traverse((o) => {
      if (!o.isMesh || o.isInstancedMesh || !(o.castShadow || o.receiveShadow)) return;
      const p = o.geometry.attributes.position;
      for (let i = 0; i < p.count; i++) { at.fromBufferAttribute(p, i); see(o.matrixWorld); }
    });
    const world = document.getElementById('world').object3D.matrixWorld;
    for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) if (G.view.terrain[y * 256 + x]) for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      at.set(wx(x + dx), groundAt(x + 0.5, y + 0.5), wz(y + dy));
      see(world);
    }
    // the page's own frame again: the picture above was of one pixel
    sm.needsUpdate = true;
    return out;
  }, [times, frames, meddle && meddle.toString()]);
  if (got.wrong.length) throw new Error(`the shadow map from the cache is not the one drawn in full (${where}): ${JSON.stringify(got)}`);
  if (got.outside) throw new Error(`${got.outside} corners of the ground lie outside the sun's shadow box (${where}): ${JSON.stringify(got)}`);
  // (a map with nothing on it would pass the comparison)
  if (!(got.drawn > 0.02)) throw new Error(`hardly anything on the shadow map (${where}): ${JSON.stringify(got)}`);
  return got;
}

/** The graphics card drops the page, as it may when its tab is put away, and takes it back: a few frames are drawn anew. */
async function dropGraphics(page) {
  await page.evaluate(() => { document.querySelector('a-scene').renderer.forceContextLoss(); });
  await page.waitForTimeout(500);
  await page.evaluate(() => { document.querySelector('a-scene').renderer.forceContextRestore(); });
  await page.waitForFunction(() => { const { renderer } = document.querySelector('a-scene'); return !renderer.getContext().isContextLost() && renderer.info.render.frame > 2; }, null, { timeout: 30000 });
}

/**
 * On a table the islands' shadows fall on what is under them: in AR on the real one, else on the
 * paving round it too. The top of something nine cells tall on every cell of the ground, followed down
 * the sun's rays to there, must lie in the sun's shadow box, at each of the `zooms`.
 */
async function shadowsReach(page, where, zooms = [1]) {
  for (const zoom of zooms) {
    const got = await page.evaluate((closer) => {
      const scene = document.querySelector('a-scene'), xr = scene.systems['ns-xr'], { Vector3 } = AFRAME.THREE, { G, wx, wz, groundAt } = window.NS3D;
      const cam = document.getElementById('sun').getObject3D('light').shadow.camera, world = document.getElementById('world').object3D, p = new Vector3(), was = xr.zoom;
      xr.zoom = closer;
      xr.layout();
      scene.renderer.shadowMap.needsUpdate = true;
      scene.renderer.render(scene.object3D, scene.camera);
      const { catcher, floor } = xr.scenery, under = (catcher.visible ? catcher : floor).getWorldPosition(new Vector3()).y, along = cam.getWorldDirection(new Vector3());
      const out = { zoom: closer, shadows: 0, lost: 0, most: 0 };
      for (let i = 0; i < 256 * 256; i++) if (G.view.terrain[i]) {
        const x = i % 256 + 0.5, y = Math.floor(i / 256) + 0.5;
        p.set(wx(x), groundAt(x, y) + 9, wz(y)).applyMatrix4(world.matrixWorld);
        p.addScaledVector(along, (under - p.y) / along.y).project(cam);
        const far = Math.max(Math.abs(p.x), Math.abs(p.y), Math.abs(p.z));
        out.shadows++;
        out.most = Math.max(out.most, far);
        if (!(far < 1)) out.lost++;
      }
      xr.zoom = was;
      xr.layout();
      return out;
    }, zoom);
    if (!got.shadows || got.lost) throw new Error(`the shadows under the islands end short (${where}): ${JSON.stringify(got)}`);
  }
}

const SCENARIOS = {
  /** The opening: a Workshop (with the cursor resting on its new site), a Golem sent to a geyser,
   * the Sun Cannon in a production slot, a bridge piece. */
  async opening() {
    const { page, errors } = await open();
    await startMission(page);
    await page.waitForTimeout(1500);
    const objectives = () => page.evaluate(() => [...document.querySelectorAll('#goalList > li')].map((li) => `${li.className}:${li.firstChild.textContent.trim()}`));
    const before = await objectives();
    if (before.length !== 6 || before[0] !== 'now:Build a Sun Workshop') throw new Error(`the mission's objectives: ${before.join(' | ')}`);
    await page.evaluate(() => {
      const { G, game, NS } = window.NS3D, v = G.view, t = G.world.templeOf(1);
      const spot = (type) => {
        for (let y = t.y - 14; y < t.y + 18; y++) for (let x = t.x - 14; x < t.x + 22; x++) {
          const a = NS.anchorFor(G.world.def(type), x, y);
          if (!v.canBuild({ player: 1, type, ...a })) return [x, y];
        }
        throw new Error(`no place for ${type}`);
      };
      const shop = spot('sunfactory');
      game.setTool({ kind: 'build', type: 'sunfactory' });
      game.primary(...shop);
      G.hover = { x: shop[0], y: shop[1] }; // the cursor rests on the new site
      G.mouse = { x: 400, y: 300 };
      game.setTool({ kind: 'build', type: 'sunwalker' });
      game.primary(...spot('sunwalker'));
    });
    await page.waitForTimeout(1500);
    await fastForward(page, 150);
    await page.waitForTimeout(800);
    const laid = await page.evaluate(() => {
      const { G, game, submit } = window.NS3D;
      const mine = (f) => [...G.view.entities.values()].find((e) => e.owner === 1 && f(e));
      const shop = mine((e) => e.type === 'sunfactory'), golem = mine((e) => e.kind === 'transport');
      if (!shop || shop.rising > 0 || !golem) throw new Error('no finished Workshop or no Golem');
      submit({ t: 'produce', workshop: shop.id, type: 'suncannon' });
      const geyser = [...G.view.entities.values()].filter((e) => e.kind === 'geyser')
        .sort((a, b) => Math.hypot(a.x - golem.x, a.y - golem.y) - Math.hypot(b.x - golem.x, b.y - golem.y))[0];
      G.selected = golem.id;
      game.primary(geyser.x, geyser.y);
      for (let y = 90; y < 140; y++) for (let x = 60; x < 130; x++) for (let rot = 0; rot < 4; rot++) {
        if (!G.view.canDropPiece({ player: 1, hand: 0, x, y, rot })) {
          G.rot = rot;
          game.setTool({ kind: 'piece', hand: 0 });
          game.primary(x, y);
          return true;
        }
      }
      return false;
    });
    if (!laid) throw new Error('no bridge piece could be laid');
    await fastForward(page, 300);
    await page.waitForTimeout(1500);
    const after = await objectives();
    if (!after[0].startsWith('done:') || !after[1].startsWith('done:') || !after.some((o) => o.startsWith('now:'))) throw new Error(`the mission's objectives, ticked: ${after.join(' | ')}`);
    const state = await page.evaluate(() => {
      const { G } = window.NS3D, all = [...G.view.entities.values()];
      return {
        golem: all.find((e) => e.kind === 'transport' && e.owner === 1)?.goal,
        slots: all.find((e) => e.type === 'sunfactory')?.slots ?? [],
        units: document.querySelectorAll('[ns-unit]').length,
      };
    });
    if (state.golem !== 'collect' && state.golem !== 'home') throw new Error(`the Golem is ${state.golem}, not collecting`);
    if (!state.slots.includes('suncannon')) throw new Error('the Sun Cannon is not in production');
    if (state.units < 30) throw new Error(`only ${state.units} units in the scene`);
    return errors;
  },

  /** The endgame, staged: the enemy Priest down beside an Altar, a Golem captures him, your Priest
   * performs the sacrifice, the mission is won. */
  async endgame() {
    const { page, errors } = await open({ width: 800, height: 500 });
    await startMission(page);
    await fastForward(page, 30);
    await page.evaluate(() => {
      const { G } = window.NS3D, w = G.world, foe = w.priestOf(2), t = w.templeOf(1);
      const free = (x0, y0, fw, fh) => {
        for (let y = y0; y < y0 + fh; y++) for (let x = x0; x < x0 + fw; x++) {
          const i = w.at(x, y);
          if (w.terrain[i] !== 1 || w.occupant[i] || w.priestAt(x, y)) return false;
        }
        return true;
      };
      const near = (cx, cy, fw, fh) => {
        for (let r = 1; r < 40; r++) for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) if (free(x, y, fw, fh)) return [x, y];
        throw new Error('no free ground');
      };
      const a = near(t.x + 4, t.y - 10, 7, 7);
      w.spawnBuilding('altar', 1, a[0], a[1], 0).rising = 0;
      const p = near(a[0] + 14, a[1] + 3, 1, 1);
      Object.assign(foe, { x: p[0], y: p[1], path: [], goal: 'idle', hp: Math.floor(foe.hpMax * 0.4), state: 'down' });
      const g = near(p[0], p[1] + 1, 1, 1);
      const golem = w.spawnTransport('sunwalker', 1, g[0], g[1]);
      G.selected = golem.id;
    });
    await page.waitForTimeout(500);
    await page.evaluate(() => { const { G, game } = window.NS3D, f = G.world.priestOf(2); game.primary(f.x, f.y); });
    let sent = false, early = null;
    for (let i = 0; i < 40; i++) {
      await fastForward(page, 60);
      const s = await page.evaluate(() => {
        const { G, game } = window.NS3D;
        game.handleEvents();
        return { state: G.world.priestOf(2)?.state, ended: G.ended, holding: performance.now() < G.holdEnd };
      });
      // the moment the Sacrifice is complete the battle is not over yet on screen: it is heard out
      if (sent && s.state !== 'chained' && early === null) early = { ended: s.ended, holding: s.holding };
      if (s.state === 'chained' && !sent) {
        sent = true;
        await page.evaluate(() => {
          const { G, game } = window.NS3D;
          G.selected = G.world.priestOf(1).id;
          const altar = [...G.view.entities.values()].find((e) => e.type === 'altar' && e.owner === 1);
          game.primary(altar.x + 3, altar.y + 3);
        });
      }
      if (s.ended || early) break;
    }
    if (!early) throw new Error('the Sacrifice was not completed');
    if (early.ended || !early.holding) throw new Error(`the battle ended without waiting for the Sacrifice to be heard out: ${JSON.stringify(early)}`);
    await page.waitForFunction(() => window.NS3D.G.ended, null, { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(500);
    const title = await page.evaluate(() => document.querySelector('#modal h2')?.textContent);
    if (title !== 'Victory!') throw new Error(`the mission ended with "${title}", not Victory`);
    return errors;
  },
};

/**
 * A downed enemy Priest taken by a Golem before any Altar stands: the Golem picks him up and
 * holds him, he stays a captive, and once an Altar is built "Carry to the Altar" chains him there.
 */
SCENARIOS.captive = async () => {
  const { page, errors } = await open({ width: 1000, height: 640 });
  await startMission(page);
  const golem = await page.evaluate(() => {
    const { G, game } = window.NS3D, w = G.world, foe = w.priestOf(2), t = w.templeOf(1);
    const toasts = [], show = game.hud.toast.bind(game.hud);
    window.toasts = toasts;
    game.hud.toast = (text, kind) => { toasts.push(text); show(text, kind); };
    if ([...w.entities.values()].some((e) => e.type === 'altar' && e.owner === 1)) throw new Error('the player has an Altar at the start');
    const free = (x, y) => w.terrain[w.at(x, y)] === 1 && !w.occupant[w.at(x, y)] && !w.priestAt(x, y);
    const near = (cx, cy) => {
      for (let r = 1; r < 40; r++) for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) if (free(x, y)) return [x, y];
      throw new Error('no free ground');
    };
    const p = near(t.x + 12, t.y + 2);
    Object.assign(foe, { x: p[0], y: p[1], path: [], goal: 'idle', hp: Math.floor(foe.hpMax * 0.2), state: 'down' });
    const g = near(p[0] - 3, p[1]);
    const carrier = w.spawnTransport('sunwalker', 1, g[0], g[1]);
    G.selected = carrier.id;
    game.primary(foe.x, foe.y);
    return carrier.id;
  });
  let held = null;
  for (let i = 0; i < 20 && !held; i++) {
    await fastForward(page, 30);
    held = await page.evaluate((id) => {
      const { G } = window.NS3D, foe = G.world.priestOf(2), t = G.world.entities.get(id);
      return foe.state === 'carried' ? { by: foe.carriedBy, goal: t.goal, carrying: t.carrying === foe.id } : null;
    }, golem);
  }
  if (!held) throw new Error(`the Golem did not pick up the downed Priest without an Altar: ${await page.evaluate(() => window.toasts.join(' / '))}`);
  if (held.by !== golem || !held.carrying || held.goal !== 'idle') throw new Error(`the Golem does not hold the captive: ${JSON.stringify(held)}`);
  await fastForward(page, 900);
  const still = await page.evaluate(() => window.NS3D.G.world.priestOf(2).state);
  if (still !== 'carried') throw new Error(`the captive did not stay held: ${still}`);
  await page.evaluate(() => {
    const { G } = window.NS3D, w = G.world, t = w.templeOf(1);
    const free = (x0, y0) => {
      for (let y = y0; y < y0 + 7; y++) for (let x = x0; x < x0 + 7; x++) if (w.terrain[w.at(x, y)] !== 1 || w.occupant[w.at(x, y)] || w.priestAt(x, y)) return false;
      return true;
    };
    let a = null;
    for (let r = 1; r < 40 && !a; r++) for (let y = t.y - 10 - r; y <= t.y - 10 + r && !a; y++) for (let x = t.x + 4 - r; x <= t.x + 4 + r && !a; x++) if (free(x, y)) a = [x, y];
    w.spawnBuilding('altar', 1, a[0], a[1], 0).rising = 0;
  });
  await page.waitForSelector('[data-sel="toAltar"]:not([disabled])', { timeout: 10000 });
  await page.click('[data-sel="toAltar"]');
  let chained = false;
  for (let i = 0; i < 30 && !chained; i++) {
    await fastForward(page, 60);
    chained = await page.evaluate(() => window.NS3D.G.world.priestOf(2).state === 'chained');
  }
  if (!chained) throw new Error(`"Carry to the Altar" did not chain the captive: ${await page.evaluate(() => window.toasts.join(' / '))}`);
  return errors;
};

/**
 * An Air Ship clicked by its body, high above its cell, is selected; a click on ground of the
 * player's island then sends it there, where it lands.
 */
SCENARIOS.airship = async () => {
  const { page, errors } = await open({ width: 1000, height: 640 });
  await page.selectOption('#skTheme', 'wind');
  await page.fill('#skSeed', '3');
  await page.click('[data-start="skirmish"]');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent === 'Skirmish', null, { timeout: 20000 });
  await page.click('#modal button.main');
  const ship = await page.evaluate(() => {
    const { G } = window.NS3D, w = G.world, t = w.templeOf(1);
    const free = (x, y) => w.walkable(1, x, y) && w.terrain[w.at(x, y)] === 1 && !w.occupant[w.at(x, y)] && !w.priestAt(x, y);
    const near = (cx, cy) => {
      for (let r = 1; r < 30; r++) for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) if (free(x, y)) return [x, y];
      throw new Error('no free ground');
    };
    const at = near(t.x + t.fx + 3, t.y + t.fy + 2);
    const s = w.spawnTransport('windballoon', 1, at[0], at[1]);
    // somewhere else on the island, a few cells off
    let to = null;
    for (let r = 5; r < 14 && !to; r++) for (const [dx, dy] of [[r, 0], [-r, 0], [0, r], [0, -r]]) if (!to && free(at[0] + dx, at[1] + dy)) to = [at[0] + dx, at[1] + dy];
    G.paused = true; // the battle waits while the clicks are aimed
    return { id: s.id, at, to };
  });
  if (!ship.to) throw new Error('no ground to send the Air Ship to');
  // its entity is made on a coming frame, and drawn on the one after; the camera glides to its
  // first view, and the clicks are aimed once it stands still
  await page.waitForFunction((id) => !!window.NS3D.game.units()?.byId.get(id)?.components['ns-unit']?.rep, ship.id, { timeout: 15000 });
  await cameraStill(page);
  const screen = (aim) => page.evaluate(({ what, unit }) => {
    const { wx, wz } = window.NS3D, T = AFRAME.THREE, scene = document.querySelector('a-scene');
    const r = scene.canvas.getBoundingClientRect();
    let p;
    if (what === 'body') {
      // the middle of the ship's body: the top quarter of the unit, far above its cell
      const box = new T.Box3().setFromObject(window.NS3D.game.units().byId.get(unit.id).object3D);
      p = new T.Vector3((box.min.x + box.max.x) / 2, box.max.y - (box.max.y - box.min.y) * 0.3, (box.min.z + box.max.z) / 2);
    } else p = document.getElementById('world').object3D.localToWorld(new T.Vector3(wx(unit.to[0] + 0.5), 0, wz(unit.to[1] + 0.5)));
    const v = p.clone().project(scene.camera);
    return { x: r.left + (v.x + 1) / 2 * r.width, y: r.top + (1 - v.y) / 2 * r.height };
  }, { what: aim, unit: ship });
  const body = await screen('body');
  await page.mouse.click(body.x, body.y);
  const selected = await page.evaluate(() => window.NS3D.G.selected);
  if (selected !== ship.id) throw new Error(`a click on the Air Ship's body did not select it (selected ${selected})`);
  const ground = await screen('ground');
  await page.mouse.click(ground.x, ground.y);
  await page.evaluate(() => { window.NS3D.G.paused = false; });
  let landed = null;
  for (let i = 0; i < 20 && !landed; i++) {
    await fastForward(page, 30);
    landed = await page.evaluate(({ id, to }) => {
      const s = window.NS3D.G.world.entities.get(id);
      return s && s.x === to[0] && s.y === to[1] && !s.path.length && !s.aloft && !s.climbing ? { x: s.x, y: s.y } : null;
    }, ship);
  }
  if (!landed) {
    const s = await page.evaluate((id) => { const e = window.NS3D.G.world.entities.get(id); return e && { x: e.x, y: e.y, goal: e.goal, path: e.path.length, selected: window.NS3D.G.selected }; }, ship.id);
    throw new Error(`the Air Ship was not sent to ${ship.to}: ${JSON.stringify(s)}`);
  }
  return errors;
};

/**
 * With a Golem selected, a click high on a geyser's steam (the cell under the cursor lies behind
 * the geyser) sends the Golem to the geyser; and the cards show the Energy their units need.
 */
SCENARIOS.gather = async () => {
  const { page, errors } = await open({ width: 1000, height: 640 });
  await startMission(page);
  const setup = await page.evaluate(() => {
    const { G } = window.NS3D, w = G.world, p = G.view.priestOf(1);
    const geyser = [...G.view.entities.values()].filter((e) => e.kind === 'geyser' && e.stock > 0 && G.view.owner[G.view.at(e.x, e.y)] === 1)
      .sort((a, b) => Math.hypot(a.x - p.x, a.y - p.y) - Math.hypot(b.x - p.x, b.y - p.y))[0];
    let at = null;
    for (let r = 2; r < 20 && !at; r++) for (let dx = -r; dx <= r && !at; dx++) {
      const x = geyser.x + dx, y = geyser.y + r;
      if (w.terrain[w.at(x, y)] === 1 && !w.occupant[w.at(x, y)] && !w.priestAt(x, y)) at = [x, y];
    }
    const golem = w.spawnTransport('sunwalker', 1, at[0], at[1]);
    G.selected = golem.id;
    G.paused = true;
    return { geyser: geyser.id, golem: golem.id, dots: document.querySelectorAll('#unitCards .needs .mana, #priestBuilds .needs .mana').length };
  });
  if (!setup.dots) throw new Error('no build card shows the Energy its unit needs');
  await page.waitForFunction((id) => !!window.NS3D.game.units()?.byId.get(id)?.components['ns-unit']?.rep, setup.golem, { timeout: 15000 });
  await page.evaluate((id) => {
    const { G } = window.NS3D, g = G.view.entities.get(id);
    document.getElementById('camera').components['orbit-rig'].focus(window.NS3D.wx(g.x + 0.5), window.NS3D.wz(g.y + 0.5), 30);
  }, setup.geyser);
  // the camera glides there: aim once it stands still
  await cameraStill(page);
  const aim = await page.evaluate((id) => {
    const T = AFRAME.THREE, scene = document.querySelector('a-scene'), el = window.NS3D.game.units().byId.get(id);
    const top = el.object3D.localToWorld(new T.Vector3(0, 2.8, 0)), v = top.clone().project(scene.camera), r = scene.canvas.getBoundingClientRect();
    const x = r.left + (v.x + 1) / 2 * r.width, y = r.top + (1 - v.y) / 2 * r.height;
    const cell = window.NS3D.game.cellAt(x, y), g = window.NS3D.G.view.entities.get(id);
    return { x, y, behind: cell.x !== g.x || cell.y !== g.y };
  }, setup.geyser);
  if (!aim.behind) throw new Error('the aim is on the geyser\'s own cell: no test of picking by its body');
  await page.mouse.click(aim.x, aim.y);
  await page.evaluate(() => { window.NS3D.G.paused = false; });
  await fastForward(page, 5);
  const golem = await page.evaluate((id) => { const t = window.NS3D.G.world.entities.get(id); return { goal: t.goal, target: t.target, selected: window.NS3D.G.selected }; }, setup.golem);
  if (golem.goal !== 'collect' || golem.target !== setup.geyser) throw new Error(`a click on the geyser's steam did not send the Golem there: ${JSON.stringify(golem)}`);
  return errors;
};

/**
 * An order the rules would refuse is refused at once: a Golem sent to a geyser no bridge leads to
 * says nothing and goes nowhere, and a toast says why; one it can reach it answers and goes to.
 */
SCENARIOS.refuse = async () => {
  const { page, errors } = await open({ width: 1000, height: 640 });
  await startMission(page);
  const r = await page.evaluate(() => {
    const { G, game, stepWorld, flushPendingAi } = window.NS3D, w = G.world, t = w.templeOf(1), sound = game.sound();
    const toasts = [], show = game.hud.toast.bind(game.hud);
    game.hud.toast = (text, kind) => { toasts.push(text); show(text, kind); };
    let at = null;
    for (let d = 2; d < 12 && !at; d++) for (let dx = -d; dx <= d && !at; dx++) { const x = t.x + dx, y = t.y + t.fy + d; if (w.terrain[w.at(x, y)] === 1 && !w.occupant[w.at(x, y)] && !w.priestAt(x, y)) at = [x, y]; }
    const golem = w.spawnTransport('sunwalker', 1, at[0], at[1]);
    const next = (g) => (c) => Math.abs(c[0] - g.x) + Math.abs(c[1] - g.y) === 1;
    const geysers = [...w.entities.values()].filter((e) => e.kind === 'geyser' && e.stock > 0);
    const far = geysers.find((g) => !w.wayOf(golem, next(g))), close = geysers.find((g) => w.wayOf(golem, next(g)));
    if (!far || !close) return { fail: `geysers: ${geysers.length}, unreachable ${!!far}, reachable ${!!close}` };
    const click = (g) => {
      G.selected = golem.id;
      const before = sound.playedCount ?? 0;
      game.primary(g.x, g.y, false, g);
      for (let i = 0; i < 2; i++) if (!stepWorld()) { flushPendingAi(); stepWorld(); }
      game.handleEvents();
      return { answered: (sound.playedCount ?? 0) > before, goal: golem.goal, target: golem.target };
    };
    const refused = click(far), taken = click(close);
    return { refused, taken, far: far.id, close: close.id, toasts };
  });
  if (r.fail) throw new Error(r.fail);
  if (r.refused.answered || r.refused.goal === 'collect') throw new Error(`an order the rules refuse was answered or taken: ${JSON.stringify(r.refused)}`);
  if (!r.toasts.some((t) => /can't get to that geyser/.test(t))) throw new Error(`no toast said why: ${r.toasts.join(' / ')}`);
  if (!r.taken.answered || r.taken.goal !== 'collect' || r.taken.target !== r.close) throw new Error(`a reachable geyser was not answered and taken: ${JSON.stringify(r.taken)}`);
  if (r.toasts.some((t) => /wrong target|no path/i.test(t))) throw new Error(`the rules refused an order after all: ${r.toasts.join(' / ')}`);
  return errors;
};

/**
 * "Auto-collect": a Golem built with it on goes to a geyser it can reach by itself; with it off,
 * one waits for orders. The setting is a button in the top bar and is kept.
 */
SCENARIOS.autocollect = async () => {
  const { page, errors } = await open({ width: 1280, height: 720 });
  await startMission(page);
  const build = () => page.evaluate(() => {
    const { G, NS, game, submit, stepWorld, flushPendingAi } = window.NS3D, w = G.world, t = w.templeOf(1);
    G.worker?.terminate(); G.worker = null;
    w.players.get(1).storm += 1000;
    // the same unit is built again only after a while
    for (let i = 0; i < 900 && w.players.get(1).refresh.some((r) => r.type === 'sunwalker'); i++) if (!stepWorld()) { flushPendingAi(); stepWorld(); }
    game.handleEvents();
    let at = null;
    for (let y = t.y - 10; y < t.y + 14 && !at; y++) for (let x = t.x - 10; x < t.x + 14 && !at; x++) {
      const a = NS.anchorFor(w.def('sunwalker'), x, y);
      if (G.view.canBuild({ player: 1, type: 'sunwalker', ...a }) === null) at = a;
    }
    const before = new Set([...w.entities.keys()]);
    submit({ t: 'build', type: 'sunwalker', ...at });
    for (let i = 0; i < 3; i++) { if (!stepWorld()) { flushPendingAi(); stepWorld(); } game.handleEvents(); }
    for (let i = 0; i < 3; i++) { if (!stepWorld()) { flushPendingAi(); stepWorld(); } }
    const golem = [...w.entities.values()].find((e) => !before.has(e.id) && e.kind === 'transport');
    return golem ? { goal: golem.goal, target: golem.target, geyser: w.entities.get(golem.target)?.kind ?? null } : null;
  });
  const on = await build();
  if (!on || on.goal !== 'collect' || on.geyser !== 'geyser') throw new Error(`with Auto-collect on, a new Golem did not go to a geyser: ${JSON.stringify(on)}`);
  await page.click('#autoCollect');
  const off = await build();
  if (!off || off.goal !== 'idle') throw new Error(`with Auto-collect off, a new Golem did not wait for orders: ${JSON.stringify(off)}`);
  const kept = await page.evaluate(() => JSON.parse(localStorage.getItem('netstorm-3d:play') ?? '{}').autoCollect);
  if (kept !== false) throw new Error(`the setting was not kept: ${kept}`);
  await page.click('#autoCollect'); // as it was, for the pages after
  return errors;
};

/**
 * Several carriers at once, with the mouse and keys as a player does it: a Ctrl-drag box selects
 * three Golems, a click on a geyser sends all three, Shift-click takes one out, Esc clears, "I"
 * picks an idle one, and a double click selects every Golem on the screen.
 */
SCENARIOS.group = async () => {
  const { page, errors } = await open({ width: 1100, height: 700 });
  await startMission(page);
  const setup = await page.evaluate(() => {
    const { G } = window.NS3D, w = G.world, t = w.templeOf(1), p = G.view.priestOf(1);
    G.worker?.terminate(); G.worker = null;
    const free = (x, y) => w.terrain[w.at(x, y)] === 1 && !w.occupant[w.at(x, y)] && !w.priestAt(x, y) && !w.residenceAt(x, y);
    const geyser = [...G.view.entities.values()].filter((e) => e.kind === 'geyser' && e.stock > 0 && G.view.owner[G.view.at(e.x, e.y)] === 1)
      .sort((a, b) => Math.hypot(a.x - p.x, a.y - p.y) - Math.hypot(b.x - p.x, b.y - p.y))[0];
    const ids = [];
    for (let r = 3; r < 14 && ids.length < 3; r++) for (let dx = -r; dx <= r && ids.length < 3; dx += 2) {
      const x = t.x + dx, y = t.y + t.fy + r;
      if (free(x, y) && ids.every((id) => Math.hypot(w.entities.get(id).x - x, w.entities.get(id).y - y) > 1.5)) ids.push(w.spawnTransport('sunwalker', 1, x, y).id);
    }
    G.paused = true;
    const cx = ids.reduce((s, id) => s + w.entities.get(id).x, 0) / ids.length, cy = ids.reduce((s, id) => s + w.entities.get(id).y, 0) / ids.length;
    document.getElementById('camera').components['orbit-rig'].focus(window.NS3D.wx(cx + 0.5), window.NS3D.wz(cy + 0.5), 34);
    return { ids, geyser: geyser.id };
  });
  if (setup.ids.length < 3) throw new Error('no room for three Golems');
  await page.waitForFunction((ids) => ids.every((id) => window.NS3D.game.units()?.byId.get(id)?.components['ns-unit']?.rep), setup.ids, { timeout: 15000 });
  await cameraStill(page);
  const at = (id) => page.evaluate((uid) => window.NS3D.game.onScreen(window.NS3D.G.view.entities.get(uid)), id);
  const spots = await Promise.all(setup.ids.map(at));
  if (spots.some((s) => !s)) throw new Error('a Golem is off the screen');
  const x0 = Math.min(...spots.map((s) => s.x)) - 30, y0 = Math.min(...spots.map((s) => s.y)) - 30;
  const x1 = Math.max(...spots.map((s) => s.x)) + 30, y1 = Math.max(...spots.map((s) => s.y)) + 30;
  // Ctrl-drag a box around them
  await page.evaluate(() => { window.boxes = []; document.querySelector('a-scene').addEventListener('ns-box', (e) => window.boxes.push(e.detail)); });
  await page.keyboard.down('Control');
  await page.mouse.move(x0, y0); await page.mouse.down();
  await page.mouse.move((x0 + x1) / 2, (y0 + y1) / 2, { steps: 4 }); await page.mouse.move(x1, y1, { steps: 4 });
  await page.mouse.up(); await page.keyboard.up('Control');
  const boxed = await page.evaluate(() => [...window.NS3D.G.group]);
  if (boxed.length !== 3 || !setup.ids.every((id) => boxed.includes(id))) throw new Error(`the box did not select the three Golems: ${JSON.stringify(boxed)}; spots ${JSON.stringify(spots)}; box events ${JSON.stringify(await page.evaluate(() => window.boxes.slice(-2)))}`);
  const card = await page.waitForFunction(() => document.querySelector('#sel h4')?.textContent === '3 selected', null, { timeout: 10000 })
    .then(() => '3 selected', () => page.evaluate(() => document.querySelector('#sel h4')?.textContent));
  if (card !== '3 selected') throw new Error(`the card does not show the group: "${card}"`);
  // a click on the geyser sends all three
  await page.evaluate((g) => { const { G, game } = window.NS3D, e = G.view.entities.get(g); game.primary(e.x, e.y, false, e); }, setup.geyser);
  await page.evaluate(() => { const { stepWorld, flushPendingAi } = window.NS3D; for (let i = 0; i < 2; i++) if (!stepWorld()) { flushPendingAi(); stepWorld(); } });
  const goals = await page.evaluate((ids) => ids.map((id) => { const t = window.NS3D.G.world.entities.get(id); return [t.goal, t.target]; }), setup.ids);
  if (!goals.every(([g, tg]) => g === 'collect' && tg === setup.geyser)) throw new Error(`not all three went to the geyser: ${JSON.stringify(goals)}`);
  // Shift-click takes one out
  const one = await at(setup.ids[1]);
  await page.keyboard.down('Shift'); await page.mouse.click(one.x, one.y); await page.keyboard.up('Shift');
  const left = await page.evaluate(() => [...window.NS3D.G.group]);
  if (left.length !== 2 || left.includes(setup.ids[1])) throw new Error(`Shift-click did not take one out: ${JSON.stringify(left)}`);
  // Esc clears
  await page.keyboard.press('Escape');
  const cleared = await page.evaluate(() => [window.NS3D.G.selected, window.NS3D.G.group.length]);
  if (cleared[0] !== null || cleared[1]) throw new Error(`Esc did not clear the selection: ${JSON.stringify(cleared)}`);
  // "I": an idle Golem (a fourth, waiting)
  const idle = await page.evaluate((ids) => {
    const { G } = window.NS3D, w = G.world, a = w.entities.get(ids[0]);
    for (const [dx, dy] of [[2, 0], [-2, 0], [0, 2], [0, -2], [3, 1]]) { const x = a.x + dx, y = a.y + dy; if (w.terrain[w.at(x, y)] === 1 && !w.occupant[w.at(x, y)]) return w.spawnTransport('sunwalker', 1, x, y).id; }
    return null;
  }, setup.ids);
  await page.waitForTimeout(400);
  await page.keyboard.press('i');
  const picked = await page.evaluate(() => window.NS3D.G.selected);
  if (picked !== idle) throw new Error(`"I" did not pick the idle Golem ${idle}: ${picked}`);
  // a double click on a Golem: all Golems on the screen
  await page.waitForFunction((id) => !!window.NS3D.game.units()?.byId.get(id)?.components['ns-unit']?.rep, idle, { timeout: 15000 });
  await cameraStill(page);
  const g0 = await at(setup.ids[0]);
  await page.mouse.click(g0.x, g0.y);
  await page.waitForTimeout(80);
  await page.mouse.click(g0.x, g0.y);
  const all = await page.evaluate(() => [...window.NS3D.G.group]);
  if (all.length < 4) throw new Error(`a double click did not select every Golem on the screen: ${JSON.stringify(all)}`);
  return errors;
};

/**
 * A battle played by the computer on both sides for five minutes of game time, the page drawing
 * between stretches, in both art styles and on the table: no page error or warning, every unit
 * drawn where a unit can be, the units on the screen those of the world, and no "NaN" or
 * "undefined" in the HUD.
 */
SCENARIOS.soak = async () => {
  const { page, errors } = await open({ width: 1100, height: 700 });
  const warnings = [];
  page.on('console', (m) => { if (m.type() === 'warning') warnings.push(m.text()); });
  await page.selectOption('#skTheme', 'wind');
  await page.selectOption('#skEnemy', 'thunder');
  await page.fill('#skSeed', '11');
  await page.click('[data-start="skirmish"]');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent === 'Skirmish', null, { timeout: 20000 });
  await page.click('#modal button.main');
  await page.evaluate(() => {
    const { G, NS } = window.NS3D;
    window.seen = {};
    const emit = G.world.emit.bind(G.world);
    G.world.emit = (ev) => { window.seen[ev.what] = (window.seen[ev.what] ?? 0) + 1; emit(ev); };
    window.mine = NS.createAiMemory(21);
  });
  const play = (n) => page.evaluate((ticks) => {
    const { G, NS, stepWorld, flushPendingAi, submit } = window.NS3D;
    G.worker?.terminate(); G.worker = null;
    for (let i = 0; i < ticks && !G.ended && G.view.winner == null; i++) {
      if (G.world.tick % 60 === 7) for (const c of NS.aiMove(G.view, { player: 1, difficulty: 'normal' }, window.mine, () => {})) submit(c);
      if (!stepWorld()) { flushPendingAi(); stepWorld(); }
    }
    return G.ended || G.view.winner != null;
  }, n);
  const art = (mode) => page.evaluate((m) => document.querySelector('a-scene').systems['ns-art'].setMode(m), mode);
  for (let i = 0; i < 10; i++) {
    const over = await play(300);
    await page.waitForTimeout(300);
    if (i === 2) await art('models');
    if (i === 5) await page.keyboard.press('t');
    if (i === 6) await page.keyboard.press('t');
    if (i === 7) await art('sprites');
    if (over) break;
  }
  // the units on the screen follow the world on the next frames (a slow software renderer here);
  // the battle is held, so that no step adds a unit between the frame and the look
  await page.evaluate(() => { window.NS3D.G.paused = true; });
  await page.waitForFunction(() => {
    const { G } = window.NS3D, units = window.NS3D.game.units();
    return [...units.byId.keys()].every((id) => G.view.entities.has(id)) && [...G.view.entities.keys()].every((id) => units.byId.has(id));
  }, null, { polling: 250, timeout: 15000 }).catch(() => {});
  const state = await page.evaluate(() => {
    const { G } = window.NS3D, units = window.NS3D.game.units();
    const bad = [];
    for (const [id, el] of units.byId) {
      const p = el.object3D.position;
      if (![p.x, p.y, p.z].every(Number.isFinite) || Math.abs(p.x) > 300 || Math.abs(p.z) > 300) bad.push(id);
    }
    const shown = [...units.byId.keys()].filter((id) => !G.view.entities.has(id)).length, missing = [...G.view.entities.keys()].filter((id) => !units.byId.has(id)).length;
    const hud = ['top', 'right', 'sel', 'bar', 'toasts'].map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
    return { tick: G.world.tick, bad, shown, missing, nan: /\bNaN\b|\bundefined\b/.test(hud), seen: window.seen };
  });
  if (state.bad.length) throw new Error(`units drawn where none can be: ${state.bad.join(', ')}`);
  if (state.shown > 0 || state.missing > 0) throw new Error(`the units on the screen are not the world's: ${state.shown} too many, ${state.missing} missing`);
  if (state.nan) throw new Error('"NaN" or "undefined" in the HUD');
  if ((state.seen.build ?? 0) < 5 || (state.seen.bridge ?? 0) < 5) throw new Error(`too little happened: ${JSON.stringify(state.seen)}`);
  if (warnings.length) throw new Error(`page warnings:\n  ${[...new Set(warnings)].slice(0, 5).join('\n  ')}`);
  return errors;
};

/**
 * The computer in the page's own Worker: a skirmish at Hard on tiered islands, its home two levels
 * below the player's, played for two minutes of game time; its bridge climbs to the level of the
 * player's home (sim/heights-ai.ts), and the page has the lift there. The same battle once more, each
 * move worked out on the page's own thread from the copy of the world a Worker gets, ends in the same
 * world.
 */
SCENARIOS.opponent = async () => {
  const { page, errors } = await open({ width: 640, height: 420 });
  await page.selectOption('#skLevel', 'hard');
  await page.selectOption('#skTiers', 'tiered');
  await page.fill('#skSeed', '30');
  await page.click('[data-start="skirmish"]');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent === 'Skirmish', null, { timeout: 20000 });
  const play = (onPage) => page.evaluate(async ([own, ticks]) => {
    const { G, NS, game, stepWorld } = window.NS3D;
    if (own) {
      game.start();
      G.worker.terminate();
      const memory = NS.createAiMemory(G.options.seed + 2);
      G.worker = {
        terminate() {},
        postMessage({ due, world, options }) {
          for (const grid of ['terrain', 'owner', 'links', 'wear', 'occupant']) world[grid] = Array.from(world[grid]);
          G.schedule.deliver(due, options.player, NS.aiMove(NS.World.fromSnapshot(structuredClone(world)).view(), options, memory, () => {}));
        },
      };
    }
    G.paused = true;
    const { worker, schedule } = G, deliver = schedule.deliver.bind(schedule), climbs = [];
    let moves = 0, orders = 0;
    schedule.deliver = (due, player, commands) => {
      moves++;
      orders += commands.length;
      for (const c of commands) if (c.t === 'dropPiece' && c.level !== undefined) climbs.push([c.x, c.y, c.level]);
      deliver(due, player, commands);
    };
    // a tick waits for the move owed on it, which the Worker sends as a message
    while (G.world.tick < ticks) if (!stepWorld()) await new Promise((done) => { setTimeout(done, 1); });
    const homes = [1, 2].map((p) => { const t = G.world.templeOf(p); return G.world.level[t.y * 256 + t.x]; });
    return { sum: G.world.hash(), moves, orders, climbs: climbs.map((at) => at.join()).join(' '), homes: homes.join(), kept: G.worker === worker, own: worker instanceof Worker };
  }, [onPage, 1200]);
  const away = await play(false);
  await page.waitForFunction(() => window.NS3D.HEIGHTS.lifts.some((l) => l.high === 8), null, { polling: 200, timeout: 15000 })
    .catch(() => { throw new Error(`no lift up to the level of the player's home: ${JSON.stringify(away)}`); });
  const here = await play(true);
  if (!away.own || !away.kept || here.own) throw new Error(`the moves did not come from the Worker, or the second time did: ${JSON.stringify({ away, here })}`);
  if (away.homes !== '1,-1' || !away.climbs || away.moves < 38) throw new Error(`not the battle meant, or no piece of the computer's bridge asked for a level: ${JSON.stringify(away)}`);
  if (away.sum !== here.sum || away.orders !== here.orders || away.climbs !== here.climbs) throw new Error(`the Worker's moves are not those the page works out itself: ${JSON.stringify({ away, here })}`);
  console.log(`  ${away.moves} moves, ${away.orders} orders from the Worker, the same as the page's own; pieces asked for on the upper level: ${away.climbs}`);
  return errors;
};

/**
 * A Priest who holds a crystal (sent for a walk while carrying one home) and is sent to a geyser:
 * he banks it at the Temple first and then collects, instead of the order being refused.
 */
SCENARIOS.carrier = async () => {
  const { page, errors } = await open({ width: 800, height: 500 });
  await startMission(page);
  const r = await page.evaluate(() => {
    const { G, game, stepWorld, flushPendingAi } = window.NS3D;
    G.worker?.terminate();
    G.worker = null;
    const step = (n, until) => {
      for (let i = 0; i < n; i++) {
        if (!stepWorld()) { flushPendingAi(); stepWorld(); }
        game.handleEvents();
        if (until?.()) return true;
      }
      return false;
    };
    const toasts = [], show = game.hud.toast.bind(game.hud);
    game.hud.toast = (text, kind) => { toasts.push(text); show(text, kind); };
    const p = () => G.view.priestOf(1), t = G.world.templeOf(1);
    const geyser = [...G.view.entities.values()].filter((e) => e.kind === 'geyser' && e.stock > 0 && G.view.owner[G.view.at(e.x, e.y)] === 1)
      .sort((a, b) => Math.hypot(a.x - p().x, a.y - p().y) - Math.hypot(b.x - p().x, b.y - p().y))[0];
    G.selected = p().id;
    game.primary(geyser.x, geyser.y);
    if (!step(600, () => p().carrying !== null)) return { fail: 'the Priest never picked up a crystal' };
    let spot = null;
    for (let d = 6; d < 14 && !spot; d++) for (let dx = -d; dx <= d && !spot; dx++) {
      const x = t.x + dx, y = t.y + t.fy + d;
      if (G.view.terrain[G.view.at(x, y)] === 1 && !G.view.occupant[G.view.at(x, y)]) spot = [x, y];
    }
    game.primary(...spot);
    if (!step(400, () => !p().path.length && p().goal === 'idle')) return { fail: 'the Priest did not stop' };
    if (p().carrying === null) return { fail: 'the Priest banked his crystal on a walk away from the Temple' };
    toasts.length = 0;
    game.primary(geyser.x, geyser.y);
    const collecting = step(600, () => p().carrying === null && p().goal === 'collect');
    return { collecting, toasts };
  });
  if (r.fail) throw new Error(r.fail);
  if (!r.collecting) throw new Error(`the Priest holding a crystal did not go on to the geyser: ${r.toasts.join(' / ')}`);
  if (r.toasts.some((t) => /wrong target/i.test(t))) throw new Error(`the order was refused: ${r.toasts.join(' / ')}`);
  return errors;
};

/**
 * Guns and flyers as they fight, in 3D: a Disc Thrower whirls its arm and lets its disc go at an
 * enemy Golem, then a Vander Tower's orb flashes as it fires at two Man o'Wars, whose stings are seen
 * and heard. Set up beside the player's Temple in the mission.
 * SHOT=dir saves pictures of it there.
 */
SCENARIOS.models = async () => {
  const { page, errors } = await open({ width: 1000, height: 700 });
  await startMission(page);
  await page.waitForTimeout(800);
  const setup = await page.evaluate(() => {
    const { G } = window.NS3D, w = G.world, t = w.templeOf(1);
    const free = (x0, y0, n) => {
      for (let y = y0; y < y0 + n; y++) for (let x = x0; x < x0 + n; x++) {
        const i = w.inside(x, y) ? w.at(x, y) : -1;
        if (i < 0 || w.terrain[i] !== 1 || w.owner[i] !== 1 || w.occupant[i] || w.priestAt(x, y) || w.residenceAt(x, y)) return false;
      }
      return true;
    };
    const spots = [];
    for (let y = t.y - 16; y < t.y + 20; y++) for (let x = t.x - 16; x < t.x + 22; x++) {
      if (free(x, y, 3) && !spots.some(([a, b]) => Math.abs(a - x) < 4 && Math.abs(b - y) < 4)) spots.push([x, y]);
    }
    const [d] = spots, near = spots.filter(([x, y]) => Math.max(Math.abs(x - d[0]), Math.abs(y - d[1])) <= 9 && (x !== d[0] || y !== d[1]));
    if (near.length < 2) return { fail: `no room for the guns: ${spots.length} spots` };
    const thrower = w.spawnBuilding('sunarcher', 1, d[0], d[1], 0);
    const tower = w.spawnBuilding('thunderarcher', 1, near[0][0], near[0][1], 0);
    const generator = w.spawnBuilding('thunderbattery', 1, near[1][0], near[1][1], 0);
    for (const b of [thrower, tower, generator]) b.rising = 0;
    let foe = null;
    for (let r = 3; r <= 6 && !foe; r++) for (let dx = -r; dx <= r && !foe; dx++) {
      const x = d[0] + 1 + dx, y = d[1] + 1 + r;
      if (free(x, y, 1)) foe = w.spawnTransport('sunwalker', 2, x, y);
    }
    if (!foe) return { fail: 'no room for the enemy Golem' };
    document.getElementById('camera').components['orbit-rig'].focus(window.NS3D.wx(d[0] + 1.5), window.NS3D.wz(d[1] + 1.5), 16);
    G.paused = true; // until the camera is there and the watch begins: the first disc may be the last
    return { thrower: thrower.id, tower: tower.id, generator: generator.id, foe: foe.id };
  });
  if (setup.fail) throw new Error(setup.fail);
  await page.evaluate(() => document.querySelector('a-scene').systems['ns-art'].setMode('models'));
  await page.waitForFunction((ids) => ids.every((id) => window.NS3D.game.units()?.byId.get(id)?.components['ns-unit']?.rep), [setup.thrower, setup.tower], { timeout: 15000 });
  await cameraStill(page);
  const shot = async (name) => { if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/${name}.png` }); };
  await shot('models-start');
  // the Disc Thrower at the enemy Golem: once it has begun a spin (a shot of its waits to leave),
  // the battle is held and stepped to the tick before the disc leaves; the arm then stands wound
  // round about four times, and a moment later the disc is in the air
  const disc = await page.evaluate(({ thrower }) => new Promise((done) => {
    const { G, game, stepWorld, flushPendingAi } = window.NS3D, fx = document.querySelector('[ns-effects]').components['ns-effects'];
    const end = performance.now() + 40000;
    G.paused = false;
    const look = () => {
      const throwing = G.view.shots.find((s) => s.gun.id === thrower && s.land > s.leave && s.leave > G.world.tick);
      if (throwing) {
        G.paused = true;
        G.worker?.terminate();
        G.worker = null;
        while (G.world.tick < throwing.leave - 1) if (!stepWorld()) { flushPendingAi(); stepWorld(); }
        // two frames for the arm to be drawn where the world now is
        requestAnimationFrame(() => requestAnimationFrame(() => {
          const rep = game.units().byId.get(thrower)?.components['ns-unit'].rep;
          fx.shots(1.5);
          done({ wound: rep.spin ? rep.discArm.rotation.y - rep.spin.start : 0, flying: fx.discs.some((m) => m.visible), leave: throwing.leave, land: throwing.land });
        }));
        return;
      }
      if (performance.now() > end) return done({ timeout: true });
      requestAnimationFrame(look);
    };
    look();
  }), setup);
  await page.evaluate(() => { window.NS3D.G.paused = false; });
  if (disc.timeout || !disc.flying) throw new Error(`no disc was seen leaving the Disc Thrower: ${JSON.stringify(disc)}`);
  if (disc.wound < 6 * Math.PI) throw new Error(`the Disc Thrower's arm did not whirl before it threw: ${JSON.stringify(disc)}`);
  // and its hook is empty after the throw, until the arm has come to rest
  const emptied = await page.waitForFunction((id) => window.NS3D.game.units().byId.get(id)?.components['ns-unit'].rep.discOnArm.visible === false,
    setup.thrower, { polling: 50, timeout: 15000 }).then(() => true, () => false);
  if (!emptied) throw new Error('the disc stayed in the Disc Thrower\'s hook after the throw');
  // then two Man o'Wars: the Vander Tower fires at them (its orb flashes), and their stings on the
  // guns are seen and heard
  await page.evaluate(({ foe, thrower }) => {
    const w = window.NS3D.G.world, from = w.entities.get(foe) ?? w.entities.get(thrower);
    for (let i = 0; i < 2; i++) w.spawnFlyer('rainflyer', 2, from);
  }, setup);
  const seen = { flash: false, zap: false, sting: false };
  for (let i = 0; i < 100 && !(seen.flash && seen.sting && seen.zap); i++) {
    await page.waitForTimeout(200);
    const now = await page.evaluate(({ tower }) => {
      const orb = window.NS3D.game.units().byId.get(tower)?.components['ns-unit'].rep.orb;
      const effects = document.querySelector('[ns-effects]').components['ns-effects'];
      return {
        flash: (orb?.material.emissiveIntensity ?? 0) > 2,
        zap: effects.fx.some((f) => f.obj.isGroup && f.obj.children.length >= 3),
        sting: document.querySelector('a-scene').systems['ns-sound'].played.includes('manowarfire'),
      };
    }, setup);
    if (now.zap && !seen.zap && process.env.SHOT) {
      // held for the picture: a software renderer draws too few frames to catch a bolt that fades in a moment
      await page.evaluate(() => { for (const f of document.querySelector('[ns-effects]').components['ns-effects'].fx) f.life = 60; });
      await shot('models-sting');
    }
    seen.flash ||= now.flash;
    seen.zap ||= now.zap;
    seen.sting ||= now.sting;
  }
  await shot('models-end');
  if (!seen.flash) throw new Error(`the Vander Tower's orb did not flash as it fired: ${JSON.stringify(seen)}`);
  if (!seen.sting || !seen.zap) throw new Error(`a Man o'War's sting was not seen or heard: ${JSON.stringify(seen)}`);
  return errors;
};

/**
 * Spells in a skirmish: the Priest's card offers the prayer for the Devastation; prayed for (40 s),
 * he holds it and his card casts it; five seconds later it goes off round him, the enemy Golem by
 * him is gone, the log says so and the blast is drawn. SHOT=dir saves pictures of it.
 */
/**
 * The Thunder Cannon's dragon: laid facing east to an enemy Golem on the player's island, it charges, and
 * as the shot leaves its jaw is down and it spits fire. SHOT=dir saves pictures of it.
 */
SCENARIOS.dragon = async () => {
  const { page, errors } = await open({ width: 1000, height: 700 });
  await startMission(page);
  await page.waitForTimeout(500);
  const setup = await page.evaluate(() => {
    const { G } = window.NS3D, w = G.world, t = w.templeOf(1);
    G.paused = true;
    const free = (x0, y0, nx, ny) => {
      for (let y = y0; y < y0 + ny; y++) for (let x = x0; x < x0 + nx; x++) {
        const i = w.inside(x, y) ? w.at(x, y) : -1;
        if (i < 0 || w.terrain[i] !== 1 || w.owner[i] !== 1 || w.occupant[i] || w.priestAt(x, y) || w.residenceAt(x, y) || w.treeAt(x, y)) return false;
      }
      return true;
    };
    // a 3×3 site with a free cell 6 to 9 cells east of it, on its line of fire with nothing in the
    // way (no cover: house rules): seen from the side
    for (let y = t.y - 14; y < t.y + 14; y++) for (let x = t.x - 16; x < t.x + 20; x++) {
      if (!free(x, y, 3, 3)) continue;
      const foe = [6, 7, 8, 9].map((d) => [x + 2 + d, y + 1]).find(([fx, fy]) => free(x + 3, y + 1, fx - x - 2, 1));
      if (!foe) continue;
      const gun = w.spawnBuilding('thundercannon', 1, x, y, 1);
      gun.rising = 0;
      const golem = w.spawnTransport('sunwalker', 2, foe[0], foe[1]);
      document.querySelector('a-scene').systems['ns-art'].setMode('models');
      document.getElementById('camera').components['orbit-rig'].focus(window.NS3D.wx(x + 4), window.NS3D.wz(y + 1.5), 16);
      return { gun: gun.id, golem: golem.id };
    }
    return { fail: 'no room for the Thunder Cannon' };
  });
  if (setup.fail) throw new Error(setup.fail);
  await page.waitForFunction((id) => !!window.NS3D.game.units()?.byId.get(id)?.components['ns-unit']?.rep, setup.gun, { timeout: 15000 });
  await cameraStill(page);
  const shot = async (name) => { if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/${name}.png` }); };
  await shot('dragon-start');
  // the battle runs until the cannon fires (it charges first), then is held and stepped to the
  // tick its shot leaves: the jaw is down, and a frame later the dragon spits fire
  const seen = await page.evaluate((gun) => new Promise((done) => {
    const { G, game, stepWorld, flushPendingAi } = window.NS3D, end = performance.now() + 30000;
    G.paused = false;
    const look = () => {
      const fired = G.view.shots.find((x) => x.gun.id === gun && x.leave > G.world.tick);
      if (fired) {
        G.paused = true;
        G.worker?.terminate();
        G.worker = null;
        while (G.world.tick < fired.leave) if (!stepWorld()) { flushPendingAi(); stepWorld(); }
        requestAnimationFrame(() => requestAnimationFrame(() => {
          const d = game.units().byId.get(gun)?.components['ns-unit'].rep.dragon;
          done({ fire: !!d?.fire.visible, jaw: d?.jaw.rotation.x ?? 0 });
        }));
        return;
      }
      if (performance.now() > end) return done({ fire: false, timeout: true });
      requestAnimationFrame(look);
    };
    look();
  }), setup.gun);
  await shot('dragon-fire');
  await page.evaluate(() => { window.NS3D.G.paused = false; });
  if (!seen.fire || seen.jaw < 0.3) throw new Error(`the Thunder Cannon's dragon did not spit fire: ${JSON.stringify(seen)}`);
  return errors;
};

SCENARIOS.spells = async () => {
  const { page, errors } = await open({ width: 1000, height: 700 });
  await page.click('[data-start="skirmish"]');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent === 'Skirmish', null, { timeout: 20000 });
  await page.click('#modal button.main');
  await page.waitForTimeout(500);
  const shot = async (name) => { if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/${name}.png` }); };
  await page.evaluate(() => {
    const { G, game } = window.NS3D, p = G.world.priestOf(1);
    G.paused = true;
    document.querySelector('a-scene').systems['ns-art'].setMode('models');
    game.select([p.id]);
    document.getElementById('camera').components['orbit-rig'].focus(window.NS3D.wx(p.x + 0.5), window.NS3D.wz(p.y + 0.5), 14);
  });
  const pray = await page.waitForSelector('#sel [data-sel="pray"]', { timeout: 10000 }).catch(() => null);
  if (!pray) throw new Error(`no prayer on the Priest's card: ${await page.evaluate(() => document.getElementById('sel').textContent)}`);
  await page.click('#sel [data-sel="pray"]');
  const praying = await page.evaluate(() => { window.NS3D.flushPendingAi?.(); window.NS3D.stepWorld(); return window.NS3D.G.world.priestOf(1).praying; });
  if (!(praying > 300)) throw new Error(`the Priest is not praying for 40 s: ${praying} ticks`);
  // the prayer answered; the enemy Golem beside him
  await fastForward(page, praying + 2);
  const held = await page.evaluate(() => {
    const { G } = window.NS3D, w = G.world, p = w.priestOf(1);
    let golem = null;
    for (let d = 1; d <= 2 && !golem; d++) for (const [dx, dy] of [[d, 0], [-d, 0], [0, d], [0, -d], [d, d], [-d, -d]]) {
      const x = p.x + dx, y = p.y + dy, i = w.at(x, y);
      if (!golem && w.terrain[i] === 1 && !w.occupant[i] && !w.priestAt(x, y)) golem = w.spawnTransport('sunwalker', 2, x, y);
    }
    w.players.get(1).storm = Math.max(w.players.get(1).storm, 500);
    return { spell: p.spell, golem: golem?.id ?? null };
  });
  if (held.spell !== 'bombspecialone' || held.golem === null) throw new Error(`the prayer was not answered, or no room for the Golem: ${JSON.stringify(held)}`);
  const cast = await page.waitForSelector('#sel [data-sel="cast"]:not([disabled])', { timeout: 10000 }).catch(() => null);
  if (!cast) throw new Error(`no Cast on the Priest's card: ${await page.evaluate(() => document.getElementById('sel').textContent)}`);
  await shot('spells-held');
  await page.click('#sel [data-sel="cast"]:not([disabled])');
  const casting = await page.evaluate(() => { window.NS3D.stepWorld(); return window.NS3D.G.world.priestOf(1).casting; });
  if (!(casting > 0)) throw new Error('the Priest is not casting');
  await fastForward(page, casting + 1);
  // the next frames: the blast drawn, the log written
  await page.waitForFunction(() => /Devastation went off/.test(document.getElementById('log')?.textContent ?? ''), null, { timeout: 15000 }).catch(() => {});
  const after = await page.evaluate((golem) => {
    const { G } = window.NS3D, fx = document.querySelector('[ns-effects]').components['ns-effects'];
    for (const f of fx.fx) f.life = 60; // held for the picture
    return {
      golem: G.world.entities.has(golem), spell: G.world.priestOf(1).spell, casting: G.world.priestOf(1).casting, tick: G.world.tick,
      cast: window.__casts ?? null,
      log: document.getElementById('log')?.textContent ?? '', drawn: fx.fx.length,
    };
  }, held.golem);
  await shot('spells-cast');
  if (after.golem) throw new Error('the enemy Golem beside the Priest outlived the Devastation');
  if (!/Devastation went off/.test(after.log)) throw new Error(`the log does not tell of the Devastation: ${JSON.stringify({ ...after, log: after.log.slice(0, 160) })}; ${errors.join('; ')}`);
  if (after.drawn < 3) throw new Error(`the blast was not drawn: ${after.drawn} effects`);
  // an Obelisk by one of the player's carriers: clicked with the carrier selected, it walks there
  // and takes the Spell, and its card casts it
  const fetch = await page.evaluate(() => {
    const { G, game } = window.NS3D, w = G.world;
    const p = w.priestOf(1);
    let carrier = null;
    for (let d = 1; d <= 4 && !carrier; d++) for (const [dx, dy] of [[d, 0], [-d, 0], [0, d], [0, -d]]) {
      const x = p.x + dx, y = p.y + dy, i = w.at(x, y);
      if (!carrier && w.terrain[i] === 1 && !w.occupant[i] && !w.priestAt(x, y)) carrier = w.spawnTransport('sunwalker', 1, x, y);
    }
    if (!carrier) return { fail: 'no room for a carrier' };
    let o = null;
    for (let d = 2; d <= 5 && !o; d++) for (const [dx, dy] of [[d, 0], [-d, 0], [0, d], [0, -d]]) {
      const x = carrier.x + dx, y = carrier.y + dy, i = w.at(x, y);
      if (!o && w.terrain[i] === 1 && !w.occupant[i] && !w.priestAt(x, y)) o = w.addObelisk(x, y, 'bombheal');
    }
    if (!o) return { fail: 'no room for the Obelisk' };
    game.select([carrier.id]);
    return { ordered: game.order(o.x, o.y, o), carrier: carrier.id, obelisk: o.id };
  });
  if (fetch.fail || fetch.ordered !== true) throw new Error(`a carrier was not sent to the Obelisk: ${JSON.stringify(fetch)}`);
  await fastForward(page, 120);
  const got = await page.evaluate((id) => window.NS3D.G.world.entities.get(id)?.spell ?? null, fetch.carrier);
  if (got !== 'bombheal') throw new Error(`the carrier did not take the Obelisk's Spell: ${got}`);
  const heal = await page.waitForSelector('#sel [data-sel="cast"]:not([disabled])', { timeout: 10000 }).catch(() => null);
  if (!heal) throw new Error(`no Cast on the carrier's card: ${await page.evaluate(() => document.getElementById('sel').textContent)}`);
  await page.click('#sel [data-sel="cast"]:not([disabled])');
  await page.evaluate(() => window.NS3D.stepWorld());
  await fastForward(page, 40);
  const healed = await page.waitForFunction(() => /Heal went off/.test(document.getElementById('log')?.textContent ?? ''), null, { timeout: 15000 }).then(() => true, () => false);
  if (!healed) throw new Error('the carrier\'s Heal did not go off');
  return errors;
};

/**
 * Not a test: every unit's 3D model, one at a time on the same spot by the player's Temple in the
 * mission, a picture of each in SHOT=dir (gallery-<type>.png). `node scripts/playtest.mjs gallery`.
 */
SCENARIOS.gallery = async () => {
  if (!process.env.SHOT) return [];
  const { page, errors } = await open({ width: 640, height: 520 });
  await startMission(page);
  await page.waitForTimeout(500);
  const types = (process.env.TYPES ?? '').split(',').filter(Boolean);
  const all = types.length ? types : ['windvortex', 'rainvortex', 'thundervortex', 'firevortex', 'sunfactory', 'windfactory', 'rainfactory', 'thunderfactory', 'guildfactory',
    'outpost', 'altar', 'sunbattery', 'windbattery', 'rainbattery', 'thunderbattery', 'suncannon', 'raincannon', 'windarcher', 'sunblocker', 'windblocker',
    'rainblocker', 'thunderblocker', 'sunfence', 'rainfence', 'thunderfence', 'sunaviary', 'windaviary', 'rainaviary', 'efarm',
    'sunwalker', 'windwalker', 'rainwalker', 'bulf', 'firewalker', 'sunballoon', 'rainballoon', 'sunflyer', 'priest', 'geyser', 'obelisk', 'residence'];
  const spot = await page.evaluate(() => {
    const { G } = window.NS3D, w = G.world, t = w.templeOf(1);
    G.paused = true;
    document.querySelector('a-scene').systems['ns-art'].setMode('models');
    const free = (x0, y0, nx, ny) => {
      for (let y = y0; y < y0 + ny; y++) for (let x = x0; x < x0 + nx; x++) {
        const i = w.inside(x, y) ? w.at(x, y) : -1;
        if (i < 0 || w.terrain[i] !== 1 || w.owner[i] !== 1 || w.occupant[i] || w.priestAt(x, y) || w.residenceAt(x, y)) return false;
      }
      return true;
    };
    for (let y = t.y - 16; y < t.y + 16; y++) for (let x = t.x - 18; x < t.x + 20; x++) if (free(x, y, 9, 8)) return { x: x + 1, y: y + 1 };
    return null;
  });
  if (!spot) throw new Error('no room on the island for the gallery');
  await page.addStyleTag({ content: 'body > *:not(a-scene) { visibility: hidden !important; }' });
  for (const type of all) {
    const id = await page.evaluate(({ kind, at }) => {
      const { G } = window.NS3D, w = G.world;
      if (kind === 'priest' || kind === 'praying') {
        // 'praying': the Priest at his prayers
        const pr = w.priestOf(1);
        pr.praying = kind === 'praying' ? 999 : 0;
        return pr.id;
      }
      if (kind === 'geyser') return [...w.entities.values()].find((e) => e.kind === 'geyser').id;
      if (kind === 'obelisk') return w.addObelisk(at.x + 2, at.y + 2, 'bombheal').id;
      if (kind === 'residence') return null;
      const d = G.view.def(kind);
      if (d.cls?.includes('Transport')) return w.spawnTransport(kind, 1, at.x + 3, at.y + 3).id;
      if (d.cls === 'Aerial Attack') {
        // over the empty spot, not over the Temple it is launched from
        const f = w.spawnFlyer(kind, 1, w.templeOf(1)), S = window.NS3D.NS.FLYER_SCALE;
        f.px = f.hx = (at.x + 4) * S;
        f.py = f.hy = (at.y + 4) * S;
        f.x = at.x + 4;
        f.y = at.y + 4;
        return f.id;
      }
      const b = w.spawnBuilding(kind, 1, at.x, at.y, 2);
      b.rising = 0;
      return b.id;
    }, { kind: type, at: spot });
    if (id === null) continue;
    await page.waitForFunction((i) => !!window.NS3D.game.units()?.byId.get(i)?.components['ns-unit']?.rep, id, { timeout: 15000 });
    const at = await page.evaluate((i) => {
      const el = window.NS3D.game.units().byId.get(i), rep = el.components['ns-unit'].rep, p = el.object3D.position;
      const big = Math.max(rep.foot?.[0] ?? 1, rep.foot?.[1] ?? 1, rep.height / 1.5);
      document.getElementById('camera').components['orbit-rig'].focus(p.x, p.z, 4 + big * 2.6, rep.kind === 'flyer' ? rep.height - 1 : rep.height / 2.5);
      return big;
    }, id);
    await cameraStill(page);
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${process.env.SHOT}/gallery-${type}.png`, clip: { x: 140, y: 100, width: 360, height: 320 } });
    // and gone again, for the next
    await page.evaluate(({ i, kind }) => {
      const { G } = window.NS3D, w = G.world, e = w.entities.get(i);
      if (kind === 'praying') e.praying = 0;
      if (!e || ['priest', 'praying', 'geyser'].includes(kind)) return;
      if (e.kind === 'flyer' || e.kind === 'obelisk') { w.entities.delete(i); return; }
      window.NS3D.submit({ t: 'salvage', target: i });
      window.NS3D.stepWorld();
    }, { i: id, kind: type });
    void at;
  }
  return errors;
};

SCENARIOS.tiers = async () => {
  const { page, errors } = await open({ width: 1100, height: 700 });
  const shot = async (name) => { if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/${name}.png` }); };
  // the Settings' playtest settings of fire across levels, from the main menu: Spells reach the
  // cliff and an islet's shadow is 8 cells a level by default, said to be playtest settings; set to
  // the cliff stopping them and 6 cells, kept and taken by the next game
  await page.click('#modal button:has-text("Settings")');
  await page.waitForSelector('#stSpellShadow');
  const trial = await page.evaluate(() => ({
    spell: document.getElementById('stSpellShadow').value, islet: document.getElementById('stIsletShadow').value,
    choices: [...document.querySelectorAll('#stIsletShadow option')].map((o) => o.value).join(), text: document.getElementById('modalBox').textContent,
  }));
  if (trial.spell !== 'off' || trial.islet !== '8' || trial.choices !== '8,6,5' || !/Playtest: Spells/.test(trial.text) || !/playtest settings try out/.test(trial.text)) {
    throw new Error(`the playtest settings' defaults: ${JSON.stringify({ ...trial, text: trial.text.slice(0, 200) })}`);
  }
  await page.selectOption('#stSpellShadow', 'on');
  await page.selectOption('#stIsletShadow', '6');
  await page.click('#modal button:has-text("Save")');
  await page.waitForSelector('#skTheme');
  // a skirmish on tiered islands: Wind against Thunder on six islands
  await page.selectOption('#skTheme', 'wind');
  await page.selectOption('#skEnemy', 'thunder');
  await page.selectOption('#skIslands', '6');
  await page.selectOption('#skTiers', 'tiered');
  await page.fill('#skSeed', '5');
  await page.click('[data-start="skirmish"]');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent === 'Skirmish', null, { timeout: 20000 });
  const briefing = await page.evaluate(() => document.querySelector('#modal .text')?.textContent ?? '');
  if (!/three levels/.test(briefing)) throw new Error(`the briefing does not tell of the levels: ${briefing}`);
  await page.click('#modal button.main');
  // the islands stand on more than one level, from the start: at Normal both homes on the middle
  // one, an island above it and one below
  const start = await page.evaluate(() => {
    const { G, HEIGHTS } = window.NS3D, seen = new Set(), homes = [1, 2].map((p) => { const t = G.world.templeOf(p); return G.world.level[t.y * 256 + t.x]; });
    for (let i = 0; i < G.view.terrain.length; i++) if (G.view.terrain[i] === 1) seen.add(G.world.level[i]);
    return { on: HEIGHTS.on, tiered: G.world.tiered, levels: [...seen].sort(), active: HEIGHTS.active, homes, badge: document.getElementById('levelBadge').textContent };
  });
  if (!start.on || !start.tiered || start.levels.join() !== '-1,0,1' || start.homes.some((l) => l !== 0) || start.active !== 0 || !/level/.test(start.badge)) throw new Error(`not the levels asked for: ${JSON.stringify(start)}`);
  const taken = await page.evaluate(() => { const w = window.NS3D.G.world; return { spell: w.spellShadow, islet: w.isletShadow, nights: w.nights, share: w.nightShare }; });
  if (taken.spell !== true || taken.islet !== 6 || !taken.nights || taken.share !== 0.25) throw new Error(`the game did not take the playtest settings, or lost the others: ${JSON.stringify(taken)}`);
  /** Give the page some time, and then two frames: what shows is worked out as a frame is drawn, and
   * on a busy machine one can take longer than that time. */
  const framed = async (ms) => {
    await page.waitForTimeout(ms);
    await page.evaluate(() => new Promise((done) => { requestAnimationFrame(() => requestAnimationFrame(done)); }));
  };
  /** Point at a battlefield point (x, h, z in world cells and height) on the screen; where it is. */
  const pointAt = async (x, h, y) => {
    const at = await page.evaluate(([px, ph, py]) => {
      const { wx, wz } = window.NS3D, THREE = AFRAME.THREE, scene = document.querySelector('a-scene'), r = scene.canvas.getBoundingClientRect();
      const v = document.getElementById('world').object3D.localToWorld(new THREE.Vector3(wx(px), ph, wz(py))).project(scene.camera);
      return { x: r.left + (v.x + 1) / 2 * r.width, y: r.top + (1 - v.y) / 2 * r.height };
    }, [x, h, y]);
    await page.mouse.move(at.x, at.y);
    await framed(300);
    return at;
  };
  const look = async (x, y, h) => {
    await page.evaluate(([px, py, ph]) => {
      const { wx, wz } = window.NS3D, rig = document.getElementById('camera').components['orbit-rig'];
      rig.focus(wx(px), wz(py), 34, ph);
      rig.snap({});
      // the page draws only while something moves: put the camera there now
      rig.tick(performance.now(), 16);
      rig.el.object3D.updateMatrixWorld(true);
    }, [x, y, h]);
    await framed(1500);
  };
  // a bridge piece laid on the level above, as a player lays it: piece 1, E, the pointer near the
  // island's rim, where the piece snaps on, a click
  await page.evaluate(() => { const hand = window.NS3D.G.world.players.get(1).hand; hand.length = 0; for (const piece of [0, 1, 0, 1]) hand.push({ piece, age: 999 }); });
  await page.keyboard.press('1');
  // with a piece in hand on the middle level, every cliff's shadow shows through the rock: over the
  // sky about the islands a level up, and none with nothing in hand
  const band = async () => page.evaluate(() => {
    const c = document.querySelector('[ns-shadow]').components['ns-shadow'];
    return { shown: c.planes.map((m) => m.visible), band: [...c.band.counts], dead: [...c.dead.counts], through: c.planes.every((m) => !m.material.depthTest) };
  });
  await page.evaluate(() => { const { G } = window.NS3D, t = G.world.templeOf(1); G.hover = { x: t.x, y: t.y }; });
  await framed(400);
  const held = await band();
  if (!held.shown[1] || !(held.band[1] > 0) || !held.through) throw new Error(`no cliff's shadow shown on the middle level with a piece in hand: ${JSON.stringify(held)}`);
  await page.keyboard.press('e');
  await framed(300);
  const rim = await page.evaluate(() => {
    const { G, openEnds, HEIGHTS } = window.NS3D, t = G.world.templeOf(1);
    // a stretch of rim that faces open sky, three cells of it out from the ground
    const sky = (j) => [1, 2, 3].every((k) => G.view.terrain[(j.s[1] + (j.s[1] - j.e[1]) * k) * 256 + j.s[0] + (j.s[0] - j.e[0]) * k] === 0);
    const ends = openEnds().filter((j) => !j.bridge && sky(j)).sort((a, b) => Math.hypot(a.x - t.x - 4, a.y - t.y - 3) - Math.hypot(b.x - t.x - 4, b.y - t.y - 3));
    return { j: ends[0], active: HEIGHTS.active, badge: document.getElementById('levelBadge').textContent };
  });
  if (rim.active !== 1 || !/Upper/.test(rim.badge) || !rim.j) throw new Error(`E did not take the level up, or the island has no rim: ${JSON.stringify(rim)}`);
  await look(rim.j.x, rim.j.y, rim.j.h);
  const aimed = await pointAt(rim.j.x + 0.6, rim.j.h, rim.j.y + 0.4);
  const first = await page.evaluate(() => {
    const { snapPiece, G } = window.NS3D, s = snapPiece(G.ray);
    return s && { x: s.x, y: s.y, rot: s.rot, joint: s.joint, grid: document.querySelector('[ns-placement]').components['ns-placement'].grid.visible, tip: document.getElementById('tip').textContent };
  });
  if (!first || !first.grid || !/upper level/.test(first.tip)) throw new Error(`a piece pointed at the island's rim did not snap onto it: ${JSON.stringify({ rim, first })}`);
  await shot('tiers-placing');
  const lifts0 = await page.evaluate(() => window.NS3D.HEIGHTS.lifts.length);
  await page.mouse.click(aimed.x, aimed.y);
  await page.evaluate(() => { const { stepWorld } = window.NS3D; stepWorld(); stepWorld(); });
  await page.waitForFunction((n) => window.NS3D.HEIGHTS.lifts.length > n, lifts0, { timeout: 5000 }).catch(() => {});
  const laid = await page.evaluate(([x, y]) => {
    const { G, HEIGHTS } = window.NS3D, i = y * 256 + x;
    const bridges = [];
    for (let k = 0; k < G.view.terrain.length; k++) if (G.view.terrain[k] >= 2 && G.view.terrain[k] <= 4 && G.view.owner[k] === 1) bridges.push([k % 256, Math.floor(k / 256), G.world.level[k]]);
    return { terrain: G.view.terrain[i], level: G.world.level[i], lifts: HEIGHTS.lifts.length, bridges: bridges.slice(0, 8), hand: G.world.players.get(1).hand.length, tool: G.tool };
  }, [first.joint.s[0], first.joint.s[1]]);
  if (laid.terrain < 2 || laid.terrain > 4 || laid.level !== 1 || laid.lifts <= lifts0) throw new Error(`the piece was not laid snapped to the rim on the upper level, with a lift: ${JSON.stringify({ first, laid })}`);
  // a second piece snaps onto the open end of the first: pointed at its marker, clicked
  await page.keyboard.press('1');
  const end = await page.evaluate(([sx, sy]) => {
    const { openEnds } = window.NS3D;
    return openEnds().filter((j) => j.bridge).sort((a, b) => Math.hypot(a.x - sx, a.y - sy) - Math.hypot(b.x - sx, b.y - sy))[0];
  }, first.joint.s);
  if (!end) {
    throw new Error(`the new bridge has no open end: ${JSON.stringify(await page.evaluate(([sx, sy]) => {
      const { G, openEnds } = window.NS3D, i = sy * 256 + sx;
      return { terrain: G.view.terrain[i], links: G.view.links[i], owner: G.view.owner[i], ends: openEnds().filter((j) => Math.abs(j.x - sx) < 3 && Math.abs(j.y - sy) < 3), connected: window.NS3D.NS.connectedToTemple(G.view, 1)?.[i] };
    }, first.joint.s))}`);
  }
  await look(end.x, end.y, end.h);
  const aimed2 = await pointAt(end.x + 0.5, end.h + 0.75, end.y - 0.3);
  const second = await page.evaluate(() => { const { snapPiece, G } = window.NS3D, s = snapPiece(G.ray); return s && { x: s.x, y: s.y, rot: s.rot, joint: s.joint }; });
  if (!second || !second.joint.bridge || second.joint.s[0] !== end.s[0] || second.joint.s[1] !== end.s[1]) throw new Error(`a piece pointed at the bridge's end did not snap onto it: ${JSON.stringify({ end, second })}`);
  await page.mouse.click(aimed2.x, aimed2.y);
  await page.evaluate(() => { const { stepWorld } = window.NS3D; stepWorld(); stepWorld(); });
  const joined = await page.evaluate(([x, y]) => window.NS3D.G.view.terrain[y * 256 + x], end.s);
  if (joined < 2 || joined > 4) throw new Error(`the second piece did not join the first bridge's end: ${JSON.stringify({ end, second, joined })}`);
  await page.keyboard.press('Escape');
  const want = 1;
  // a Golem rides the lift: drawn between the levels on the way, the car with it; a hit on him
  // half way is the lift's, whose bar shows what is left of it
  const ride = await page.evaluate(async () => {
    const { G, NS, HEIGHTS, submit, stepWorld } = window.NS3D, lift = HEIGHTS.lifts[HEIGHTS.lifts.length - 1];
    let hit = null;
    G.paused = true;
    const land = G.view.terrain[lift.b] === 1 ? lift.b : lift.a, deck = land === lift.a ? lift.b : lift.a;
    const golem = G.world.spawnTransport('sunwalker', 1, land % 256, Math.floor(land / 256));
    submit({ t: 'moveTransport', transport: golem.id, x: deck % 256, y: Math.floor(deck / 256) });
    const seen = [];
    const there = () => golem.x === deck % 256 && golem.y === Math.floor(deck / 256);
    for (let i = 0; i < 120 && !there(); i++) {
      stepWorld();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const el = document.querySelector('[ns-units]').components['ns-units'].byId.get(golem.id);
      if (el) seen.push({ y: el.object3D.position.y, car: document.getElementById('terrain')?.components['ns-terrain']?.cars.get(lift.key) });
      if (!hit && G.world.liftLevels(golem) > 0 && seen.length > 3) {
        const hp = golem.hp;
        NS.damage(G.world, 2, golem, 150);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        hit = { rider: hp - golem.hp, lift: G.world.lifts.get(lift.key), bar: !!document.getElementById('terrain')?.components['ns-terrain']?.bars?.get(lift.key)?.group.visible };
      }
    }
    G.paused = false;
    return { low: lift.low, high: lift.high, seen, rode: there(), hit };
  });
  if (!ride.hit || ride.hit.rider !== 0 || ride.hit.lift !== 250 || !ride.hit.bar) throw new Error(`a hit on a lift's rider: ${JSON.stringify(ride.hit)}`);
  const between = ride.seen.filter((s) => s.y > ride.low + 0.5 && s.y < ride.high - 0.5);
  if (!between.length || between.some((s) => s.car === undefined || Math.abs(s.car - s.y) > 0.01)) throw new Error(`no ride drawn on the lift: ${JSON.stringify({ ...ride, seen: ride.seen.slice(0, 6) })}`);
  await page.keyboard.press('Escape');
  const empty = await band();
  if (empty.shown.some(Boolean)) throw new Error(`a cliff's shadow shown with nothing in hand or selected: ${JSON.stringify(empty)}`);
  // fire across levels, on a cliff laid in an empty stretch of sky: an island a level up and from
  // its foot a bridge on the middle level. A Sun Cannon of the player's on the rim, selected: its
  // ring on the bridge begins 8 cells out, at the shadow's edge, and the 8 cells under it show red
  // through the rock. An enemy Golem out on the bridge past the shadow: the gun's aim at it in five
  // pips under its bar, the fifth lit red before the shell that strays; that shell drawn coming
  // down 2 cells to the side, over the sky, and falling on into the Storm, with a thud
  const cliff = await page.evaluate(() => {
    const { G, NS } = window.NS3D, w = G.world, N = NS.W;
    G.paused = true;
    const clear = (x0, y0) => {
      for (let y = y0 - 3; y < y0 + 23; y++) for (let x = x0 - 3; x < x0 + 43; x++) if (w.terrain[y * N + x] !== 0 || w.occupant[y * N + x]) return false;
      return true;
    };
    let at = null;
    for (let y0 = 8; y0 < N - 30 && !at; y0 += 2) for (let x0 = 8; x0 < N - 50 && !at; x0 += 2) if (clear(x0, y0)) at = [x0, y0];
    if (!at) return null;
    const [x0, y0] = at;
    const lay = (xa, ya, xb, yb, level, terrain) => {
      for (let y = ya; y < yb; y++) for (let x = xa; x < xb; x++) { const i = y * N + x; w.terrain[i] = terrain; w.owner[i] = 0; w.links[i] = 0; w.level[i] = level; }
    };
    lay(x0, y0, x0 + 10, y0 + 20, 1, 1);
    lay(x0 + 10, y0 + 9, x0 + 40, y0 + 10, 0, 2);
    w.invalidateTerrain();
    const gun = w.spawnBuilding('suncannon', 1, x0 + 7, y0 + 8, 1);
    gun.rising = 0;
    const golem = Object.assign(w.spawnTransport('sunwalker', 2, x0 + 20, y0 + 9), { hp: 1e6, hpMax: 1e6 });
    G.selected = gun.id;
    return { x0, y0, gun: gun.id, golem: golem.id };
  });
  if (!cliff) throw new Error('no stretch of empty sky to lay a cliff in');
  await framed(600);
  const sheet = await page.evaluate(({ gun }) => {
    const { G, reachOf } = window.NS3D, b = G.world.entities.get(gun), below = reachOf(G.world.def(b.type), b.x, b.y, b.facing, b.owner, b).find((s) => s.level === 0);
    return { cells: below ? [...below.mask.cells.slice(0, 10)].join('') : null };
  }, cliff);
  const dead = await band();
  if (sheet.cells !== '2222222211' || !dead.shown[1] || dead.dead[1] !== 8 || dead.shown[0] || dead.shown[2]) throw new Error(`a gun's ring below and its dead ground: ${JSON.stringify({ sheet, dead })}`);
  if (process.env.SHOT) {
    await look(cliff.x0 + 16, cliff.y0 + 9, 4);
    await shot('tiers-shadow');
  }
  const stray = await page.evaluate(async ({ gun, golem }) => {
    const { G, stepWorld, flushPendingAi } = window.NS3D, w = G.world;
    const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const step = () => { if (!stepWorld()) { flushPendingAi(); stepWorld(); } };
    const b = w.entities.get(gun), unit = () => document.querySelector('[ns-units]').components['ns-units'].byId.get(gun)?.components['ns-unit'];
    const effects = document.querySelector('[ns-effects]').components['ns-effects'], sound = document.querySelector('a-scene').systems['ns-sound'];
    for (let i = 0; i < 200 && !w.shots.some((s) => s.gun.id === gun); i++) step();
    if (b.target !== golem) return { target: b.target };
    // four shells down a level: the next strays
    w.aim.set(gun, 96);
    await frames();
    const pips = { ...unit()?.pips?.userData, shown: !!unit()?.pips?.visible };
    let missed = null, drawn = false;
    for (let i = 0; i < 400 && (!missed || w.shots.includes(missed)); i++) {
      step();
      missed ??= w.shots.find((s) => s.gun.id === gun && s.miss) ?? null;
      if (missed) {
        await frames();
        drawn ||= [...effects.inFlight.values()].some((f) => f.miss);
      }
    }
    await frames();
    return { target: b.target, pips, missed: missed && { x: missed.x, y: missed.y }, drawn, landed: effects.strays.at(-1), heard: sound.played.includes('thud'), aim: w.aim.get(gun) };
  }, cliff);
  const side = stray.missed && Math.abs(stray.missed.y - (cliff.y0 + 9)) === 2 && stray.missed.x === cliff.x0 + 20;
  if (stray.target !== cliff.golem || !stray.pips.shown || stray.pips.n !== 5 || stray.pips.filled !== 4 || !stray.pips.next || !side || !stray.drawn
    || !stray.landed?.sky || stray.landed.x !== stray.missed.x || !stray.heard) throw new Error(`a shell fired down a level that strays: ${JSON.stringify({ cliff, stray })}`);
  await page.evaluate(() => { const { G } = window.NS3D; G.selected = null; G.paused = false; });
  // both sides play for a while, so that bridges reach out between the islands
  await page.evaluate(() => { window.mine = window.NS3D.NS.createAiMemory(31); });
  for (let k = 0; k < 14; k++) {
    await page.evaluate(() => {
      const { G, NS, stepWorld, flushPendingAi, submit } = window.NS3D;
      G.worker?.terminate();
      G.worker = null;
      for (let i = 0; i < 300 && !G.ended; i++) {
        if (G.world.tick % 60 === 7) for (const c of NS.aiMove(G.view, { player: 1, difficulty: 'hard' }, window.mine, () => {})) submit(c);
        if (!stepWorld()) { flushPendingAi(); stepWorld(); }
      }
    });
    await page.waitForTimeout(150);
  }
  await page.evaluate(() => { window.NS3D.G.paused = true; });
  await framed(1500);
  // everything stands on its ground: buildings exactly, carriers on the ground under them (or on a lift)
  const stand = await page.evaluate(() => {
    const { G, HEIGHTS, groundAt } = window.NS3D, units = document.querySelector('[ns-units]').components['ns-units'];
    const off = [];
    let raised = 0;
    for (const e of G.view.entities.values()) {
      const el = units.byId.get(e.id);
      if (!el || (e.kind !== 'building' && e.kind !== 'transport') || e.aloft || e.path?.length) continue;
      if (e.kind === 'transport' && window.NS3D.NS.flies(G.world.def(e.type))) continue;
      const p = el.object3D.position, ground = groundAt(e.x + 0.5, e.y + 0.5);
      if (Math.abs(p.y - ground) > 0.02) off.push({ type: e.type, y: p.y, ground });
      if (Math.abs(p.y) > 1) raised++; // on the level above or below
    }
    return { off, raised, lifts: HEIGHTS.lifts.length };
  });
  if (stand.off.length) throw new Error(`units off their ground: ${JSON.stringify(stand)}`);
  // a click on a raised island picks the cell under the cursor there, not one behind it
  const picks = await page.evaluate(() => {
    const { G, groundAt, groundCell, wx, wz } = window.NS3D, THREE = AFRAME.THREE, scene = document.querySelector('a-scene');
    const t = G.world.templeOf(1) ?? G.world.templeOf(2), cam = scene.camera, ray = new THREE.Raycaster(), wrong = [];
    const rig = document.getElementById('camera').components['orbit-rig'];
    rig.focus(wx(t.x + 4), wz(t.y + 3), 30, groundAt(t.x, t.y));
    rig.snap({});
    rig.tick(performance.now(), 16);
    rig.el.object3D.updateMatrixWorld(true);
    let tried = 0;
    for (let y = t.y - 10; y < t.y + 12; y += 3) {
      for (let x = t.x - 10; x < t.x + 14; x += 3) {
        const i = y * 256 + x;
        const home = G.world.level[t.y * 256 + t.x] * 8;
        if (G.view.terrain[i] !== 1 || G.world.level[i] * 8 !== home) continue;
        const p = new THREE.Vector3(wx(x + 0.5), home, wz(y + 0.5));
        const ndc = document.getElementById('world').object3D.localToWorld(p.clone()).project(cam);
        if (Math.abs(ndc.x) > 0.95 || Math.abs(ndc.y) > 0.95) continue;
        ray.setFromCamera(new THREE.Vector2(ndc.x, ndc.y), cam);
        const c = groundCell(ray.ray);
        tried++;
        if (!c || c.x !== x || c.y !== y) wrong.push({ x, y, got: c });
      }
    }
    return { tried, wrong };
  });
  if (picks.tried && picks.wrong.length > picks.tried / 5) throw new Error(`clicks on high ground pick other cells: ${JSON.stringify(picks)}`);
  if (process.env.SHOT) {
    // in 3D: the whole map, the home island, and the first lift close up
    await page.evaluate(() => document.querySelector('a-scene').systems['ns-art'].setMode('models'));
    const lift = await page.evaluate(() => {
      // the lift nearest the player's Temple
      const { G, HEIGHTS } = window.NS3D, t = G.world.templeOf(1) ?? G.world.templeOf(2);
      const l = [...HEIGHTS.lifts].sort((a, b) => Math.hypot(a.x - t.x, a.y - t.y) - Math.hypot(b.x - t.x, b.y - t.y))[0];
      return l ? [l.x, l.y, (l.low + l.high) / 2] : null;
    });
    for (const [name, r, th, ph, at] of [['tiers-map', 160, 0.7, 1.15, 'middle'], ['tiers-home', 45, 0.5, 1.0, null], ['tiers-lift', 30, 0.9, 1.2, lift]]) {
      await page.evaluate(([r2, th2, ph2, there]) => {
        const { G, groundAt, wx, wz, origin } = window.NS3D, t = G.world.templeOf(1) ?? G.world.templeOf(2), rig = document.getElementById('camera').components['orbit-rig'];
        const [x, y, h] = there === 'middle' ? [origin.x, origin.z, 0] : there ?? [t.x + 4, t.y + 3, groundAt(t.x + 0.5, t.y + 0.5)];
        rig.focus(wx(x), wz(y), r2, h);
        rig.goal.th = th2;
        rig.goal.ph = ph2;
      }, [r, th, ph, at]);
      await page.waitForTimeout(2500);
      await shot(name);
    }
  }
  console.log(`  levels ${start.levels.join(' ')} (homes on the middle), the playtest settings taken (Spells stopped by a cliff, an islet's shadow of ${taken.islet}), pieces snapped to the rim on level ${want} and to its end, a ride drawn in ${between.length} frames (a hit on the rider the lift's: ${ride.hit.lift} left), a cliff's shadow over ${held.band[1]} cells of the middle level with a piece in hand, a gun's dead ground of ${dead.dead[1]} cells, a stray shell drawn falling into the Storm and heard, ${stand.lifts} lifts, ${stand.raised} raised units, ${picks.tried - picks.wrong.length}/${picks.tried} picks`);
  return errors;
};

SCENARIOS.night = async () => {
  const { page, errors } = await open({ width: 1100, height: 700 });
  const shot = async (name) => { if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/${name}.png` }); };
  // Settings, from the main menu: day and night on, a quarter less reach by default; set it to 40%
  await page.click('#modal button:has-text("Settings")');
  await page.waitForSelector('#stNightReach');
  const defaults = await page.evaluate(() => ({ nights: document.getElementById('stNights').value, reach: document.getElementById('stNightReach').value }));
  if (defaults.nights !== 'on' || defaults.reach !== '25') throw new Error(`the settings' defaults are not day and night on, -25%: ${JSON.stringify(defaults)}`);
  await page.selectOption('#stNightReach', '40');
  await page.click('#modal button:has-text("Save")');
  await page.waitForSelector('#skTheme');
  await page.selectOption('#skTheme', 'rain');
  await page.selectOption('#skEnemy', 'thunder');
  await page.fill('#skSeed', '7');
  await page.click('[data-start="skirmish"]');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent === 'Skirmish', null, { timeout: 20000 });
  await page.click('#modal button.main');
  const day = await page.evaluate(() => ({ nights: window.NS3D.G.world.nights, share: window.NS3D.G.world.nightShare, night: window.NS3D.G.world.isNight(), clock: document.getElementById('daytime').textContent, shown: !document.getElementById('daytime').hidden }));
  if (!day.nights || day.share !== 0.4 || day.night || !day.shown || !day.clock.includes('☀')) throw new Error(`the game did not take the settings, or does not begin by day: ${JSON.stringify(day)}`);
  // on to the night: the clock turns to the moon, a word at nightfall, the sky and the light go dark
  await page.evaluate(async () => {
    const { G, NS, stepWorld, flushPendingAi } = window.NS3D;
    G.paused = true;
    while (G.world.tick < (NS.DAY_SECONDS + 40) * NS.TPS) {
      for (let i = 0; i < 300; i++) if (!stepWorld()) { flushPendingAi(); stepWorld(); }
      await new Promise((r) => setTimeout(r, 0));
    }
    G.paused = false;
  });
  await page.waitForFunction(() => document.getElementById('daytime').textContent.includes('🌑') && document.querySelector('a-sky').getObject3D('mesh').material.uniforms.night.value > 0.99, null, { timeout: 20000 }).catch(() => {});
  const night = await page.evaluate(() => {
    const sun = document.getElementById('sun').getObject3D('light'), sky = document.querySelector('a-sky').getObject3D('mesh').material;
    return {
      night: window.NS3D.G.world.isNight(), clock: document.getElementById('daytime').textContent,
      log: [...document.querySelectorAll('#logList li')].map((li) => li.textContent).join(' | '),
      sun: sun.intensity, sky: sky.uniforms.night.value, moon: sky.uniforms.moon.value,
    };
  });
  // the first night has a new moon: the clock shows it, the sky draws it, the log names it
  if (!night.night || !night.clock.includes('🌑') || !/Night falls under a new moon: guns reach 40% less/.test(night.log) || night.sun > 1 || night.sky < 0.99 || night.moon !== 0) throw new Error(`no night under a new moon: ${JSON.stringify(night)}`);
  // a Rain player's Ice Cannon reaches 40% less out in the dark, as far as by day in the Temple's
  // Energy ring, which lights it; the tip gives a gun's multipliers on the enemy Priest
  const guns = await page.evaluate(() => {
    const { G, NS, reachOf, hitText } = window.NS3D;
    const t = G.world.templeOf(NS.ME), def = G.world.def('raincannon');
    const line = (x, y) => { const p = reachOf(def, x, y, 1).find((s) => s.kind === 'fire').poly; return p[1][0] - p[0][0]; };
    const priest = G.world.priestOf(2), at = { kind: 'building', owner: NS.ME, x: priest.x - 6, y: priest.y, fx: 2, fy: 2 };
    return {
      dark: line(t.x + 40, t.y), lit: line(t.x + t.fx + 1, t.y), range: def.range,
      siege: hitText(G.world, { ...at, type: 'suncannon' }, priest), rain: hitText(G.world, { ...at, type: 'raincannon' }, priest),
    };
  });
  if (guns.dark !== Math.round(guns.range * 0.6) || guns.lit !== guns.range) throw new Error(`a gun's ring at night: ${JSON.stringify(guns)}`);
  if (guns.siege !== '×0.5 vs units · at most 35 a hit' || guns.rain !== '×0.9 Rain under a new moon · at most 35 a hit') throw new Error(`a gun's multipliers: ${JSON.stringify(guns)}`);
  if (process.env.SHOT) {
    await page.evaluate(() => document.querySelector('a-scene').systems['ns-art'].setMode('models'));
    await page.keyboard.press('g');
    await page.waitForTimeout(1500);
    await shot('night');
    // an Ice Cannon about to be laid at night: as far as by day in the Temple's Energy ring, less
    // out of it
    for (const [name, dx] of [['lit', 1], ['dark', 22]]) {
      await page.evaluate((far) => {
        const { G, NS, game, wx, wz } = window.NS3D;
        const t = G.world.templeOf(NS.ME);
        game.setTool({ kind: 'build', type: 'raincannon' });
        G.facing = 1;
        G.hover = { x: t.x + t.fx + far, y: t.y };
        document.getElementById('camera').components['orbit-rig'].focus(wx(t.x + 22), wz(t.y), 75);
      }, dx);
      await page.waitForTimeout(2000);
      await shot(`night-reach-${name}`);
    }
    await page.evaluate(() => window.NS3D.game.setTool({ kind: 'select' }));
    // the moon in each phase, close up: the sky's moon uniform set by hand, the camera turned to it
    // (the sky is drawn mirrored, x to -x: the moon is opposite the sun's direction in its uniform)
    await page.evaluate(() => {
      document.getElementById('sun').components['ns-sun'].pause();
      for (const el of document.body.children) if (el.tagName !== 'A-SCENE') el.style.display = 'none';
      const cam = document.getElementById('camera');
      cam.components['orbit-rig'].enabled = false;
      cam.setAttribute('camera', 'fov', 6);
      const o = cam.object3D, d = new window.AFRAME.THREE.Vector3(-0.53, 0.71, -0.41).normalize();
      o.position.set(0, 20, 0);
      o.lookAt(d.multiplyScalar(100).add(o.position));
      o.rotateY(Math.PI);
    });
    for (const [phase, name] of ['new', 'first-quarter', 'full', 'third-quarter'].entries()) {
      await page.evaluate((p) => { document.querySelector('a-sky').getObject3D('mesh').material.uniforms.moon.value = p; }, phase);
      await page.waitForTimeout(400);
      await shot(`moon-${phase}-${name}`);
    }
  }
  console.log(`  night: ${night.clock.trim()} to dawn under a new moon, the sun at ${night.sun.toFixed(2)}; an Ice Cannon reaches ${guns.dark} in the dark, ${guns.lit} in the Temple's ring; ${guns.siege}`);
  return errors;
};

SCENARIOS.levels = async () => {
  const { page, errors } = await open();
  // each choice of level has its line, and the mission is played at the level chosen for it
  const notes = await page.evaluate(() => [document.getElementById('msLevelNote').textContent, document.getElementById('skLevelNote').textContent]);
  if (notes.some((t) => t.length < 20)) throw new Error(`a level has no description: ${JSON.stringify(notes)}`);
  await page.selectOption('#msLevel', 'hard');
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  // How to play lists every Spell with what it does
  const spells = await page.evaluate(() => {
    document.querySelector('a-scene').systems['ns-game'].hud.howToPlay();
    const rows = [...document.querySelectorAll('#modal table.spells tbody tr')];
    return { rows: rows.length, empty: rows.filter((r) => (r.children[1]?.textContent ?? '').length < 20).length };
  });
  if (spells.rows < 19 || spells.empty) throw new Error(`How to play does not describe every Spell: ${JSON.stringify(spells)}`);
  if (process.env.SHOT) {
    await page.evaluate(() => document.querySelector('#modal table.spells').scrollIntoView());
    await page.screenshot({ path: process.env.SHOT.replace(/\.png$/, '-spells.png') });
  }
  await page.evaluate(() => document.querySelector('a-scene').systems['ns-game'].hud.menu());
  await page.selectOption('#msLevel', 'hard');
  const hard = await page.evaluate(() => document.getElementById('msLevelNote').textContent);
  if (hard === notes[0]) throw new Error('the description did not follow the level chosen');
  await startMission(page);
  const got = await page.evaluate(() => {
    const { G, NS } = window.NS3D;
    return { level: G.options.difficulty, setup: G.setup.difficulty, normal: NS.DIFFICULTY.normal.moveSeconds, hard: NS.DIFFICULTY.hard.moveSeconds };
  });
  if (got.level !== 'hard' || got.setup !== 'hard') throw new Error(`the mission is not played at Hard: ${JSON.stringify(got)}`);
  // the choice is remembered for the next visit to the menu
  const kept = await page.evaluate(() => localStorage.getItem('netstorm-3d:mission-level'));
  if (kept !== 'hard') throw new Error(`the mission's level was not kept: ${kept}`);
  return errors;
};

SCENARIOS.skirmish = async () => {
  const { page, errors } = await open();
  // a skirmish from the menu: Thunder against Wind on four islands, a fixed map
  await page.selectOption('#skTheme', 'thunder');
  await page.selectOption('#skEnemy', 'wind');
  await page.selectOption('#skIslands', '4');
  await page.fill('#skSeed', '7');
  await page.click('[data-start="skirmish"]');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent === 'Skirmish', null, { timeout: 20000 }).catch(async (e) => {
    throw new Error(`no skirmish briefing; the page shows "${await page.evaluate(() => document.querySelector('#modal h2')?.textContent)}", ${JSON.stringify(await page.evaluate(() => window.NS3D.G.setup))}; ${errors.join('; ')}`);
  });
  await page.click('#modal button.main');
  const start = await page.evaluate(() => {
    const { G } = window.NS3D;
    return { mission: G.mission, theme: G.world.players.get(1).theme, enemy: G.world.players.get(2).theme, buildings: [...G.view.entities.values()].filter((e) => e.kind === 'building' && e.owner === 2).length };
  });
  if (start.mission !== null || start.theme !== 'thunder' || start.enemy !== 'wind') throw new Error(`not the skirmish asked for: ${JSON.stringify(start)}`);
  // the map has Residences, which the rules keep free of building, and greenery on its islands
  const homes = await page.evaluate(() => {
    const { G } = window.NS3D, [x, y] = G.world.residences[0] ?? [];
    return { count: G.world.residences.length, onOne: x === undefined ? null : G.view.canBuild({ player: 1, type: 'altar', x, y }),
      decor: document.getElementById('decor').object3D.children[0]?.children.length ?? 0 };
  });
  if (!homes.count || homes.onOne !== 'blocked' || !homes.decor) throw new Error(`no Residences, or one can be built on, or no greenery: ${JSON.stringify(homes)}`);
  // the player knows the Thunder units, and a Thunder Workshop has them to make
  const thunder = await page.evaluate(() => {
    const { G, NS } = window.NS3D, w = G.world, t = w.templeOf(1), def = w.def('thunderfactory');
    let at;
    for (let y = t.y - 14; y < t.y + 18 && !at; y++) for (let x = t.x - 14; x < t.x + 22 && !at; x++) {
      const a = NS.anchorFor(def, x, y);
      if (!G.view.canBuild({ player: 1, type: 'thunderfactory', ...a })) at = a;
    }
    const shop = w.spawnBuilding('thunderfactory', 1, at.x, at.y, 0);
    shop.rising = 0;
    const offers = [...w.players.get(1).tech].filter((id) => w.def(id)?.theme === 'thunder' && NS.takesSlot(w.def(id))
      && NS.canProduce(G.view, { player: 1, workshop: shop.id, type: id }) === null);
    window.NS3D.submit({ t: 'salvage', target: shop.id }); // and gone again
    return offers;
  });
  if (thunder.length < 2) throw new Error(`a Thunder Workshop has nothing to make: ${JSON.stringify(thunder)}`);
  // the computer plays its side for five minutes of game time
  await fastForward(page, 3000);
  await page.waitForTimeout(1500);
  const after = await page.evaluate(() => {
    const { G } = window.NS3D, all = [...G.view.entities.values()];
    return {
      buildings: all.filter((e) => e.kind === 'building' && e.owner === 2).length,
      bridges: Array.from(G.view.terrain).filter((t) => t >= 2 && t <= 4).length,
      units: document.querySelectorAll('[ns-unit]').length,
      goal: document.getElementById('goalText').textContent,
    };
  });
  if (after.buildings <= start.buildings && after.bridges === 0) throw new Error(`the computer did nothing: ${JSON.stringify(after)}`);
  if (!after.goal) throw new Error('no next step shown');
  return errors;
};

/**
 * Shadows, on the largest map there is: nine islands on three levels. Under the fog the plants it
 * hides are not drawn, and those that are stand where they should. In battle the shadow map, most of
 * it kept in a cache, stays the one three.js would draw; and also when what the cache holds is
 * hidden, moved, bent or taken away, when a bridge is laid beyond the sun's box (which grows to take
 * it in), and when the graphics card drops the page and takes it back.
 */
SCENARIOS.shadows = async () => {
  const { page, errors } = await open({ width: 1000, height: 760 });
  await page.selectOption('#skIslands', '9');
  await page.selectOption('#skTiers', 'tiered');
  await page.fill('#skSeed', '5');
  await page.click('[data-start="skirmish"]');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent === 'Skirmish', null, { timeout: 20000 });
  await page.click('#modal button.main');
  await page.waitForTimeout(800);
  const plants = () => page.evaluate(() => {
    const M = new AFRAME.THREE.Matrix4(), out = { all: 0, shown: 0, drawn: 0, astray: 0 };
    for (const { mesh, items } of Object.values(document.getElementById('decor').components['ns-decor'].meshes)) {
      const shown = items.filter((it) => !it.hidden);
      out.all += items.length;
      out.shown += shown.length;
      out.drawn += mesh.visible ? mesh.count : 0;
      shown.forEach((it, n) => { mesh.getMatrixAt(n, M); const e = M.elements; if (n >= mesh.count || Math.hypot(e[12] - it.x, e[14] - it.z) > 0.01 || Math.abs(Math.hypot(e[0], e[1], e[2]) - it.scale) > 0.01) out.astray++; });
    }
    return out;
  });
  const start = await plants();
  if (!start.shown || start.shown > start.all / 2 || start.drawn !== start.shown || start.astray) throw new Error(`the plants under the fog: ${JSON.stringify(start)}`);
  await fastForward(page, 1500);
  // his Priest set down by the enemy's Temple explores that island: its plants are drawn too
  await page.evaluate(() => {
    const { G, NS, stepWorld } = window.NS3D, foe = G.world.templeOf(2);
    Object.assign(G.world.priestOf(NS.ME), { x: foe.x - 5, y: foe.y + 2, path: [] });
    stepWorld();
  });
  await page.waitForFunction((was) => Object.values(document.getElementById('decor').components['ns-decor'].meshes).reduce((n, { mesh }) => n + (mesh.visible ? mesh.count : 0), 0) > was,
    start.drawn, { timeout: 30000 }).catch(() => {});
  const later = await plants();
  if (!(later.shown > start.shown) || later.drawn !== later.shown || later.astray) throw new Error(`the plants of an island newly explored: ${JSON.stringify(later)}`);
  const battle = await shadowsTrue(page, 'a battle on nine islands', { times: 6 });
  if (battle.kept < 40) throw new Error(`hardly anything is kept in the cache: ${JSON.stringify(battle)}`);
  // the bridges and the lifts are written again all the time: while they stand where they stood, they stay in the cache
  await shadowsTrue(page, 'the bridges written again where they stand', { times: 3, frames: 16, meddle: (cache, n) => {
    const { deck, liftPost, liftCar } = document.getElementById('terrain').components['ns-terrain'], { stats } = cache;
    window.NS3D.G.paused = n < 2;
    if (n === 0) { cache.forget(); return; }
    if (![deck, liftPost, liftCar].every((o) => cache.found.find((c) => c.o === o)?.kept)) throw new Error(`the bridges and the lifts are not kept in the cache: ${JSON.stringify(stats)}`);
    if (n === 1) { cache.before = stats.rebuilt; document.querySelector('a-scene').emit('ns-terrain'); }
    if (n === 2 && stats.rebuilt !== cache.before) throw new Error(`the bridges have left the cache without moving: ${JSON.stringify(stats)}`);
  } });
  // what the cache holds meddled with, one after the other: each time the very next map must be right
  await shadowsTrue(page, 'what was kept is meddled with', { times: 8, frames: 1, meddle: (cache, n) => {
    // the plants, and one still part after another of what stands on the islands
    const decor = document.getElementById('decor').object3D, onUnit = (o) => { while (o && !o.el) o = o.parent; return !!o?.el?.components['ns-unit']; };
    const part = cache.found.find((c) => c.kept && c.o.parent && onUnit(c.o));
    if (n < 4 && !part) throw new Error('no part of a unit is kept to meddle with');
    if (n === 4 && !cache.found.some((c) => c.kept && c.o.parent?.parent === decor)) throw new Error('no plants are kept to meddle with');
    if (n === 0) part.o.visible = false;
    if (n === 1) part.o.scale.multiplyScalar(3);
    if (n === 2) part.o.removeFromParent();
    if (n === 3) { part.o.geometry = part.o.geometry.clone(); const p = part.o.geometry.attributes.position; for (let i = 0; i < p.count; i++) p.setY(i, p.getY(i) + 2); p.needsUpdate = true; }
    if (n === 4) decor.position.x = 5;
    if (n === 5) decor.position.x = 0;
    if (n === 6) decor.visible = false;
    if (n === 7) decor.visible = true;
  } });
  // a bridge out to the edge of the map: the one that ends furthest beyond the sun's box
  const reach = () => page.evaluate(() => { const { box } = document.getElementById('sun').components['ns-sun']; return [box.min.x, box.max.x, box.min.y, box.max.y].map(Math.round); });
  const before = await reach();
  const beyond = await page.evaluate(() => {
    const { G, wx, wz, stepWorld } = window.NS3D, w = G.world, N = 256, at = new AFRAME.THREE.Vector3(), cam = document.getElementById('sun').getObject3D('light').shadow.camera;
    let best = null;
    for (let y = 1; y < N - 1; y++) for (let x = 1; x < N - 1; x++) if (w.terrain[y * N + x] === 1) for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const n = dx ? (dx > 0 ? N - 2 - x : x - 1) : dy > 0 ? N - 2 - y : y - 1;
      at.set(wx(x + dx * n), 0, wz(y + dy * n)).project(cam);
      const far = Math.max(Math.abs(at.x), Math.abs(at.y));
      if (n > 1 && far > (best?.far ?? 0)) best = { x, y, dx, dy, n, far };
    }
    const { x, y, dx, dy, n, far } = best;
    for (let k = 1; k <= n; k++) { const i = (y + dy * k) * N + x + dx * k; if (w.terrain[i]) continue; w.terrain[i] = 2; w.owner[i] = 1; w.links[i] = dx ? 10 : 5; w.level[i] = w.level[y * N + x]; }
    w.invalidateTerrain();
    stepWorld();
    return far;
  });
  if (!(beyond > 1)) throw new Error(`no bridge would leave the sun's box: ${beyond}`);
  await page.waitForFunction((was) => { const { box } = document.getElementById('sun').components['ns-sun']; return [box.min.x, box.max.x, box.min.y, box.max.y].map(Math.round).join() !== was; },
    before.join(), { timeout: 30000 }).catch(() => { throw new Error(`the sun's box did not grow: ${before}`); });
  const after = await reach();
  if (!(after[1] > before[1] || after[3] > before[3] || after[0] < before[0] || after[2] < before[2])) throw new Error(`the sun's box shrank: ${before} to ${after}`);
  const wider = await shadowsTrue(page, 'a bridge to the edge of the map');
  await dropGraphics(page);
  await shadowsTrue(page, 'the graphics context lost and restored');
  console.log(`  plants drawn: ${start.drawn} of ${start.all} under the fog, ${later.drawn} later; the shadow map ${battle.map}, ${battle.kept} casters kept and ${battle.loose} drawn each time, the same as drawn in full; so with what was kept hidden, moved, bent, taken away; a bridge to the map's edge took the sun's box from ${before} to ${after} (${wider.map}); and after a lost context`);
  return errors;
};

/**
 * The fog of war (src/fog.js): a skirmish begins with only the home island and its shore explored;
 * the enemy's Temple is neither drawn, hovered, clicked nor on the minimap, the dark haze lies over
 * its island, and the trees there are not drawn; his Priest set down beside it explores it: the haze
 * thins away there, the trees and the Temple are drawn and the Temple can be clicked. With the
 * setting off (Settings, in the main menu), there is no fog.
 */
SCENARIOS.fog = async () => {
  const { page, errors } = await open();
  await page.click('[data-start="skirmish"]');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent === 'Skirmish', null, { timeout: 20000 });
  await page.click('#modal button.main');
  await page.waitForTimeout(1000);
  const look = () => page.evaluate(() => {
    const { G, NS, FOG, game } = window.NS3D, w = G.world, foe = w.templeOf(2), units = game.units();
    const fog = document.getElementById('fog').components['ns-fog'], decor = document.getElementById('decor').components['ns-decor'];
    // the trees and stones about the enemy's Temple, and how many of them are drawn
    const near = (i) => Math.abs((i % NS.W) - (foe.x + 4)) < 8 && Math.abs(Math.floor(i / NS.W) - (foe.y + 3)) < 8;
    let plants = 0, shown = 0;
    for (const { items } of Object.values(decor.meshes)) for (const it of items) if (near(it.cell)) { plants++; if (!it.hidden) shown++; }
    // the minimap's colour over the Temple
    const m = game.minimap, k = 190 / m.span, mini = [...m.ctx.getImageData(Math.floor((foe.x + 4 - m.x0) * k), Math.floor((foe.y + 3 - m.y0) * k), 1, 1).data].slice(0, 3);
    const p = w.priestOf(NS.ME);
    return { on: FOG.on, haze: fog.planes.filter((plane) => plane.visible).length, over: +fog.densityAt(foe.x + 1, foe.y + 2).toFixed(2), by: +fog.densityAt(p.x, p.y).toFixed(2), fading: fog.fading.length,
      drawn: units.byId.get(foe.id)?.object3D.visible, plants, shown, foe: [foe.x, foe.y], mini };
  });
  const near = (rgb, hex) => rgb.every((c, i) => Math.abs(c - parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16)) < 14);
  const start = await look();
  if (!start.on || !start.haze || start.over < 0.9 || start.by > 0 || start.drawn !== false || !start.plants || start.shown || !near(start.mini, '#8e8a9c')) throw new Error(`the fog as the skirmish begins: ${JSON.stringify(start)}`);
  // hovered and clicked, the Temple the fog hides is not there
  const [fx, fy] = start.foe;
  const blind = await page.evaluate(([x, y]) => {
    const { G, game } = window.NS3D;
    Object.assign(G, { hover: { x, y }, mouse: { x: 400, y: 300 }, hoverPick: null });
    game.select([]);
    game.primary(x, y);
    return G.selected;
  }, [fx + 1, fy + 1]);
  await page.waitForTimeout(600);
  const tip = await page.evaluate(() => document.getElementById('placement').components['ns-placement'].tipText);
  if (blind !== null || /Temple/.test(tip)) throw new Error(`the hidden Temple was picked: ${JSON.stringify({ blind, tip })}`);
  // his Priest set down beside it explores it: the haze thins away, and the Temple and the trees are drawn
  await page.evaluate(([x, y]) => {
    const { G, NS, stepWorld } = window.NS3D, p = G.world.priestOf(NS.ME);
    Object.assign(p, { x: x - 5, y: y + 2, path: [] });
    stepWorld();
  }, [fx, fy]);
  await page.waitForFunction(() => { const { G, game } = window.NS3D; return game.units().byId.get(G.world.templeOf(2).id)?.object3D.visible; }, null, { timeout: 20000 })
    .catch(() => { throw new Error('the enemy Temple seen by his Priest is not drawn'); });
  const thinning = await look();
  await page.waitForFunction(() => document.getElementById('fog').components['ns-fog'].fading.length === 0, null, { timeout: 60000 });
  await page.waitForTimeout(1000);
  const after = await look();
  if (!thinning.fading || after.by > 0.05 || after.over > 0.1 || !after.shown || near(after.mini, '#8e8a9c')) throw new Error(`the fog by the enemy Temple once he is there: ${JSON.stringify({ thinning, after })}`);
  const picked = await page.evaluate(([x, y]) => { const { G, game } = window.NS3D; game.select([]); game.primary(x, y); return G.selected === G.world.templeOf(2).id; }, [fx + 1, fy + 1]);
  if (!picked) throw new Error('the enemy Temple, seen, cannot be selected');
  // the setting off: no fog in the next battle
  await page.evaluate(() => window.NS3D.game.start(window.NS3D.G.setup, { menu: true }));
  await page.waitForTimeout(400);
  await page.click('#modal .row button[data-i="0"]');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent === 'Settings', null, { timeout: 10000 });
  await page.selectOption('#stFog', 'off');
  await page.click('#modal button.main');
  await page.waitForTimeout(400);
  await page.click('[data-start="skirmish"]');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent === 'Skirmish', null, { timeout: 20000 });
  await page.click('#modal button.main');
  await page.waitForTimeout(1000);
  const off = await look();
  if (off.on || off.haze || !off.drawn || !off.shown || near(off.mini, '#8e8a9c')) throw new Error(`the fog with the setting off: ${JSON.stringify(off)}`);
  console.log(`  at the start the haze ${start.over} thick over the enemy Temple's corner, which is not drawn, hovered, clicked or on the minimap, ${start.plants} plants by it hidden; his Priest beside it: the haze thinning there (${thinning.fading} texels) to ${after.over}, ${after.shown} plants and the Temple drawn and clicked; off in Settings, none`);
  return errors;
};

/**
 * The tabletop: the preview on the screen played with the mouse (a card on the table's panel, then
 * a cell of the shrunken map), then a headset's controllers, faked: their rays hover a cell, the
 * trigger selects and builds, the sticks turn and zoom the map, A rotates the piece, the grip cancels.
 */
SCENARIOS.tabletop = async () => {
  const { page, errors } = await open({ width: 1000, height: 720 });
  await startMission(page);
  await page.waitForTimeout(1000);
  await page.keyboard.press('t');
  await page.waitForTimeout(800);
  // the orbiting camera a little back, so that the panel at the table's near edge is in view
  await page.evaluate(() => { const r = document.getElementById('camera').components['orbit-rig']; r.snap({ r: 1.6, ph: 0.75, th: 0, t: r.goal.t.clone().setZ(r.goal.t.z + 0.25) }); });
  await page.waitForTimeout(800);
  const onScreen = (what) => page.evaluate((target) => {
    const scene = document.querySelector('a-scene'), xr = scene.systems['ns-xr'], T = AFRAME.THREE, { origin } = window.NS3D;
    let p;
    if (typeof target === 'string') {
      xr.panel.acc = 1e9;
      xr.panel.update(16);
      const it = xr.panel.items.find((b) => b.label === target);
      if (!it) throw new Error(`no "${target}" on the panel: ${xr.panel.items.map((b) => b.label).join(', ')}`);
      p = xr.panel.mesh.localToWorld(new T.Vector3(((it.x + it.w / 2) / 1280 - 0.5) * 0.5, (0.5 - (it.y + it.h / 2) / 800) * 0.3125, 0));
    } else p = new T.Vector3(target[0] + 0.5 - origin.x, 0, target[1] + 0.5 - origin.z).applyMatrix4(document.getElementById('world').object3D.matrixWorld);
    p.project(scene.camera);
    const r = scene.canvas.getBoundingClientRect();
    return { x: r.left + (p.x + 1) / 2 * r.width, y: r.top + (1 - p.y) / 2 * r.height };
  }, what);
  const click = async (what) => {
    const p = await onScreen(what);
    await page.mouse.move(p.x, p.y);
    await page.waitForTimeout(100);
    await page.mouse.down();
    await page.mouse.up();
    await page.waitForTimeout(200);
  };
  const site = (type) => page.evaluate((kind) => {
    const { G, NS } = window.NS3D, t = G.world.templeOf(1);
    for (let y = t.y - 14; y < t.y + 18; y++) for (let x = t.x - 14; x < t.x + 22; x++) {
      if (!G.view.canBuild({ player: 1, type: kind, ...NS.anchorFor(G.world.def(kind), x, y) })) return [x, y];
    }
    throw new Error(`no place for ${kind}`);
  }, type);
  await click('Sun Workshop');
  const tool = await page.evaluate(() => window.NS3D.G.tool);
  if (tool.type !== 'sunfactory') throw new Error(`the panel's card did not pick the Sun Workshop: ${JSON.stringify(tool)}`);
  await click(await site('sunfactory'));
  await fastForward(page, 2);
  if (!await page.evaluate(() => [...window.NS3D.G.view.entities.values()].some((e) => e.type === 'sunfactory' && e.owner === 1))) {
    throw new Error('a click on the table did not build the Workshop');
  }

  // the shadows on the table's small world, and on the paving round it, from afar and close by
  await shadowsTrue(page, 'on the table');
  await shadowsReach(page, 'on the paving round the table', [1, 0.5, 4]);

  // a headset with two controllers, as far as the game sees them
  const vr = await page.evaluate(() => {
    const scene = document.querySelector('a-scene'), xr = scene.systems['ns-xr'], T = AFRAME.THREE, { G, NS, origin } = window.NS3D;
    const pad = () => ({ axes: [0, 0, 0, 0], buttons: Array.from({ length: 6 }, () => ({ pressed: false })) });
    const right = { handedness: 'right', targetRayMode: 'tracked-pointer', targetRaySpace: 'R', gamepad: pad() };
    const left = { handedness: 'left', targetRayMode: 'tracked-pointer', targetRaySpace: 'L', gamepad: pad() };
    const hand = { R: new T.Vector3(0.2, 1.15, -0.15), L: new T.Vector3(-0.2, 1.15, -0.15) }, aim = {};
    const pose = (at, to) => {
      const q = new T.Quaternion().setFromUnitVectors(new T.Vector3(0, 0, -1), to.clone().sub(at).normalize());
      return { transform: { position: at, orientation: { x: q.x, y: q.y, z: q.z, w: q.w } } };
    };
    const frame = { getPose: (space) => aim[space] ?? null, getViewerPose: () => pose(new T.Vector3(0, 1.6, 0), new T.Vector3(0, 0.9, -1)) };
    const session = { inputSources: [right, left], addEventListener() {}, removeEventListener() {} };
    xr.refSpace = () => ({});
    scene.xrSession = session;
    xr.onEnter();
    xr.recenter(frame.getViewerPose().transform);
    xr.needCenter = false;
    scene.object3D.updateMatrixWorld(true);
    const cellAt = ([x, y]) => new T.Vector3(x + 0.5 - origin.x, 0, y + 0.5 - origin.z).applyMatrix4(xr.world.matrixWorld);
    const card = (label) => {
      xr.panel.acc = 1e9;
      xr.panel.update(16);
      const it = xr.panel.items.find((b) => b.label === label);
      return xr.panel.mesh.localToWorld(new T.Vector3(((it.x + it.w / 2) / 1280 - 0.5) * 0.5, (0.5 - (it.y + it.h / 2) / 800) * 0.3125, 0));
    };
    const point = (to) => { aim.R = pose(hand.R, to); xr.pollInputs(16, frame, {}); };
    const pull = () => xr.onSelect({ inputSource: right, frame });
    const out = { mode: xr.mode, rig: document.getElementById('camera').components['orbit-rig'].enabled };
    // hover, then select the Temple
    const t = G.world.templeOf(1), tc = [t.x + 1, t.y + 1];
    point(cellAt(tc));
    out.hover = G.hover && G.hover.x === tc[0] && G.hover.y === tc[1];
    out.beam = [...xr.beams.values()].some((b) => b.visible);
    pull();
    out.selected = G.selected === t.id;
    // a Golem from the panel's card, built where the ray points
    point(card('Golem'));
    pull();
    out.tool = G.tool.type;
    let golem;
    for (let y = t.y - 6; y < t.y + 10 && !golem; y++) for (let x = t.x - 6; x < t.x + 10 && !golem; x++) {
      if (!G.view.canBuild({ player: 1, type: 'sunwalker', ...NS.anchorFor(G.world.def('sunwalker'), x, y) })) golem = [x, y];
    }
    point(cellAt(golem));
    pull();
    out.golemCell = golem;
    // the right stick turns and zooms the map; A rotates the piece; the grip cancels
    right.gamepad.axes = [0, 0, 0.9, -0.9];
    xr.pollInputs(100, frame, {});
    right.gamepad.axes = [0, 0, 0, 0];
    out.turned = xr.yaw !== 0 && xr.zoom > 1;
    const rot = G.rot;
    right.gamepad.buttons[4].pressed = true;
    xr.pollInputs(16, frame, {});
    right.gamepad.buttons[4].pressed = false;
    out.rotated = G.rot !== rot;
    G.tool = { kind: 'piece', hand: 0 };
    xr.onSqueeze();
    out.cancelled = G.tool.kind === 'select';
    return out;
  });
  await fastForward(page, 2);
  const golems = await page.evaluate(() => [...window.NS3D.G.view.entities.values()].filter((e) => e.kind === 'transport' && e.owner === 1).length);
  const bad = Object.entries({ ...vr, golem: golems > 0 }).filter(([k, v]) => v === false && k !== 'rig');
  if (vr.mode !== 'vr' || vr.rig) throw new Error(`not in VR: ${JSON.stringify(vr)}`);
  if (bad.length) throw new Error(`in VR, these failed: ${bad.map(([k]) => k).join(', ')} (${JSON.stringify(vr)})`);
  // and on the table turned about and brought closer, again and again (the sun turns with it)
  await shadowsTrue(page, 'the table turned', { times: 3, frames: 1, meddle: () => { const xr = document.querySelector('a-scene').systems['ns-xr']; xr.yaw += 0.3; xr.zoom *= 1.1; xr.layout(); } });
  // and out again: the screen's view back
  const back = await page.evaluate(() => {
    const scene = document.querySelector('a-scene'), xr = scene.systems['ns-xr'];
    xr.onExit();
    scene.xrSession = undefined;
    xr.setMode(null);
    return { mode: xr.mode, scale: xr.world.scale.x, rig: document.getElementById('camera').components['orbit-rig'].enabled };
  });
  if (back.mode !== null || back.scale !== 1 || !back.rig) throw new Error(`not back on the screen: ${JSON.stringify(back)}`);
  return errors;
};

let failed = 0;
SCENARIOS.firstperson = async () => {
  const { page, errors } = await open({ width: 1100, height: 700 });
  const shot = async (name) => { if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/${name}.png` }); };
  await page.click('[data-start="skirmish"]');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent === 'Skirmish', null, { timeout: 20000 });
  await page.click('#modal button.main');
  await page.waitForTimeout(300);
  // the battle is played here a tick at a time, with the first person's frame between (the page
  // draws only now and then in a headless browser)
  const play = (seconds) => page.evaluate((n) => {
    const { G, NS, stepWorld, flushPendingAi } = window.NS3D, fp = document.querySelector('a-scene').systems['ns-fp'];
    G.paused = true;
    for (let i = 0; i < n * NS.TPS; i++) {
      window.fpClock = (window.fpClock ?? 0) + 1000 / NS.TPS;
      fp.tick(window.fpClock, 1000 / NS.TPS);
      if (!stepWorld()) { flushPendingAi(); stepWorld(); }
    }
    G.paused = false;
  }, seconds);
  // V: the Priest's eyes, the camera at his eyes, his card and the next step put away for the crosshair
  await page.keyboard.press('v');
  await play(0.2);
  const inside = await page.evaluate(() => {
    const { G, NS, wx, wz } = window.NS3D, p = G.world.priestOf(NS.ME), cam = document.getElementById('camera');
    const c = cam.object3D.position;
    return {
      active: !!G.fp?.active, fov: cam.getAttribute('camera').fov, rig: cam.components['orbit-rig'].enabled,
      hud: !document.getElementById('fp').hidden, selected: G.selected === p.id, dx: c.x - wx(p.x + 0.5), dz: c.z - wz(p.y + 0.5), y: c.y,
      card: getComputedStyle(document.getElementById('sel')).display,
    };
  });
  if (!inside.active || inside.rig || inside.fov !== 70 || !inside.hud || !inside.selected || Math.hypot(inside.dx, inside.dz) > 1.2 || inside.y < 1 || inside.y > 2 || inside.card !== 'none') throw new Error(`not in the Priest's eyes: ${JSON.stringify(inside)}`);
  // W walks him the way he looks: turned to the side with the most ground ahead, held for 2.5 s;
  // let go, he stops on the next cell
  const way = await page.evaluate(() => {
    const { G, NS } = window.NS3D, p = G.world.priestOf(NS.ME), fp = document.querySelector('a-scene').systems['ns-fp'];
    let best = null;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      let n = 0;
      const free = (x, y) => G.view.walkable(NS.ME, x, y) && !G.view.takenBy(x, y) && !G.world.treeAt(x, y) && !G.world.houseAt(x, y);
      while (n < 8 && free(p.x + dx * (n + 1), p.y + dy * (n + 1))) n++;
      if (!best || n > best.n) best = { dx, dy, n };
    }
    // (the pointer let go of: a browser that locks it to the view may turn the head with it)
    document.exitPointerLock?.();
    fp.yaw = Math.atan2(-best.dx, -best.dy);
    fp.pitch = -0.1;
    return { ...best, x: p.x, y: p.y };
  });
  await page.keyboard.down('w');
  await play(2.5);
  await page.keyboard.up('w');
  // let go: the view stops dead where it was, and the rules stop him there, no glide after
  const camAt = () => page.evaluate(() => { const c = document.getElementById('camera').object3D.position; return [c.x, c.z]; });
  await page.evaluate(() => document.querySelector('a-scene').systems['ns-fp'].tick(window.fpClock, 16));
  const released = await camAt();
  await play(1);
  const rested = await camAt();
  const walked = await page.evaluate(({ x, y, dx, dy }) => {
    const { G, NS } = window.NS3D, p = G.world.priestOf(NS.ME), s = G.world.walking.get(p.id);
    return { along: (p.x - x) * dx + (p.y - y) * dy, aside: Math.abs((p.x - x) * dy - (p.y - y) * dx), path: p.path.length, hand: !!s, v: s ? [s.vx, s.vy] : null };
  }, way);
  const glide = Math.hypot(rested[0] - released[0], rested[1] - released[1]);
  if (way.n >= 4 && !(walked.along >= 3 && walked.aside <= 1)) throw new Error(`W did not walk him ahead: ${JSON.stringify({ way, walked })}`);
  if (!walked.hand || walked.v.join() !== '0,0' || glide > 0.02) throw new Error(`he did not stop dead when W was let go: ${JSON.stringify({ walked, glide })}`);
  await page.waitForTimeout(1500);
  await shot('firstperson');
  // Tab picks a Priest build, laid at the crosshair (its ghost there); Esc puts it away
  await page.keyboard.press('Tab');
  await page.evaluate(() => { document.querySelector('a-scene').systems['ns-fp'].pitch = -0.55; });
  await play(0.1);
  const build = await page.evaluate(() => ({ tool: window.NS3D.G.tool, hover: window.NS3D.G.hover }));
  if (build.tool.kind !== 'build' || !build.hover) throw new Error(`Tab chose nothing to build at the crosshair: ${JSON.stringify(build)}`);
  await page.waitForTimeout(1500);
  await shot('firstperson-build');
  await page.keyboard.press('Escape');
  if ((await page.evaluate(() => window.NS3D.G.tool.kind)) !== 'select') throw new Error('Esc did not put the building away');
  // Q with no Spell says so; R prays for the Devastation (a skirmish's Spells by prayer)
  await page.keyboard.press('q');
  await page.keyboard.press('r');
  await play(0.5);
  const prayed = await page.evaluate(() => {
    const { G, NS } = window.NS3D, p = G.world.priestOf(NS.ME), fp = document.querySelector('a-scene').systems['ns-fp'];
    fp.hud();
    return { praying: p.praying, prayer: p.prayer, toasts: [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | '), info: document.getElementById('fpInfo').textContent };
  });
  if (!/holds no Spell/.test(prayed.toasts) || !(prayed.praying > 0) || !/Praying for/.test(prayed.info)) throw new Error(`Q and R in first person: ${JSON.stringify(prayed)}`);
  // a click acts at the crosshair: looking down at the ground ahead, he walks there
  const aim = await page.evaluate(() => {
    const fp = document.querySelector('a-scene').systems['ns-fp'], { G, NS } = window.NS3D;
    fp.pitch = -0.6;
    fp.tick(window.fpClock, 16);
    fp.act();
    const p = G.world.priestOf(NS.ME);
    return { hover: G.hover, at: [p.x, p.y] };
  });
  await play(0.3);
  const acted = await page.evaluate(() => { const { G, NS } = window.NS3D; const p = G.world.priestOf(NS.ME); return { path: p.path.length, at: [p.x, p.y], praying: p.praying }; });
  const moved = acted.path > 0 || acted.at[0] !== aim.at[0] || acted.at[1] !== aim.at[1];
  if (aim.hover && (aim.hover.x !== aim.at[0] || aim.hover.y !== aim.at[1]) && !moved) throw new Error(`a click at the crosshair did nothing: ${JSON.stringify({ aim, acted })}`);
  // V again: the view from above, as it was
  await page.keyboard.press('v');
  const out = await page.evaluate(() => {
    const cam = document.getElementById('camera');
    return { fp: window.NS3D.G.fp, rig: cam.components['orbit-rig'].enabled, fov: cam.getAttribute('camera').fov, hud: document.getElementById('fp').hidden };
  });
  if (out.fp || !out.rig || out.fov !== 45 || !out.hud) throw new Error(`not back above: ${JSON.stringify(out)}`);
  console.log(`  in his eyes ${inside.y.toFixed(2)} above the ground; walked ${walked.along} cells ahead with W and stopped dead (${glide.toFixed(3)} after); Tab chose ${build.tool.type}; prayed for ${prayed.prayer}; a click walked him to the crosshair; back above`);
  return errors;
};

SCENARIOS.dungeon = async () => {
  const { page, errors } = await open({ width: 1100, height: 700 });
  const shot = async (name) => { if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/${name}.png` }); };
  await page.click('[data-start="skirmish"]');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent === 'Skirmish', null, { timeout: 20000 });
  await page.click('#modal button.main');
  await page.waitForTimeout(300);
  const play = (seconds) => page.evaluate((n) => {
    const { G, NS, stepWorld, flushPendingAi } = window.NS3D, fp = document.querySelector('a-scene').systems['ns-fp'];
    G.paused = true;
    for (let i = 0; i < Math.max(1, n * NS.TPS); i++) {
      window.fpClock = (window.fpClock ?? 0) + 1000 / NS.TPS;
      fp.tick(window.fpClock, 1000 / NS.TPS);
      if (!stepWorld()) { flushPendingAi(); stepWorld(); }
    }
  }, seconds);
  // the portal on the starting island, the Priest beside it
  const portal = await page.evaluate(() => {
    const { G, NS } = window.NS3D, d = G.world.dungeons[0], p = G.world.priestOf(NS.ME);
    if (!d) return null;
    const spot = [[d.x - 1, d.y], [d.x - 1, d.y + 1], [d.x + 2, d.y], [d.x, d.y + 2], [d.x, d.y - 1]].find(([x, y]) => G.view.walkable(NS.ME, x, y) && !G.view.takenBy(x, y));
    Object.assign(p, { x: spot[0], y: spot[1], path: [], goal: 'idle' });
    document.getElementById('camera').components['orbit-rig'].focus(window.NS3D.wx(d.x + 1), window.NS3D.wz(d.y + 1), 22);
    return { x: d.x, y: d.y, rooms: d.rooms.map((r) => r.kind), chests: d.chests.length, drawn: !!document.getElementById('world').object3D.children.find((o) => o.children.some((c) => c.userData.dungeon)) };
  });
  if (!portal || !portal.drawn) throw new Error(`no dungeon portal on the starting island: ${JSON.stringify(portal)}`);
  await page.waitForTimeout(2500);
  await shot('dungeon-portal');
  // V, E: down into the dungeon; the islands, the sky and the clouds put away, the dungeon shown
  await page.keyboard.press('v');
  await page.evaluate(() => document.exitPointerLock?.());
  await play(0.2);
  await page.keyboard.press('e');
  await play(0.3);
  await page.waitForFunction(() => document.getElementById('dungeon').components['ns-dungeon'].inside, null, { timeout: 30000 }).catch(() => {});
  const down = await page.evaluate(() => {
    const { G, NS } = window.NS3D, p = G.world.priestOf(NS.ME), dungeon = document.getElementById('dungeon').components['ns-dungeon'];
    return { below: G.world.below.has(p.id), inside: dungeon.inside, table: document.getElementById('table').object3D.visible, root: dungeon.root.visible, info: document.getElementById('fpInfo').textContent };
  });
  if (!down.below || !down.inside || down.table || !down.root) throw new Error(`not down in the dungeon: ${JSON.stringify(down)}`);
  // the graphics card drops the page while he stands still (nothing is lit by his light until it has
  // its shadows again: WebGL refuses to draw it, and open() counts that as an error)
  await dropGraphics(page);
  // nothing of the cave in his way, nor through his eyes, in this dungeon and twelve more dug and
  // dressed for the purpose: no stone, crystal, root or column, from his shins to over his head,
  // reaches into the floor or the pits he can be over (more than a hair: ns-dungeon.js, CLEAR).
  // Each solid's outline from above is walked round a hundredth of a tile apart, and across.
  const audit = await page.evaluate(() => {
    const { G, NS } = window.NS3D, THREE = AFRAME.THREE, dun = document.getElementById('dungeon').components['ns-dungeon'];
    const { SHIN, HEAD, CLEAR, TILE_SIZE: T } = dun.clearance;
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const hull = (pts) => {
      const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]), lower = [], upper = [];
      for (const q of p) { while (lower.length >= 2 && cross(lower.at(-2), lower.at(-1), q) <= 0) lower.pop(); lower.push(q); }
      for (const q of p.reverse()) { while (upper.length >= 2 && cross(upper.at(-2), upper.at(-1), q) <= 0) upper.pop(); upper.push(q); }
      return lower.slice(0, -1).concat(upper.slice(0, -1));
    };
    const one = (d, group) => {
      const N = d.w, TILE = NS.TILE, tile = (x, y) => (x < 0 || y < 0 || x >= N || y >= d.h ? TILE.rock : d.tiles[y * N + x]);
      const free = (x, y) => tile(x, y) === TILE.floor || tile(x, y) === TILE.pit;
      // how far a point (in tiles) is into where he can be: from the nearest tile he cannot
      const into = (tx, ty) => {
        const ix = Math.floor(tx), iy = Math.floor(ty);
        if (!free(ix, iy)) return 0;
        let near = 1;
        for (let y = iy - 1; y <= iy + 1; y++) {
          for (let x = ix - 1; x <= ix + 1; x++) if (!free(x, y)) near = Math.min(near, Math.hypot(tx - Math.max(x, Math.min(tx, x + 1)), ty - Math.max(y, Math.min(ty, y + 1))));
        }
        return near;
      };
      group.updateMatrixWorld(true);
      const inv = group.matrixWorld.clone().invert(), m = new THREE.Matrix4(), im = new THREE.Matrix4(), v = new THREE.Vector3();
      let worst = { depth: 0 }, solids = 0;
      const check = (what, matrix, geo) => {
        const pos = geo.attributes.position, pts = [];
        let lo = Infinity, hi = -Infinity;
        for (let i = 0; i < pos.count; i++) {
          v.fromBufferAttribute(pos, i).applyMatrix4(matrix);
          lo = Math.min(lo, v.y);
          hi = Math.max(hi, v.y);
          pts.push([v.x / T + N / 2, v.z / T + d.h / 2]);
        }
        if (hi <= SHIN || lo >= HEAD) return;
        solids++;
        const rim = hull(pts), mid = rim.reduce((a, q) => [a[0] + q[0] / rim.length, a[1] + q[1] / rim.length], [0, 0]), samples = [mid];
        rim.forEach((q, k) => {
          const r = rim[(k + 1) % rim.length], n = Math.max(1, Math.ceil(Math.hypot(r[0] - q[0], r[1] - q[1]) / 0.01));
          for (let j = 0; j < n; j++) samples.push([q[0] + ((r[0] - q[0]) * j) / n, q[1] + ((r[1] - q[1]) * j) / n]);
          for (const f of [0.33, 0.66]) samples.push([mid[0] + (q[0] - mid[0]) * f, mid[1] + (q[1] - mid[1]) * f]);
        });
        for (const [sx, sy] of samples) {
          const k = into(sx, sy);
          if (k > CLEAR + 1e-4 && k > worst.depth) worst = { depth: +k.toFixed(3), at: [+sx.toFixed(2), +sy.toFixed(2)], what, lo: +lo.toFixed(2), hi: +hi.toFixed(2) };
        }
      };
      const ghostly = (o) => { for (let q = o; q; q = q.parent) if (q.userData.ghost) return true; return false; };
      group.traverse((o) => {
        if (!o.isMesh || ghostly(o) || [].concat(o.material).some((mm) => mm.transparent || mm.blending === THREE.AdditiveBlending)) return;
        m.multiplyMatrices(inv, o.matrixWorld);
        if (o.isInstancedMesh) for (let i = 0; i < o.count; i++) { o.getMatrixAt(i, im); check(`${o.geometry.type} #${i}`, im.clone().premultiply(m), o.geometry); }
        else check(o.geometry.type, m, o.geometry);
      });
      return { solids, worst };
    };
    const out = (dun.built ?? []).map((b, n) => one(G.world.dungeons[n], b.group));
    // (dug with the world's own dungeons set aside, and put away again)
    const kept = G.world.dungeons.splice(0);
    for (let seed = 101; seed <= 112; seed++) {
      const d = NS.digDungeon(G.world, NS.ME, seed);
      G.world.dungeons.length = 0;
      if (!d) continue;
      const group = new THREE.Group();
      dun.dress(d, group);
      out.push(one(d, group));
    }
    G.world.dungeons.push(...kept);
    return out;
  });
  const crowded = audit.filter((a) => a.worst.depth > 0);
  if (audit.length < 10 || crowded.length || audit.some((a) => a.solids < 200)) throw new Error(`the cave in his way: ${JSON.stringify(crowded.length ? crowded : audit)}`);
  if (process.env.DEBUG_DUNGEON) {
    await page.waitForTimeout(3000);
    console.log(JSON.stringify(await page.evaluate(() => {
      const scene = document.querySelector('a-scene'), dun = document.getElementById('dungeon').components['ns-dungeon'], cam = scene.camera;
      const wp = cam.getWorldPosition(new AFRAME.THREE.Vector3());
      const b = dun.built?.[0];
      let meshes = 0, lights = 0;
      b?.group.traverse((o) => { if (o.isMesh) meshes++; if (o.isLight) lights++; });
      const target = b && dun.toScene(0, 10, 10, 1.4);
      return { cam: wp.toArray().map((v) => +v.toFixed(1)), groupPos: b?.group.position.toArray(), meshes, lights, target: target?.toArray().map((v) => +v.toFixed(1)), rootVisible: dun.root.visible, groupVisible: b?.group.visible, lamp: dun.lamp.position.toArray().map((v) => +v.toFixed(1)), near: cam.near, far: cam.far, info: scene.renderer.info.render };
    })));
  }
  // a look round each room, from its middle, and at the stairs from the entry
  const look = async (name, set, arg) => {
    await page.evaluate(set, arg);
    await play(0.1);
    await page.waitForTimeout(2500);
    await shot(name);
  };
  await look('dungeon-entry', () => {
    const { G, NS } = window.NS3D, p = G.world.priestOf(NS.ME), b = G.world.below.get(p.id), d = G.world.dungeons[0], fp = document.querySelector('a-scene').systems['ns-fp'];
    const [sx, sy] = d.stairs, [ax, ay] = d.arrive;
    b.x = (ax + 0.5 - (sx - ax) * 2.5) * NS.WALK_SUB;
    b.y = (ay + 0.5 - (sy - ay) * 2.5) * NS.WALK_SUB;
    fp.yaw = Math.atan2(-(sx - ax), -(sy - ay));
    fp.pitch = 0.18;
  });
  for (const kind of ['crystal', 'hall', 'pool', 'grotto', 'shrine', 'ember']) {
    await look(`dungeon-${kind}`, (k) => {
      const { G, NS } = window.NS3D, p = G.world.priestOf(NS.ME), b = G.world.below.get(p.id), d = G.world.dungeons[0], fp = document.querySelector('a-scene').systems['ns-fp'];
      const r = d.rooms.find((x) => x.kind === k);
      if (!r) return;
      // from a corner of the room, looking across it
      let at = null;
      for (const [x, y] of [[r.x + 1, r.y + r.h - 2], [r.x + r.w - 2, r.y + r.h - 2], [r.x + 1, r.y + 1], [r.x + r.w - 2, r.y + 1]]) if (!at && d.tiles[y * d.w + x] === NS.TILE.floor) at = [x, y];
      at ??= [r.x + (r.w >> 1), r.y + (r.h >> 1)];
      b.x = (at[0] + 0.5) * NS.WALK_SUB;
      b.y = (at[1] + 0.5) * NS.WALK_SUB;
      const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
      fp.yaw = Math.atan2(-(cx - at[0] - 0.5), -(cy - at[1] - 0.5));
      fp.pitch = k === 'shrine' ? 0.12 : -0.05;
    }, kind);
  }
  // the chest with a Spell: walked up to, opened with E; the Spell his
  await look('dungeon-chest', () => {
    const { G, NS } = window.NS3D, p = G.world.priestOf(NS.ME), b = G.world.below.get(p.id), d = G.world.dungeons[0], fp = document.querySelector('a-scene').systems['ns-fp'];
    const c = d.chests.find((k) => k.role === 'spell');
    const [x, y] = NS.DIRS.map(([dx, dy]) => [c.x + dx, c.y + dy]).find(([tx, ty]) => d.tiles[ty * d.w + tx] === NS.TILE.floor);
    b.x = (x + 0.5) * NS.WALK_SUB;
    b.y = (y + 0.5) * NS.WALK_SUB;
    fp.yaw = Math.atan2(-(c.x - x), -(c.y - y));
    fp.pitch = -0.45;
  });
  await page.keyboard.press('e');
  await play(0.3);
  await page.waitForFunction(() => [...document.querySelectorAll('#logList li')].some((li) => /found the/.test(li.textContent)), null, { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(1200);
  await shot('dungeon-chest-open');
  const opened = await page.evaluate(() => {
    const { G, NS } = window.NS3D, p = G.world.priestOf(NS.ME), c = G.world.dungeons[0].chests.find((k) => k.holds.length);
    return { opened: c.opened, holds: c.holds, spell: p.spell, log: [...document.querySelectorAll('#logList li')].map((li) => li.textContent).join(' | ') };
  });
  if (!opened.opened || opened.spell !== opened.holds[0] || !/found the/.test(opened.log)) throw new Error(`the chest with a Spell: ${JSON.stringify(opened)}`);
  // back to the stairs, E: out, on the island again
  await page.evaluate(() => {
    const { G, NS } = window.NS3D, p = G.world.priestOf(NS.ME), b = G.world.below.get(p.id), d = G.world.dungeons[0];
    b.x = (d.arrive[0] + 0.5) * NS.WALK_SUB;
    b.y = (d.arrive[1] + 0.5) * NS.WALK_SUB;
  });
  await play(0.1);
  await page.keyboard.press('e');
  await play(0.3);
  await page.waitForFunction(() => !document.getElementById('dungeon').components['ns-dungeon'].inside, null, { timeout: 30000 }).catch(() => {});
  const up = await page.evaluate(() => {
    const { G, NS } = window.NS3D, p = G.world.priestOf(NS.ME), dungeon = document.getElementById('dungeon').components['ns-dungeon'];
    return { below: G.world.below.has(p.id), inside: dungeon.inside, table: document.getElementById('table').object3D.visible, sky: document.querySelector('a-sky').object3D.visible };
  });
  if (up.below || up.inside || !up.table || !up.sky) throw new Error(`not out of the dungeon: ${JSON.stringify(up)}`);
  // at night his own light is about him
  await page.keyboard.press('v');
  const halo = await page.evaluate(async () => {
    const { G, NS, stepWorld, flushPendingAi } = window.NS3D, p = G.world.priestOf(NS.ME);
    G.paused = true;
    while (G.world.tick < (NS.DAY_SECONDS + 40) * NS.TPS) { for (let i = 0; i < 200; i++) if (!stepWorld()) { flushPendingAi(); stepWorld(); } await new Promise((r) => setTimeout(r, 0)); }
    document.getElementById('camera').components['orbit-rig'].focus(window.NS3D.wx(p.x + 0.5), window.NS3D.wz(p.y + 0.5), 18);
    // (the view takes a while to draw again after the dungeon: its lights gone, the islands' shaders
    // are made anew)
    // (the Priests' lights are two kept by ns-units for the page's life: the one that is his now)
    const his = () => window.NS3D.game.units().halos.find((h) => h.id === p.id)?.light, end = performance.now() + 30000;
    while (!(his()?.intensity > 3) && performance.now() < end) await new Promise((r) => setTimeout(r, 250));
    return { night: G.world.isNight(), light: his()?.intensity ?? 0, state: p.state, below: G.world.below.has(p.id) };
  });
  if (!halo.night || !(halo.light > 3)) throw new Error(`no light about the Priest at night: ${JSON.stringify(halo)}`);
  await page.waitForTimeout(1500);
  await shot('dungeon-night-priest');
  console.log(`  a portal on the starting island, rooms ${portal.rooms.join(' ')}, ${portal.chests} chests; down, the chest's ${opened.spell} his, out by the stairs; his light at night ${halo.light.toFixed(1)}`);
  return errors;
};

SCENARIOS.ritual = async () => {
  const { page, errors } = await open({ width: 1100, height: 700 });
  await page.click('[data-start="skirmish"]');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent === 'Skirmish', null, { timeout: 20000 });
  await page.click('#modal button.main');
  await page.waitForTimeout(800);
  // the enemy Priest chained to an Altar of yours, your Priest beside it: the Sacrifice
  const set = await page.evaluate(() => {
    const { G, NS, wx, wz } = window.NS3D, w = G.world, t = w.templeOf(NS.ME);
    let altar = null;
    for (let y = t.y - 12; y < t.y + 12 && !altar; y++) for (let x = t.x - 12; x < t.x + 12 && !altar; x++) if (w.view().canBuild({ player: NS.ME, type: 'altar', x, y }) === null) altar = w.spawnBuilding('altar', NS.ME, x, y, 0);
    altar.rising = 0;
    const foe = w.priestOf(2), me = w.priestOf(NS.ME);
    Object.assign(foe, { state: 'chained', chainedAt: altar.id, runes: 0, runeTimer: 0, x: altar.x + (altar.fx >> 1), y: altar.y + (altar.fy >> 1), path: [] });
    const spot = [];
    for (let x = altar.x - 1; x <= altar.x + altar.fx; x++) for (const y of [altar.y - 1, altar.y + altar.fy]) if (w.walkable(NS.ME, x, y) && !w.takenBy(x, y)) spot.push([x, y]);
    Object.assign(me, { x: spot[0][0], y: spot[0][1], path: [], goal: 'idle' });
    document.getElementById('camera').components['orbit-rig'].focus(wx(altar.x + 2), wz(altar.y + 2), 16);
    return { altar: altar.id, foe: foe.id, me: me.id };
  });
  const seen = () => page.evaluate(({ foe, me }) => {
    const { G, game } = window.NS3D, c = game.units().byId.get(foe).components['ns-unit'], m = game.units().byId.get(me).components['ns-unit'];
    return { runes: G.world.entities.get(foe).runes, shown: c.runes?.visible ? c.runes.children.filter((r) => r.visible).length : -1, ritual: !!m.rep.ritual, beam: !!m.beam?.visible, played: [...document.querySelector('a-scene').systems['ns-sound'].played] };
  }, set);
  await page.waitForFunction(({ foe }) => window.NS3D.G.world.entities.get(foe).runeTimer > 20, set, { timeout: 60000 });
  const first = await seen();
  if (first.shown !== 5 || !first.ritual || !first.beam) throw new Error(`the Sacrifice is not shown: ${JSON.stringify(first)}`);
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/ritual.png` });
  await page.evaluate(() => { window.NS3D.G.speed = 4; });
  await page.waitForFunction(({ foe }) => window.NS3D.G.world.entities.get(foe).runes >= 2, set, { timeout: 120000 });
  // (the view draws only now and then in a headless browser: wait for it to show the rune gone)
  await page.waitForFunction(({ foe }) => { const c = window.NS3D.game.units().byId.get(foe).components['ns-unit'], e = window.NS3D.G.world.entities.get(foe); return c.runes.children.filter((r) => r.visible).length === 5 - e.runes; }, set, { timeout: 30000 }).catch(() => {});
  const later = await seen();
  if (later.shown !== 5 - later.runes || !later.played.includes('dissolve')) throw new Error(`the runes do not go one by one, with their sound: ${JSON.stringify(later)}`);
  console.log(`  five runes about the captive, the Priest turned to the first with his beam on it; ${later.runes} warded, ${later.shown} left, each with its sound`);
  return errors;
};

/** The Combahee Raid, from the menu: the second battle locked until the first is won; the scouting
 * (the Wayfinder drawn as the game's own Priest, birds over a sentry, his disguise and its veil, the
 * four quarters and the cove); then the raid with the sky mines he found (the airships, the game's
 * own, sent by clicks; a horn from a ship's card; the families walking down; his song; a shell; a
 * mine he did not know of; the bridge at the ferry burning; Fly home); and the epilogue with its
 * source. The ships' load at the end is staged. */
SCENARIOS.combahee = async () => {
  const { page, errors } = await open({ width: 1100, height: 700 });
  const shot = async (name) => { if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/${name}.png` }); };
  const played = () => page.evaluate(() => [...document.querySelector('a-scene').systems['ns-sound'].played]);
  if (!(await page.$eval('[data-raid="raid"]', (b) => b.disabled))) throw new Error('the raid is open before the scouting is won');
  await page.click('[data-raid="scout"]');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent === 'Sky Messages', null, { timeout: 20000 });
  const brief = await page.evaluate(() => document.getElementById('modal').innerText);
  if (!(await page.$('#modal a[href*="astro.com"]')) || /Tubman|Harriet|river/i.test(brief.replace(/Combahee River Raid/g, ''))) throw new Error(`the briefing: ${brief}`);
  if ((await page.$$('#modal ol.objectives > li')).length !== 4) throw new Error('the briefing has no list of objectives');
  // the briefing's Controls: the raid's own guide (the disguise's key in it), and back to the briefing
  await page.click('#modal button:has-text("Controls")');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent === 'How to play Sky Messages' && /disguise/.test(document.getElementById('modal').textContent), null, { timeout: 5000 })
    .catch(async () => { throw new Error(`the raid's Controls showed "${await page.evaluate(() => document.querySelector('#modal h2')?.textContent)}"`); });
  await page.click('#modal button.main');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent === 'Sky Messages', null, { timeout: 5000 });
  await page.click('#modal button.main');
  await page.waitForFunction(() => { const r = window.NS3D.G.world.raid; return r && document.getElementById('raid').components['ns-raid']?.built === r; }, null, { timeout: 30000 });
  const listed = () => page.evaluate(() => ({
    items: [...document.querySelectorAll('#goalList > li')].map((li) => `${li.className}:${li.firstChild.textContent.trim()}`),
    next: document.getElementById('goalText').textContent,
  }));
  await page.waitForFunction(() => document.querySelectorAll('#goalList > li').length === 4, null, { timeout: 20000 });
  const first = await listed();
  if (!first.items[0].startsWith('now:Visit the quarters') || !/Amberfield quarters/.test(first.next)) throw new Error(`the scouting's objectives: ${JSON.stringify(first)}`);
  const him = await page.evaluate(() => {
    const { G, NS, game } = window.NS3D, p = G.world.priestOf(NS.ME);
    return { id: p.id, model: game.units().byId.get(p.id)?.components['ns-unit'].rep.model };
  });
  if (him.model !== 'priest') throw new Error(`the Wayfinder is drawn as ${him.model}, not as the game's Priest`);
  // a sentry ahead: the birds rise over it
  const sign = await page.evaluate(() => {
    const { G, NS, stepWorld } = window.NS3D, w = G.world, p = w.priestOf(NS.ME);
    const sentry = [...w.entities.values()].find((e) => e.kind === 'building' && e.owner !== NS.ME && w.def(e.type).range);
    const cx = sentry.x + (sentry.fx >> 1), cy = sentry.y + (sentry.fy >> 1);
    for (let d = 2; d < 12; d++) {
      for (const [x, y] of [[cx + d, cy], [cx - d, cy], [cx, cy + d], [cx, cy - d]]) {
        if (w.walkable(NS.ME, x, y) && !w.takenBy(x, y)) { Object.assign(p, { x, y, path: [] }); stepWorld(); return { sentry: sentry.id, x: cx, y: cy, seen: w.raid.signs.has(sentry.id) }; }
      }
    }
    return null;
  });
  if (!sign?.seen) throw new Error(`no birds over the sentry: ${JSON.stringify(sign)}`);
  await page.evaluate(([x, y]) => document.getElementById('camera').components['orbit-rig'].focus(window.NS3D.wx(x + 0.5), window.NS3D.wz(y + 0.5), 14), [sign.x, sign.y]);
  await page.waitForFunction(() => document.getElementById('raid').components['ns-raid'].fx.filter((f) => f.kind === 'birds').length >= 10, null, { timeout: 30000, polling: 50 });
  await shot('combahee-birds');
  // C: his disguise, and the veil about him
  await page.keyboard.press('c');
  await page.waitForFunction(() => { const { G } = window.NS3D; return G.world.raid.disguise.until > G.world.tick; }, null, { timeout: 20000 });
  await page.waitForFunction(() => document.getElementById('raid').components['ns-raid'].veil.visible, null, { timeout: 20000 });
  await page.evaluate(() => { const { G, NS } = window.NS3D, p = G.world.priestOf(NS.ME); document.getElementById('camera').components['orbit-rig'].focus(window.NS3D.wx(p.x + 0.5), window.NS3D.wz(p.y + 0.5), 8); });
  await page.waitForTimeout(1200);
  await shot('combahee-disguise');
  // the four quarters, and the cove
  await page.evaluate(() => {
    const { G, NS, stepWorld } = window.NS3D, w = G.world, r = w.raid, p = w.priestOf(NS.ME);
    for (const q of r.quarters) { Object.assign(p, { x: q.door[0], y: q.door[1], path: [] }); stepWorld(); }
  });
  await page.waitForFunction(() => document.querySelector('#goalList > li')?.className === 'done', null, { timeout: 20000 });
  const toCove = await listed();
  if (!toCove.items[1].startsWith('now:Then meet his scouts') || !/cove past Raven Bluff/.test(toCove.next)) throw new Error(`the scouting's objectives, quarters done: ${JSON.stringify(toCove)}`);
  const scouted = await page.evaluate(() => {
    const { G, NS, stepWorld } = window.NS3D, w = G.world, r = w.raid, p = w.priestOf(NS.ME);
    const known = r.mines.filter((m) => m.known).length;
    Object.assign(p, { x: r.cove.x + (r.cove.w >> 1), y: r.cove.y + (r.cove.h >> 1), path: [] });
    stepWorld();
    return { visited: r.quarters.filter((q) => q.visited).length, known, verdict: r.verdict };
  });
  if (scouted.visited !== 4 || scouted.known !== 6 || !scouted.verdict?.won) throw new Error(`the scouting: ${JSON.stringify(scouted)}`);
  await page.waitForFunction(() => /^Next: The Combahee Wind/.test(document.querySelector('#modal button.main')?.textContent ?? ''), null, { timeout: 20000 });
  const sounds = await played();
  if (!sounds.includes('raid:birds')) throw new Error(`no sound of birds: ${sounds.join(' ')}`);
  // the raid, knowing where the mines are
  await page.click('#modal button.main');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent === 'The Combahee Wind', null, { timeout: 20000 });
  await page.click('#modal button.main');
  await page.waitForFunction(() => { const r = window.NS3D.G.world.raid; return r?.mission === 'raid' && document.getElementById('raid').components['ns-raid']?.built === r; }, null, { timeout: 30000 });
  const ships = await page.evaluate(() => {
    const { G, game } = window.NS3D, r = G.world.raid, [swallow, rainbird] = [...r.ships.values()].filter((b) => !b.snagged);
    const amberfield = r.landings.find((l) => l.name.startsWith('Amberfield')), goldcrest = r.landings.find((l) => l.name.startsWith('Goldcrest'));
    // sent as a player sends them: selected, then a click on the sky
    G.selected = swallow.id;
    game.primary(...amberfield.dock);
    G.selected = rainbird.id;
    game.primary(...goldcrest.dock);
    return { swallow: swallow.id, rainbird: rainbird.id, known: r.mines.filter((m) => m.known).length, model: game.units().byId.get(swallow.id)?.components['ns-unit'].rep.model };
  });
  if (ships.known !== 6 || ships.model !== 'balloon') throw new Error(`the raid's start: ${JSON.stringify(ships)}`);
  await page.waitForFunction(() => /^now:Bring at least/.test(`${document.querySelector('#goalList > li')?.className}:${document.querySelector('#goalList > li')?.firstChild.textContent}`), null, { timeout: 20000 });
  if (await page.$('#raidHome')) throw new Error('Fly home is offered before enough are aboard');
  await fastForward(page, 150);
  // the known mines, floating in the wind, and a ship under way past them
  await page.evaluate(() => { const m = window.NS3D.G.world.raid.mines[1]; document.getElementById('camera').components['orbit-rig'].focus(window.NS3D.wx(m.x + 0.5), window.NS3D.wz(m.y + 0.5), 16); });
  await page.waitForTimeout(1500);
  await shot('combahee-mines');
  await fastForward(page, 150);
  // tied up at Amberfield landing: the horn, from the ship's card
  await page.evaluate(({ swallow }) => { window.NS3D.G.selected = swallow; }, ships);
  await page.waitForSelector('#sel button[data-sel="horn"]:not([disabled])', { timeout: 20000 });
  await page.click('#sel button[data-sel="horn"]');
  // (the first estate called watches the ship for eight seconds of the game before anyone sets out,
  // and on a busy machine the game runs far behind the clock)
  await fastForward(page, 90);
  if (!(await page.evaluate(() => window.NS3D.G.world.raid.families.length))) throw new Error('no family set out at the horn');
  await fastForward(page, 60);
  await page.waitForFunction(() => document.getElementById('raid').components['ns-raid'].bodies.count > 0, null, { timeout: 30000 });
  // the first estate watched the strange ship warily at first; the volunteers went up, and the warden ran
  await fastForward(page, 80);
  const estate = await page.evaluate(() => {
    const r = window.NS3D.G.world.raid, l = r.landings.find((x) => x.name.startsWith('Amberfield')), q = r.quarters.find((x) => x.landing === l.id);
    return { trusted: r.trusted, warden: q.warden, crowd: l.crowd, log: [...document.querySelectorAll('#logList li')].map((li) => li.textContent).join(' | ') };
  });
  if (!estate.trusted || !/watch the strange ship/.test(estate.log)) throw new Error(`the first estate was not wary at first: ${JSON.stringify(estate)}`);
  if (estate.warden !== 'fled' || !/the warden takes to his heels/.test(estate.log)) throw new Error(`the warden at Amberfield did not run: ${JSON.stringify(estate)}`);
  // the skiffs, rowing the people from the landing out to the ship
  await page.waitForFunction(() => document.getElementById('raid').components['ns-raid'].skiffs.some((g) => g.visible), null, { timeout: 20000 }).catch(() => { throw new Error('no skiffs between Amberfield landing and the Swallow'); });
  // the Wayfinder on the landing: he sings
  const song = await page.evaluate(() => {
    const { G, NS, stepWorld } = window.NS3D, r = G.world.raid, l = r.landings.find((x) => x.name.startsWith('Amberfield')), p = G.world.priestOf(NS.ME);
    Object.assign(p, { x: l.x + 1, y: l.y + 1, path: [] });
    for (let i = 0; i < 3; i++) stepWorld();
    document.getElementById('camera').components['orbit-rig'].focus(window.NS3D.wx(l.x + 2), window.NS3D.wz(l.y + 2), 14);
    return { singing: r.singing, at: l.id, crowd: l.crowd, walking: r.families.length };
  });
  if (song.singing !== song.at) throw new Error(`he does not sing on the landing: ${JSON.stringify(song)}`);
  await page.waitForFunction(() => document.getElementById('raid').components['ns-raid'].glow.visible, null, { timeout: 20000 });
  await page.waitForTimeout(1500);
  await shot('combahee-landing');
  // the Rainbird by a mill: her guns shell it
  const mill = await page.evaluate(({ rainbird }) => {
    const { G, NS, game } = window.NS3D, w = G.world, r = w.raid, b = w.entities.get(rainbird);
    const mills = [...w.entities.values()].filter((e) => e.kind === 'building' && e.owner !== NS.ME && e.type === 'sunbattery');
    let best = null;
    for (let i = 0; i < r.wind.length; i++) {
      if (r.wind[i] !== NS.STRONG) continue;
      const x = i % NS.W, y = Math.floor(i / NS.W);
      for (const m of mills) { const d = Math.max(Math.abs(x - m.x), Math.abs(y - m.y)); if (!best || d < best.d) best = { x, y, d, mill: m.id }; }
    }
    G.selected = b.id;
    game.primary(best.x, best.y);
    return best;
  }, ships);
  await fastForward(page, 400);
  await page.evaluate(() => { window.NS3D.G.speed = 4; });
  await page.waitForFunction(() => document.getElementById('raid').components['ns-raid'].fx.some((f) => f.kind === 'shell'), null, { timeout: 60000, polling: 50 }).catch(() => { throw new Error(`no shell from the airship near the mill: ${JSON.stringify(mill)}`); });
  await page.evaluate(() => { window.NS3D.G.speed = 1; });
  // a mine he did not hear of: the ship flies onto it
  const hit = await page.evaluate(({ swallow }) => {
    const { G, game } = window.NS3D, r = G.world.raid, m = r.mines.find((x) => !x.spent);
    m.known = false;
    G.selected = swallow;
    game.primary(m.x, m.y);
    return m.id;
  }, ships);
  await fastForward(page, 400);
  const torn = await page.evaluate((id) => window.NS3D.G.world.raid.mines.find((m) => m.id === id).spent, hit);
  if (!torn) throw new Error('the ship did not meet the mine it did not know of');
  await page.waitForFunction(() => document.getElementById('raid').components['ns-raid'].fx.some((f) => f.kind === 'burst'), null, { timeout: 30000, polling: 50 }).catch(() => { throw new Error('no burst where the mine went off'); });
  // the Rainbird to the ferry: burn the bridge from her card
  await page.evaluate(({ rainbird }) => {
    const { G, game } = window.NS3D, f = G.world.raid.landings.find((l) => l.ferry);
    G.selected = rainbird;
    game.primary(...f.dock);
  }, ships);
  await fastForward(page, 600);
  await page.waitForSelector('#sel button[data-sel="burn"]:not([disabled])', { timeout: 20000 });
  await page.click('#sel button[data-sel="burn"]');
  await page.waitForFunction(() => window.NS3D.G.world.raid.bridge.burning > 0, null, { timeout: 20000 });
  await fastForward(page, 40);
  await page.evaluate(() => { const [x, y] = window.NS3D.G.world.raid.bridge.cells[0]; document.getElementById('camera').components['orbit-rig'].focus(window.NS3D.wx(x), window.NS3D.wz(y), 14); });
  await page.waitForFunction(() => document.getElementById('raid').components['ns-raid'].flames.count > 0, null, { timeout: 30000 });
  await shadowsTrue(page, 'the raid, the bridge on fire');
  await page.waitForTimeout(1500);
  await shot('combahee-fire');
  await fastForward(page, 200);
  await page.waitForFunction(() => window.NS3D.G.world.raid.bridge.burned, null, { timeout: 20000 });
  // home, the ships full (staged), by the button on the goal panel
  await page.evaluate(() => {
    const { G, game } = window.NS3D, r = G.world.raid, home = r.landings.find((l) => l.home);
    for (const b of r.ships.values()) {
      if (b.snagged) continue;
      b.aboard = Math.round(b.capacity * 0.85);
      G.selected = b.id;
      game.primary(...home.dock);
    }
  });
  await fastForward(page, 900);
  await page.waitForSelector('#raidHome', { timeout: 20000 });
  await page.click('#raidHome');
  await page.waitForFunction(() => document.querySelector('#modal button.main')?.textContent === 'Epilogue', null, { timeout: 20000 });
  const end = await page.evaluate(() => ({ verdict: window.NS3D.G.world.raid.verdict, text: document.getElementById('modal').innerText }));
  if (!end.verdict?.won || !/people aboard/.test(end.text) || !/mills/.test(end.text) || (await page.$$('#modal ol.objectives li.done')).length < 2) throw new Error(`the raid's end: ${JSON.stringify(end)}`);
  await page.click('#modal button.main');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent === 'Mercury Returns', null, { timeout: 20000 });
  if (!(await page.$('#modal ul.credits a[href*="astro.com"]'))) throw new Error('the epilogue does not link its source');
  if (!(await page.$('#modal ul.credits a[href*="wikipedia.org/wiki/Raid_on_Combahee_Ferry"]'))) throw new Error('the epilogue does not link the history it was drawn from');
  const heard = await played();
  for (const s of ['raid:horn', 'raid:song', 'explosion', 'bridgefall']) if (!heard.includes(s)) throw new Error(`no ${s} sound: ${heard.join(' ')}`);
  // a sentry who saw a ship sent a rider with the alarm, and the log says so
  const riders = await page.evaluate(() => ({ n: window.NS3D.G.world.raid.alarm.sent.length, told: [...document.querySelectorAll('#logList li')].filter((li) => /a rider runs for/.test(li.textContent)).length }));
  if (riders.n !== riders.told) throw new Error(`riders sent and told of: ${JSON.stringify(riders)}`);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('netstorm-3d:combahee')));
  if (!saved.done.includes('scout') || !saved.done.includes('raid') || saved.known.length !== 6) throw new Error(`the campaign's progress: ${JSON.stringify(saved)}`);
  console.log(`  objectives listed and ticked; scouted: birds over the sentry, disguised in a veil, four quarters, six mines, the cove; the raid: the first estate wary, the warden run off, the skiffs, ${song.walking} families walking to Amberfield landing, his song, a shell at the mill, a mine struck, the bridge burned, ${riders.n} rider(s), home; the epilogue and its sources`);
  return errors;
};

/**
 * The sky cities (sim/city-map.ts, src/components/ns-city.js, src/city-hud.js): each opened from the
 * main menu, briefed, and drawn (houses, lamps, movers, townsfolk), with no bottom bar, Storm Power
 * or fog; walked through his eyes with W, never onto a blocked cell; a sight reached ticked in the
 * goal panel; the night lighting the lamps; in Altamar, the lifts drawn and ridden up to the hall.
 */
SCENARIOS.cities = async () => {
  const { page, errors } = await open();
  const enter = async (city, title, sights) => {
    await page.evaluate(() => window.NS3D.game.start(window.NS3D.G.setup, { menu: true }));
    await page.waitForSelector(`[data-city="${city}"]`, { timeout: 20000 });
    await page.click(`[data-city="${city}"]`);
    await page.waitForFunction((t) => document.querySelector('#modal h2')?.textContent.startsWith(t), title, { timeout: 30000 });
    const told = await page.evaluate(() => ({ sights: document.querySelectorAll('#modal ol.objectives li').length, how: document.querySelectorAll('#modal ul.how li').length }));
    if (told.sights !== sights || told.how < 3) throw new Error(`${city}'s briefing: ${JSON.stringify(told)}`);
    // the briefing's Controls: the city's own guide, and back; How to play, strolling, the same
    const guide = async (button, back) => {
      await page.click(button);
      await page.waitForFunction((t) => document.querySelector('#modal h2')?.textContent.startsWith(`How to stroll ${t}`) && /walk him/.test(document.getElementById('modal').textContent), title, { timeout: 5000 })
        .catch(async () => { throw new Error(`${city}: ${button} showed "${await page.evaluate(() => document.querySelector('#modal h2')?.textContent)}"`); });
      await page.click('#modal button.main');
      await page.waitForFunction(back, title, { timeout: 5000 });
    };
    await guide('#modal button:has-text("Controls")', (t) => document.querySelector('#modal h2')?.textContent.startsWith(t));
    await page.click('#modal button.main');
    await page.waitForTimeout(1500);
    await guide('#howto', () => !window.NS3D.G.paused);
    const drawn = await page.evaluate(() => {
      const { G, FOG } = window.NS3D, c = document.getElementById('city').components['ns-city'];
      return { city: G.city, meshes: c.group.children.length, folk: c.folk.length, movers: c.movers.length, markers: c.markers.length,
        bar: document.getElementById('bar').style.display, storm: document.getElementById('storm').hidden, fog: FOG.on, listed: document.querySelectorAll('#goalList li').length };
    });
    if (drawn.city !== city || drawn.meshes < 8 || drawn.folk < 10 || !drawn.movers || drawn.markers !== sights || drawn.bar !== 'none' || !drawn.storm || drawn.fog || drawn.listed !== sights) throw new Error(`${city}, drawn: ${JSON.stringify(drawn)}`);
    return drawn;
  };
  const where = () => page.evaluate(() => {
    const { G, NS } = window.NS3D, w = G.world, p = w.priestOf(NS.ME), i = p.y * NS.W + p.x;
    return { x: p.x, y: p.y, level: w.level[i], blocked: w.city.blocked[i], done: document.querySelectorAll('#goalList li.done').length };
  });
  // Concord: through his eyes, east and on with W
  const concord = await enter('concord', 'Concord', 5);
  await page.evaluate(() => { const { G, NS } = window.NS3D; G.selected = G.world.priestOf(NS.ME).id; });
  await page.keyboard.press('v');
  await page.waitForFunction(() => window.NS3D.G.fp?.active, null, { timeout: 10000 });
  await page.evaluate(() => { document.querySelector('a-scene').systems['ns-fp'].yaw = -Math.PI / 2; });
  const from = await where();
  const seen = [];
  await page.keyboard.down('w');
  // for three seconds, and on a slow machine for up to twenty, until he is two cells on
  for (let i = 0; i < 80 && (i < 12 || seen.at(-1).x < from.x + 2); i++) { await page.waitForTimeout(250); seen.push(await where()); }
  await page.keyboard.up('w');
  const line = await page.evaluate(() => document.getElementById('fpInfo')?.textContent ?? '');
  if (seen.at(-1).x <= from.x || seen.some((c) => c.blocked) || !/Next: /.test(line) || /build/.test(line)) throw new Error(`walked east through his eyes: ${JSON.stringify({ from, to: seen.at(-1), line })}`);
  await page.keyboard.press('v');
  // out of his eyes, and his walking by hand let go of, before he is sent on: else an order to
  // stop that a slow machine sends late takes the place of the walk
  await page.waitForFunction(() => !window.NS3D.G.fp?.active, null, { timeout: 10000 });
  await page.waitForTimeout(800);
  // to the Sun quarter's market: ticked (when the goal list is next drawn, not at once)
  for (let tries = 0; ; tries++) {
    await page.evaluate(() => window.NS3D.submit({ t: 'movePriest', x: 165, y: 127 }));
    await fastForward(page, 600);
    if (await page.waitForFunction(() => document.querySelectorAll('#goalList li.done').length === 1, null, { timeout: 10000 }).then(() => true, () => false)) break;
    if (tries) throw new Error(`the Sun quarter's market, reached: ${JSON.stringify(await where())}`);
  }
  // the night: the lamps lit, and told of. Gone to by the clock, half a minute into it: a fixed time
  // on from here is the next morning, if he had to be sent twice
  await page.evaluate(() => {
    const { G, NS } = window.NS3D, w = G.world, cycle = NS.DAY_SECONDS + NS.NIGHT_SECONDS;
    w.tick += Math.round(((NS.DAY_SECONDS + 30 - (w.clockSeconds() % cycle) + cycle) % cycle) * NS.TPS);
  });
  await page.waitForFunction(() => document.getElementById('city').components['ns-city'].lamps.material.opacity > 0.5, null, { timeout: 15000 })
    .catch(() => { throw new Error('the lamps not lit at night'); });
  const night = await page.evaluate(() => [...document.querySelectorAll('#logList li')].some((li) => /Night falls over Concord/.test(li.textContent)));
  if (!night) throw new Error('the nightfall over Concord not told');
  await shadowsTrue(page, 'Concord');
  // Altamar: three levels, the lifts drawn, and ridden up to the domed hall
  const altamar = await enter('altamar', 'Altamar', 6);
  const lifts = await page.evaluate(() => ({ tiered: window.NS3D.G.world.tiered, posts: document.getElementById('terrain').components['ns-terrain'].liftPost.count }));
  if (!lifts.tiered || lifts.posts < 8) throw new Error(`Altamar's lifts: ${JSON.stringify(lifts)}`);
  await page.evaluate(() => window.NS3D.submit({ t: 'movePriest', x: 128, y: 99 }));
  await fastForward(page, 600);
  // (the goal list ticks the sight when it is next drawn: under load, later than at once)
  await page.waitForFunction(() => document.querySelectorAll('#goalList li.done').length >= 2, null, { timeout: 10000 }).catch(() => {});
  const up = await where();
  if (up.level !== 1 || up.y !== 99 || up.done < 2) throw new Error(`ridden up to the domed hall: ${JSON.stringify(up)}`);
  await shadowsTrue(page, 'Altamar');
  // in AR its shadows fall on a real table, far under its highest level
  await page.evaluate(() => { document.querySelector('a-scene').systems['ns-xr'].setMode('ar'); });
  await shadowsReach(page, 'Altamar on a table in AR');
  await page.evaluate(() => { document.querySelector('a-scene').systems['ns-xr'].setMode(null); });
  console.log(`  Concord: ${concord.meshes} meshes, ${concord.folk} townsfolk; walked ${seen.at(-1).x - from.x} cells east through his eyes; the Sun market ticked; the lamps lit at night. Altamar: ${altamar.meshes} meshes, ${lifts.posts / 4} lifts, ridden up to the domed hall`);
  return errors;
};

/**
 * The tower defense campaign (sim/td.ts, src/td-hud.js, src/components/ns-td.js): its map from the
 * main menu, the first battle alone open; the first battle's briefing and its bar, with no bottom
 * bar, goal panel or fog; a platform clicked, its menu, a gun's reach shown as it is pointed at and
 * the gun raised; the first wave called with N and the horde brought down for bounties; the gun's
 * menu and a rank up, its stars over it; Thunder Strike aimed with 1 and cast; the High Priest
 * picked from his portrait and sent along the road with a click, his Rally with 3 and the Storm
 * Hammer aimed with 4 and cast with a click; the Temple Guard aimed with 5, where its Golems would
 * stand shown, called with a click on the road, and standing there; a press on the bar kept as the
 * bar is drawn anew between press and release; How to play the battle's own; the battle won, its stars kept and told as points for
 * the Priest; on the map the next battle open and a skill of his raised with a point, his in the
 * next battle; its briefing's Controls the battle's guide, the main menu's How to play the game's.
 */
SCENARIOS.td = async () => {
  const { page, errors } = await open();
  const screenOf = (x, y) => page.evaluate(([cx, cy]) => {
    const { wx, wz } = window.NS3D, scene = document.querySelector('a-scene'), THREE = AFRAME.THREE;
    const v = new THREE.Vector3(wx(cx), 0.4, wz(cy)).project(scene.camera), r = scene.canvas.getBoundingClientRect();
    return { x: r.left + (v.x + 1) / 2 * r.width, y: r.top + (1 - v.y) / 2 * r.height };
  }, [x, y]);
  const hero = () => page.evaluate(() => {
    const { G, NS } = window.NS3D, td = G.world.td, h = td.hero, p = NS.tdPriest(G.world);
    return { x: p.x, y: p.y, path: p.path.length, picked: G.tdHero, cast: G.tdCast, rally: h.cooldown.rally, hammer: h.cooldown.hammer, down: h.down };
  });
  const state = () => page.evaluate(() => {
    const { G } = window.NS3D, td = G.world.td;
    return { wave: td.wave, killed: td.killed, lives: td.lives, storm: G.world.players.get(1).storm, over: td.over, tower: td.spots[2].tower, rank: td.ranks.get(td.spots[2].tower) ?? 0 };
  });
  await page.waitForSelector('[data-td-open]', { timeout: 20000 });
  await page.click('[data-td-open]');
  await page.waitForSelector('svg.td-map');
  const map = await page.evaluate(() => ({ isles: document.querySelectorAll('.td-isle').length, locked: document.querySelectorAll('.td-isle.locked').length }));
  if (map.isles !== 6 || map.locked !== 5) throw new Error(`the campaign map: ${JSON.stringify(map)}`);
  await page.click('.td-isle[data-battle="mossbridge"]');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent.includes('Mossbridge'), null, { timeout: 30000 });
  await page.click('#modal button.main');
  await page.waitForTimeout(1500);
  // (its bar comes as the battle's first frame is drawn, and on a busy machine that can take longer)
  await page.waitForFunction(() => document.getElementById('tdBar')?.hidden === false, null, { timeout: 20000 }).catch(() => {});
  const drawn = await page.evaluate(() => {
    const c = document.getElementById('td').components['ns-td'];
    return { frames: c.frames.length, gates: c.gates.length, bar: !document.getElementById('tdBar').hidden, bottom: document.getElementById('bar').style.display, goal: document.getElementById('goal').hidden, fog: window.NS3D.FOG.on };
  });
  if (drawn.frames !== 14 || drawn.gates !== 1 || !drawn.bar || drawn.bottom !== 'none' || !drawn.goal || drawn.fog) throw new Error(`the battle drawn: ${JSON.stringify(drawn)}`);
  // a platform's menu: a Crossbow pointed at shows its reach, and is raised
  await cameraStill(page);
  const spot = await page.evaluate(() => window.NS3D.G.world.td.spots[2]);
  let p = await screenOf(spot.x + 1.5, spot.y + 1.5);
  await page.mouse.click(p.x, p.y);
  await page.waitForSelector('#tdMenu:not([hidden]) [data-build="windarcher"]', { timeout: 5000 });
  await page.hover('#tdMenu [data-build="windarcher"]');
  await page.waitForFunction(() => document.getElementById('td').components['ns-td'].cells.count > 10, null, { timeout: 5000 })
    .catch(() => { throw new Error('no reach shown for the Crossbow pointed at'); });
  await page.click('#tdMenu [data-build="windarcher"]');
  await page.waitForFunction(() => window.NS3D.G.world.td.spots[2].tower !== null, null, { timeout: 5000 })
    .catch(() => { throw new Error('the Crossbow not raised from the menu'); });
  // the first wave, called with N; the horde brought down for bounties
  await page.keyboard.press('n');
  await page.waitForFunction(() => window.NS3D.G.world.td.wave === 1, null, { timeout: 5000 }).catch(() => { throw new Error('N called no wave'); });
  const before = await state();
  await fastForward(page, 600);
  const after = await state();
  if (after.killed < 1 || after.storm <= before.storm) throw new Error(`no bounty: ${JSON.stringify({ before, after })}`);
  // the gun's menu: a rank up, its stars over it
  await page.evaluate(() => { window.NS3D.G.world.players.get(1).storm += 500; });
  p = await screenOf(spot.x + 1.5, spot.y + 1.5);
  await page.mouse.click(p.x, p.y);
  await page.waitForSelector('#tdMenu:not([hidden]) [data-up]', { timeout: 5000 });
  await page.click('#tdMenu [data-up]');
  await page.waitForFunction(() => { const { G } = window.NS3D, td = G.world.td; return td.ranks.get(td.spots[2].tower) === 2 && document.getElementById('td').components['ns-td'].badges.size === 1; }, null, { timeout: 5000 })
    .catch(async () => { throw new Error(`no rank up from the menu: ${JSON.stringify(await state())}`); });
  await page.keyboard.press('Escape');
  // Thunder Strike, aimed with 1 and cast with a click
  await page.keyboard.press('1');
  const aimed = await page.evaluate(() => window.NS3D.G.tdCast);
  p = await screenOf(spot.x - 2, spot.y + 2);
  await page.mouse.click(p.x, p.y);
  await page.waitForFunction(() => (window.NS3D.G.world.td.cooldown.get('bomblightingzap') ?? 0) > 0, null, { timeout: 5000 })
    .catch(() => { throw new Error(`Thunder Strike not cast (aimed: ${aimed})`); });
  // the High Priest: picked from his portrait, sent back along the road with a click on it
  await page.click('#tdBar [data-hero="pick"]');
  await page.waitForFunction(() => window.NS3D.G.tdHero === true, null, { timeout: 5000 })
    .catch(async () => { throw new Error(`the Priest not picked from his portrait: ${JSON.stringify(await hero())}`); });
  const from = await hero();
  const to = await page.evaluate(() => { const r = window.NS3D.G.world.td.routes.find((x) => !x.air); return r.cells.at(-13); });
  p = await screenOf(to[0] + 0.5, to[1] + 0.5);
  await page.mouse.click(p.x, p.y);
  await page.waitForFunction(() => window.NS3D.NS.tdPriest(window.NS3D.G.world).path.length > 0, null, { timeout: 5000 })
    .catch(async () => { throw new Error(`the Priest not sent: ${JSON.stringify({ to, him: await hero() })}`); });
  await fastForward(page, 120);
  const sent = await hero();
  if (Math.hypot(sent.x - to[0], sent.y - to[1]) > 3) throw new Error(`the Priest did not get there: ${JSON.stringify({ from, to, sent })}`);
  // his Rally with 3; the Storm Hammer aimed with 4, cast with a click beside him
  await page.keyboard.press('3');
  await page.waitForFunction(() => window.NS3D.G.world.td.hero.cooldown.rally > 0, null, { timeout: 5000 })
    .catch(async () => { throw new Error(`3 called no Rally: ${JSON.stringify(await hero())}`); });
  await page.keyboard.press('4');
  const aiming = (await hero()).cast;
  p = await screenOf(sent.x + 0.5, sent.y + 2.5);
  await page.mouse.click(p.x, p.y);
  await page.waitForFunction(() => window.NS3D.G.world.td.hero.cooldown.hammer > 0, null, { timeout: 5000 })
    .catch(async () => { throw new Error(`the Storm Hammer not cast (aimed: ${aiming}): ${JSON.stringify(await hero())}`); });
  // the Temple Guard: aimed with 5, the cells its Golems would stand on shown, called with a click
  // on the road, standing there gilded
  await page.keyboard.press('5');
  const road = await page.evaluate(() => { const r = window.NS3D.G.world.td.routes.find((x) => !x.air); return r.cells[Math.floor(r.cells.length / 2)]; });
  p = await screenOf(road[0] + 0.5, road[1] + 0.5);
  await page.mouse.move(p.x, p.y);
  await page.waitForFunction(() => document.getElementById('td').components['ns-td'].guard.cells.count > 0, null, { timeout: 5000 })
    .catch(async () => { throw new Error(`no cells shown for the Temple Guard aimed: ${JSON.stringify(await page.evaluate(() => ({ cast: window.NS3D.G.tdCast, hover: window.NS3D.G.hover })))}`); });
  await page.mouse.click(p.x, p.y);
  await page.waitForFunction(() => window.NS3D.G.world.td.allies.size > 0, null, { timeout: 5000 })
    .catch(() => { throw new Error('the Temple Guard did not come'); });
  const drawnGuard = () => {
    const { G } = window.NS3D, td = G.world.td, units = document.querySelector('[ns-units]').components['ns-units'];
    return { n: td.allies.size, rings: document.getElementById('td').components['ns-td'].guard.rings.count, drawn: [...td.allies.keys()].filter((id) => units.byId.has(id)).length };
  };
  await page.waitForFunction(() => {
    const td = window.NS3D.G.world.td, units = document.querySelector('[ns-units]').components['ns-units'];
    return td.allies.size > 0 && document.getElementById('td').components['ns-td'].guard.rings.count === td.allies.size && [...td.allies.keys()].every((id) => units.byId.has(id));
  }, null, { timeout: 5000 })
    .catch(async () => { throw new Error(`the Temple Guard drawn: ${JSON.stringify(await page.evaluate(drawnGuard))}`); });
  const guard = await page.evaluate(drawnGuard);
  await shadowsTrue(page, 'a wave on the road');
  // a press on the bar as it is drawn anew between press and release (his life changing) still
  // calls the act: the bar is patched, its buttons kept. The battle stands still for it: as a wave's
  // last walker comes, the bar's longer text takes a second line and its buttons shift, on a slow
  // machine between the look at where one is and the press on it
  await page.evaluate(() => { const { G, game } = window.NS3D; G.paused = true; G.world.td.hero.cooldown.rally = 0; game.hud.renderGoal(); });
  await page.waitForSelector('#tdBar [data-hero="rally"]:not([disabled])', { timeout: 5000 });
  const rallyAt = await page.evaluate(() => { const r = document.querySelector('#tdBar [data-hero="rally"]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  await page.mouse.move(rallyAt.x, rallyAt.y);
  await page.mouse.down();
  const redrawn = await page.evaluate(() => {
    const { G, game } = window.NS3D, bar = document.getElementById('tdBar'), was = bar.dataset.sig;
    G.world.td.hero.hp = Math.max(1, G.world.td.hero.hp - G.world.td.hero.hpMax * 0.2);
    game.hud.renderGoal();
    return bar.dataset.sig !== was;
  });
  await page.mouse.up();
  await page.evaluate(() => { window.NS3D.G.paused = false; });
  await page.waitForFunction(() => window.NS3D.G.world.td.hero.cooldown.rally > 0, null, { timeout: 5000 })
    .catch(() => { throw new Error(`a press on the Rally lost as the bar was drawn anew (drawn anew: ${redrawn})`); });
  if (!redrawn) throw new Error('the bar was not drawn anew between the press and its release');
  // How to play, in a battle, is the battle's own (the skirmish's keys mean other things here)
  await page.click('#howto');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent === 'How to play a battle' && /Temple Guard/.test(document.getElementById('modal').textContent), null, { timeout: 5000 })
    .catch(() => { throw new Error('How to play in a battle is not the battle\'s own'); });
  await page.click('#modal button.main');
  await page.waitForFunction(() => !window.NS3D.G.paused, null, { timeout: 5000 });
  // (the bar is drawn anew every 150 ms: the Rally may have been called since it last was)
  await page.waitForFunction(() => {
    const bar = document.querySelector('#tdBar .td-hero-bar')?.textContent ?? '';
    return /Rally\s+\d+ s/.test(bar) && /Hammer\s+\d+ s/.test(bar) && /Guard\s+(\d+ s|waits)/.test(bar);
  }, null, { timeout: 5000 })
    .catch(async () => { throw new Error(`the bar does not count down his acts: ${await page.evaluate(() => document.querySelector('#tdBar .td-hero-bar')?.textContent.replace(/\s+/g, ' ').trim())}`); });
  // the battle won: its stars kept and told as points for the Priest, the next battle open
  await page.evaluate(() => {
    const { G, submit, stepWorld } = window.NS3D, w = G.world, td = w.td;
    w.players.get(1).storm += 5000;
    td.spots.forEach((s, k) => { if (s.tower === null) submit({ t: 'tdBuild', spot: k, type: 'sunarcher' }); });
    for (let i = 0; i < 9000 && !td.over; i++) { stepWorld(); if (td.next > 0 && !td.due.length) submit({ t: 'tdWave' }); }
  });
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent.includes('held'), null, { timeout: 15000 })
    .catch(async () => { throw new Error(`the battle not won: ${JSON.stringify(await state())}`); });
  const kept = await page.evaluate(() => JSON.parse(localStorage.getItem('netstorm-3d:td') ?? '{}').stars?.mossbridge ?? 0);
  if (kept < 1) throw new Error('the stars not kept');
  const told = await page.evaluate(() => document.querySelector('#modal .td-gain')?.textContent ?? '');
  if (!told.startsWith(`+${kept} point`)) throw new Error(`the points won not told: "${told}"`);
  await page.click('#modal .row button');
  await page.waitForSelector('svg.td-map', { timeout: 20000 });
  const open2 = await page.evaluate(() => !document.querySelector('.td-isle[data-battle="ferries"]').classList.contains('locked'));
  if (!open2) throw new Error('the second battle still locked after the first was won');
  // his Blessing raised with a point on the map, and his in the next battle
  await page.click('.td-skills [data-skill="bless"]');
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('netstorm-3d:td') ?? '{}').skills?.bless === 1, null, { timeout: 5000 })
    .catch(() => { throw new Error('the Blessing not raised from the map'); });
  await page.click('.td-isle[data-battle="ferries"]');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent.includes('Ferries') && window.NS3D.G.world.td, null, { timeout: 30000 });
  const carried = await page.evaluate(() => window.NS3D.G.world.td.hero.skills.bless);
  if (carried !== 1) throw new Error(`the Blessing raised but not his in the next battle (${carried})`);
  // the briefing's Controls: the battle's guide, and back to the briefing; the main menu's How to
  // play: the game's own, though a battle lies behind it
  const heading = () => page.evaluate(() => document.querySelector('#modal h2')?.textContent ?? '');
  await page.click('#modal button:has-text("Controls")');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent === 'How to play a battle', null, { timeout: 5000 })
    .catch(async () => { throw new Error(`the briefing's Controls showed "${await heading()}"`); });
  await page.click('#modal button.main');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent.includes('Ferries'), null, { timeout: 5000 })
    .catch(async () => { throw new Error(`back from the battle's guide to "${await heading()}"`); });
  await page.evaluate(() => window.NS3D.game.hud.menu());
  await page.click('#modal button:has-text("How to play")');
  await page.waitForFunction(() => document.querySelector('#modal h2')?.textContent === 'How to play', null, { timeout: 5000 })
    .catch(async () => { throw new Error(`the main menu's How to play showed "${await heading()}"`); });
  console.log(`  the map, 1 of 6 open; Mossbridge's ${drawn.frames} platforms; a Crossbow raised by its menu, its reach shown; wave 1 called with N, ${after.killed} brought down for ⚡${after.storm - before.storm}; ranked up to II; Thunder Strike cast; the Priest picked and sent ${Math.round(Math.hypot(sent.x - from.x, sent.y - from.y))} cells, his Rally and Storm Hammer cast, the Temple Guard called (${guard.n}); won with ${kept} star${kept > 1 ? 's' : ''} (+${kept} point${kept > 1 ? 's' : ''}), the Twin Ferries open; the Blessing raised and his there`);
  return errors;
};

/**
 * How long each scenario took alone on CI's machine (seconds, November 2026): the longest are
 * started first when several play at once, and the shares below are made even by these. One not
 * listed counts as 20.
 */
const SECONDS = {
  tiers: 74, fog: 58, dungeon: 54, ritual: 53, cities: 53, combahee: 47, td: 35, night: 33, soak: 32,
  endgame: 26, airship: 25, group: 25, models: 24, dragon: 21, spells: 21, carrier: 20, opponent: 20, gather: 19,
  skirmish: 18, shadows: 30, autocollect: 16, firstperson: 16, levels: 15, tabletop: 12, opening: 11, captive: 11,
  refuse: 10, gallery: 0,
};

/**
 * PLAYTEST_SHARD=k/n: the k-th of n shares of the scenarios, the longest first (CI plays each share
 * on a machine of its own). Each scenario goes to the share with the least to play so far, the same
 * wherever it is worked out.
 */
const SHARE = (process.env.PLAYTEST_SHARD || '1/1').split('/').map(Number);
function share() {
  const [k, n] = SHARE;
  if (!(n >= 1 && k >= 1 && k <= n)) throw new Error(`PLAYTEST_SHARD=${process.env.PLAYTEST_SHARD} is not k/n with 1 ≤ k ≤ n`);
  const seconds = (name) => SECONDS[name] ?? 20, load = Array(n).fill(0), mine = [];
  for (const name of Object.keys(SCENARIOS).sort((a, b) => seconds(b) - seconds(a))) {
    const least = load.indexOf(Math.min(...load));
    load[least] += seconds(name);
    if (least === k - 1) mine.push(name);
  }
  return mine;
}

/**
 * The scenarios named, each in a process (and a browser) of its own, `jobs` at a time in the order
 * given: what each prints comes whole when it is done. One that fails while others run is played
 * once more alone, and said so: software rendering shares the processor, and a scenario that waits
 * for something on the page may wait too long when it is busy, which says nothing about the game.
 * The failures are counted after that.
 */
async function runAll(jobs, names) {
  const queue = [...names];
  const play = (name) => new Promise((done) => {
    const child = spawn(process.execPath, [process.argv[1], name], { env: process.env });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => done({ code, out: out || `✗ ${name}: no word from it (exit ${code})\n` }));
  });
  const started = Date.now(), again = [];
  const worker = async () => {
    for (let name = queue.shift(); name; name = queue.shift()) {
      const { code, out } = await play(name);
      process.stdout.write(code ? out.replace(/^✗ /m, '… ') : out);
      if (code) again.push(name);
    }
  };
  await Promise.all(Array.from({ length: jobs }, worker));
  let lost = 0;
  for (const name of again) {
    const { code, out } = await play(name);
    process.stdout.write(code ? out : out.replace(/^✓ (\S+)/m, '✓ $1, played alone after failing with others running,'));
    if (code) lost++;
  }
  console.log(`${names.length} scenarios${SHARE[1] > 1 ? ` (share ${SHARE.join(' of ')})` : ''}, ${jobs} at a time, in ${((Date.now() - started) / 1000).toFixed(0)} s${again.length ? `; ${again.length} played again alone` : ''}`);
  return lost;
}

// PLAYTEST_JOBS=n plays n scenarios at once (by default one fewer than the processors, at most 3);
// one named plays alone, whatever the share
const JOBS = Math.max(1, Number(process.env.PLAYTEST_JOBS) || Math.min(3, availableParallelism() - 1));
const mine = share();
if (!only && JOBS > 1) {
  failed = await runAll(JOBS, mine);
} else {
  for (const [name, run] of Object.entries(SCENARIOS)) {
    if (only ? name !== only : !mine.includes(name)) continue;
    const started = Date.now();
    try {
      const errors = await run();
      if (errors.length) throw new Error(`page errors:\n  ${[...new Set(errors)].join('\n  ')}`);
      console.log(`✓ ${name} (${((Date.now() - started) / 1000).toFixed(0)} s)`);
    } catch (e) {
      failed++;
      console.log(`✗ ${name}: ${e.message}`);
    }
    // one page at a time: software rendering is slow enough as it is
    for (const page of pages.splice(0)) await page.close();
  }
}
// the browser is not closed: the headless shell Playwright installs took 15 to 30 s to close itself
// on a busy machine, and Playwright kills it (and removes its profile) anyway as this process exits
server.close();
process.exit(failed ? 1 : 0);
