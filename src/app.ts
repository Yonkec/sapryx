import * as THREE from 'three/webgpu';
import { Stage } from './engine/stage';
import { MeshPool, type ChunkMesh } from './engine/meshPool';
import { ChunkMeshes } from './engine/chunkMeshes';
import { createTerrainMaterial, type TerrainMaterial } from './engine/terrainMaterial';
import { SliceVolume } from './engine/sliceVolume';
import { SliceView } from './view/sliceView';
import { Life, LIFE } from './game/lifecycle';
import { RunHud } from './ui/runHud';

const fmtN = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(1)}k` : Math.round(v).toString());
import { Swarm } from './engine/particles/swarm';
import { Debris } from './engine/particles/debris';
import { MarineSnow } from './engine/particles/marineSnow';
import { Session, type Vec3 } from './game/session';
import { meshPalette, type TierDef } from './game/tiers';
import { Hud, fmt } from './ui/hud';

const CHUNK = 32;
const MAX_CELLS = 4096;
const DEBRIS = 65536;
/** Longest simulation step; slow frames and fast-forward are split into steps this size. */
const MAX_STEP = 1 / 30;


/** Wires the simulation (Session) to the renderer, particles, input and HUD. */
export class App {
  private stage: Stage;
  private session: Session;
  private terrain: TerrainMaterial;
  private chunks: ChunkMeshes;
  private pool: MeshPool;
  private slice: SliceVolume;
  private view: SliceView;
  private sliceOn = true;
  private hit = new THREE.Vector3();
  private swarm = new Swarm(MAX_CELLS);
  private debris = new Debris(DEBRIS);
  private snow: MarineSnow;
  private hud: Hud;
  private loading: HTMLElement;

  private life = new Life();
  private runHud: RunHud;
  /** Last known pointer in NDC, and where the left button went down (to tell a click from a drag). */
  private pointer = new THREE.Vector2(-2, -2);
  private pointerInside = false;
  private downAt: { x: number; y: number } | null = null;
  private scanning = false;
  private aimHit: Vec3 | null = null;
  private sporeMesh: THREE.Mesh;
  private stalk: THREE.Mesh;
  /** Predicted drift path for a drop at the cursor, and where it would land (voxel coords). */
  private pathLine: THREE.Line;
  private pathLanding: Vec3 | null = null;
  private pathAge = 1;
  /** Where the camera looks when there's no colony. */
  private focusWorld = new THREE.Vector3();
  private orbiting = false;
  private raycaster = new THREE.Raycaster();
  private colonyWorld = new THREE.Vector3();
  private lastMain = 0;
  private blockedFlash = 0;
  private feeding = 0;
  private lastBlockToast = 0;
  private timeScale = 1;
  private shownComplete = false;
  private ready = false;
  private meshStats = { count: 0, latencySum: 0, latencyMax: 0, workerMs: 0 };
  private frameTimes: number[] = [];

  constructor(private root: HTMLElement, private tier: TierDef) {
    this.loading = root.querySelector('#loading')!;
    this.stage = new Stage(root.querySelector('#app')!);
    this.session = new Session(tier);
    const N = tier.size;

    const palette = meshPalette(tier);
    this.slice = new SliceVolume(this.session.vol, palette);
    this.terrain = createTerrainMaterial(tier.palette.vein, tier.palette.colony, this.slice.texture, N);
    this.chunks = new ChunkMeshes(N, CHUNK, this.terrain.material, [this.terrain.ghost]);
    this.pool = new MeshPool(this.session.vol, CHUNK, palette, (r) => this.onMesh(r));
    this.snow = new MarineSnow(9000, N * 1.2, N / 2, LIFE.current);
    this.swarm.uColor.value.setRGB(...tier.palette.colony);
    this.stage.scene.add(this.chunks.group, this.swarm.mesh, this.debris.mesh, this.snow.mesh);
    this.stage.setLook(tier.palette, N);

    this.hud = new Hud(root.querySelector('#ui')!, this.session, () => this.buy());
    this.view = new SliceView(this.stage.camera, this.stage.scene, root.querySelector('#ui')!, N, tier.palette.colony);
    this.stage.controls.enabled = false; // the slice view places the camera
    this.view.setVisible(false);
    this.view.zoom = 0.85; // follows the colony but keeps the carcass in view
    this.runHud = new RunHud(root.querySelector('#ui')!, (i) => this.life.pick(i), () => this.life.sporulate());
    const glow = new THREE.MeshBasicMaterial({ color: new THREE.Color(...tier.palette.colony).multiplyScalar(2.5) });
    this.sporeMesh = new THREE.Mesh(new THREE.SphereGeometry(0.8, 16, 12), glow);
    this.stalk = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.6, 1, 10).translate(0, 0.5, 0), glow);
    this.sporeMesh.visible = this.stalk.visible = false;
    const pg = new THREE.BufferGeometry();
    pg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(401 * 3), 3));
    this.pathLine = new THREE.Line(pg, new THREE.LineBasicMaterial({ color: new THREE.Color(...tier.palette.colony), transparent: true, opacity: 0.75 }));
    this.pathLine.frustumCulled = false;
    this.pathLine.visible = false;
    this.stage.scene.add(this.sporeMesh, this.stalk, this.pathLine);
    this.bindInput();
  }

  async start() {
    this.setLoading('Starting renderer…');
    await this.stage.init();
    this.resetView();
    this.pool.markAll();
    let last = performance.now();
    this.stage.renderer.setAnimationLoop(() => {
      const now = performance.now();
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      this.frame(dt, now / 1000);
    });
  }

  // ---------------------------------------------------------------- frame

  private frame(dt: number, t: number) {
    const s = this.session, N = s.vol.N, half = N / 2;
    this.frameTimes.push(dt * 1000);
    if (this.frameTimes.length > 120) this.frameTimes.shift();

    if (!this.ready) {
      if (this.pool.pending === 0) { this.ready = true; this.loading.style.display = 'none'; }
      else this.setLoading(`Growing the fish fall… ${this.chunks.chunkCount - this.pool.pending}/${this.chunks.chunkCount}`);
    }

    const camera = this.stage.camera;
    const view = this.view;
    const life = this.life;
    const simTotal = this.ready && life.mode !== 'draft' ? dt * this.timeScale : 0;

    // Camera: on the colony while it lives, on the spore while it drifts, else where it last was.
    if (life.mode === 'grow' || life.mode === 'fruiting') this.focusWorld.copy(this.colonyWorld);
    else if (life.spore) this.focusWorld.set(life.spore.p[0] - half, life.spore.p[1] - half, life.spore.p[2] - half);
    view.update(dt, this.focusWorld, s.radius);

    // Aiming: the point on the carcass under the cursor; a click drops a spore straight above it.
    this.aimHit = null;
    if (life.mode === 'aim' && this.pointerInside) {
      this.raycaster.setFromCamera(this.pointer, camera);
      const o = this.raycaster.ray.origin, d = this.raycaster.ray.direction;
      this.aimHit = s.vol.raycast([o.x + half, o.y + half, o.z + half], [d.x, d.y, d.z]);
    }
    // Preview: the path a spore dropped here would drift along (without gusts), refreshed ~10 times a second.
    this.pathAge += dt;
    if (!this.aimHit) { this.pathLine.visible = false; this.pathLanding = null; }
    else if (this.pathAge > 0.1) {
      this.pathAge = 0;
      this.aimDrop = this.solveDrop(this.aimHit, t);
      const pts = life.predict(this.aimDrop, t, s.vol);
      const a = this.pathLine.geometry.getAttribute('position') as THREE.BufferAttribute;
      pts.forEach((p, i) => a.setXYZ(i, p[0] - half, p[1] - half, p[2] - half));
      a.needsUpdate = true;
      this.pathLine.geometry.setDrawRange(0, pts.length);
      this.pathLine.visible = true;
      this.pathLanding = pts[pts.length - 1];
    }
    const ring = this.pathLanding;
    if (ring) this.terrain.uCursor.value.set(ring[0] - half, ring[1] - half, ring[2] - half);
    else this.terrain.uCursor.value.set(0, -9999, 0);

    // Simulation, in fixed-size slices.
    let simDt = simTotal;
    let eaten = 0, active = false, blocked = 0;
    const f = view.plane.coplanarPoint(new THREE.Vector3()), n = view.n;
    s.speedMul = life.speedMul;
    while (simDt > 1e-6) {
      const step = Math.min(simDt, MAX_STEP);
      simDt -= step;
      if (life.mode === 'drift') {
        const r = life.stepSpore(step, t, s.vol);
        if (r === 'landed') { s.pos = [...life.spore!.p]; this.onLanded(); }
        else if (r === 'eaten') {
          const kept = s.bank(LIFE.lossKeep);
          this.hud.toast(`A passing amphipod ate your spore. The lineage ends; half its harvest is kept (+${fmtN(kept)} biomass).`, 'warn');
        }
        continue;
      }
      if (life.mode === 'fruiting') {
        const R0 = s.radius;
        if (life.stepFruiting(step, [s.pos[0], s.pos[1] + 5 + R0 * 1.5, s.pos[2]])) this.hud.toast('Spore released. Hope the current is kind.');
        continue;
      }
      if (life.mode !== 'grow') break;
      // The colony goes where it wants: a slow random wander, bent toward food by instinct.
      const R0 = s.radius, tmp = new Float64Array(3);
      let food: Vec3 | null = null, scent = false;
      if (s.vol.edibleCentroid(s.pos[0], s.pos[1], s.pos[2], R0 * 2.5 + 3, Math.max(1, Math.round(R0 / 3)), s.rules.allowed, tmp)) {
        const dx = tmp[0] - s.pos[0], dy = tmp[1] - s.pos[1], dz = tmp[2] - s.pos[2], l = Math.hypot(dx, dy, dz);
        if (l > 0.3) food = [dx / l, dy / l, dz / l];
      } else if (s.vol.edibleCentroid(s.pos[0], s.pos[1], s.pos[2], R0 * 2.5 + 22, 3, s.rules.allowed, tmp)) {
        // Nothing within reach: a faint scent from farther off, so a colony that lands beside food can find it.
        const dx = tmp[0] - s.pos[0], dy = tmp[1] - s.pos[1], dz = tmp[2] - s.pos[2], l = Math.hypot(dx, dy, dz);
        if (l > 0.3) { food = [dx / l, dy / l, dz / l]; scent = true; }
      }
      const h = life.heading(step, food, scent);
      const ev = s.step(step, { target: [s.pos[0] + h[0] * 20, s.pos[1] + h[1] * 20, s.pos[2] + h[2] * 20], steering: true });
      if (ev.box) {
        this.pool.markBox(ev.box.x0, ev.box.y0, ev.box.z0, ev.box.x1, ev.box.y1, ev.box.z1);
        this.slice.markBox(ev.box);
      }
      eaten += ev.eaten;
      active ||= ev.active;
      if (ev.main) this.lastMain = ev.main;
      if (ev.blocked) blocked = ev.blocked;
      if (life.stepGrow(step, ev.fed)) {
        const kept = s.bank(LIFE.lossKeep);
        this.hud.toast(`Your colony starved before it could sporulate. The lineage ends; half its harvest is kept (+${fmtN(kept)} biomass).`, 'warn');
        break;
      }
    }
    const R = s.radius;
    this.colonyWorld.set(s.pos[0] - half, s.pos[1] - half, s.pos[2] - half);

    // Feeding feedback: debris burst, terrain glow, colony light.
    this.feeding += ((active ? 1 : 0) - this.feeding) * Math.min(1, dt * 6);
    if (active || eaten) {
      const n = eaten * 14 + (active ? 2 + R : 0) * this.timeScale;
      this.debris.spawn(Math.min(n, DEBRIS / 40), this.colonyWorld, R * 1.1, s.tier.materials[this.lastMain].particle);
    }
    this.debris.uTarget.value.copy(this.colonyWorld);
    this.debris.uAbsorbR.value = Math.max(0.8, R * 0.5);
    this.debris.uSize.value = 0.18 + R * 0.04;
    if (blocked) {
      this.blockedFlash = 1;
      if (t - this.lastBlockToast > 5) {
        this.lastBlockToast = t;
        const m = s.tier.materials[blocked];
        this.hud.toast(`${m.name} is too hard to digest yet. Keep evolving.`, 'warn');
      }
    }
    this.blockedFlash = Math.max(0, this.blockedFlash - dt * 1.5);

    const tm = this.terrain;
    tm.uColony.value.copy(this.colonyWorld);
    tm.uColonyR.value = R;
    tm.uFeeding.value = this.feeding;
    tm.uBlocked.value = this.blockedFlash;
    tm.uCursorR.value = this.life.mode === 'aim' ? 3 : R;
    tm.uPlaneP.value.copy(f);
    tm.uPlaneN.value.copy(n);
    tm.uPlaneU.value.copy(view.u);
    tm.uPlaneV.value.copy(view.v);

    this.swarm.uCenter.value.copy(this.colonyWorld);
    this.swarm.uRadius.value = R;
    this.swarm.uCount.value = Math.min(s.clumps, MAX_CELLS);
    this.swarm.uFeeding.value = this.feeding;
    this.swarm.uSize.value = Math.min(1.6, Math.max(0.3, (R * 1.7) / Math.cbrt(s.clumps)));
    // Additive sprites stack up; dim each cell as the colony gets denser so it stays readable.
    this.swarm.uBrightness.value = 0.45 / Math.cbrt(s.clumps);

    const light = this.stage.colonyLight;
    light.position.copy(this.colonyWorld).addScaledVector(n, R * 0.8 + 1);
    light.distance = R * 8 + 12;
    light.intensity = (2 + R * R * 2) * (0.5 + this.feeding * 0.6);

    view.updateMarker(this.colonyWorld, R);
    // The colony is drawn only on its own slice; elsewhere the marker and the inset show where it is.
    const alive = life.mode === 'grow' || life.mode === 'fruiting';
    view.setMarkerVisible(alive);
    this.swarm.mesh.visible = this.debris.mesh.visible = alive;
    if (!alive) light.intensity = 0;
    // Spore and fruiting body.
    this.sporeMesh.visible = life.mode === 'drift' && !!life.spore;
    if (life.spore) this.sporeMesh.position.set(life.spore.p[0] - half, life.spore.p[1] - half, life.spore.p[2] - half);
    this.stalk.visible = life.mode === 'fruiting';
    if (this.stalk.visible) {
      this.stalk.position.copy(this.colonyWorld);
      this.stalk.scale.set(1 + R * 0.3, (5 + R * 1.5) * Math.min(1, life.fruitingT / 1.6), 1 + R * 0.3);
    }
    this.terrain.uSlice.value = this.scanning ? 1 : 0;
    this.runHud.update(life, this.scanning, s.tier.materials[this.lastMain]?.name ?? '', s.pending);

    // GPU work.
    this.pool.pump();
    this.slice.pump(dt);
    this.swarm.step(this.stage.renderer, dt, t);
    this.debris.step(this.stage.renderer, dt, t);
    this.snow.step(this.stage.renderer, dt, t);
    this.stage.render();

    if (s.completedAt !== null && !this.shownComplete) {
      this.shownComplete = true;
      this.hud.showComplete(() => this.restart(), () => {});
    }
    this.uiTick(dt);
  }

  // ---------------------------------------------------------------- camera

  private resetView() {
    const s = this.session, half = s.vol.N / 2;
    this.colonyWorld.set(s.pos[0] - half, s.pos[1] - half, s.pos[2] - half);
    this.view.setAxis(this.view.axisIndex, this.colonyWorld);
    this.view.zoom = 0.85;
  }

  // ---------------------------------------------------------------- life cycle

  /** Release a fresh spore high above the point under the cursor. */
  private dropSpore() {
    if (this.life.mode !== 'aim' || !this.aimHit || !this.ready) return;
    this.life.drop(...(this.aimDrop ?? this.dropPoint(this.aimHit)));
    this.pathLine.visible = false;
    this.pathLanding = null;
  }

  /** Spores are released this far above the point you aim at. */
  private dropPoint(hit: Vec3): Vec3 {
    return [hit[0], Math.min(this.session.vol.N - 6, hit[1] + 28), hit[2]];
  }

  /** Release point whose drift (in the current right now, without gusts) lands on the point you aim at. */
  private aimDrop: Vec3 | null = null;
  private solveDrop(hit: Vec3, t: number): Vec3 {
    const N = this.session.vol.N;
    const p = this.dropPoint(hit);
    for (let i = 0; i < 4; i++) {
      const pts = this.life.predict(p, t, this.session.vol);
      const end = pts[pts.length - 1];
      const ex = hit[0] - end[0], ez = hit[2] - end[2];
      if (ex * ex + ez * ez < 1) break;
      p[0] = Math.max(3, Math.min(N - 4, p[0] + ex));
      p[2] = Math.max(3, Math.min(N - 4, p[2] + ez));
    }
    return p;
  }

  private onLanded() {
    const life = this.life;
    if (life.mode === 'draft') {
      const mul = 1 + LIFE.lineageBonus * life.generation;
      const banked = this.session.bank(mul);
      this.hud.toast(`Your spore survived: +${fmtN(banked)} biomass banked (×${mul.toFixed(2)}). Generation ${life.generation}: choose an adaptation.`, 'big');
    }
    else this.hud.toast('A new life begins.');
  }

  // ---------------------------------------------------------------- actions

  private buy() {
    const s = this.session;
    const u = s.nextUpgrade;
    if (!u || !s.buy()) return;
    if (u.effect.kind === 'enzyme') this.hud.toast(`${u.name}: ${u.desc.replace(/^Digest /, '')} are food now`, 'big');
    else this.hud.toast(`${u.name}: ${fmt(s.cells)} cells`);
    this.hud.update();
  }

  private restart() {
    this.session.reset();
    this.pool.markAll();
    this.slice.rebuild();
    this.shownComplete = false;
    this.ready = false;
    this.loading.style.display = '';
    this.hud.hideComplete();
    this.resetView();
  }

  // ---------------------------------------------------------------- mesh results

  private onMesh(r: ChunkMesh) {
    this.chunks.apply(r);
    if (!this.ready) return; // startup meshing isn't representative of play
    const m = this.meshStats;
    m.count++;
    m.latencySum += r.latencyMs;
    m.latencyMax = Math.max(m.latencyMax, r.latencyMs);
    m.workerMs += r.workerMs;
  }

  // ---------------------------------------------------------------- input + UI

  private bindInput() {
    const el = this.stage.renderer.domElement;
    // The mouse is the camera (drag rotates, wheel zooms); a click while aiming drops a spore.
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.button !== 2) return;
      this.orbiting = true;
      if (e.button === 0) this.downAt = { x: e.clientX, y: e.clientY };
      el.setPointerCapture(e.pointerId);
    });
    el.addEventListener('pointermove', (e) => {
      this.pointer.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
      this.pointerInside = true;
      if (this.orbiting) this.view.orbit(e.movementX, e.movementY);
    });
    el.addEventListener('pointerleave', () => { this.pointerInside = false; });
    el.addEventListener('pointerup', (e) => {
      this.orbiting = false;
      const d = this.downAt;
      this.downAt = null;
      if (e.button === 0 && d && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 6) this.dropSpore();
    });
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    el.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.view.setZoom(this.view.zoom * Math.pow(1.15, Math.sign(e.deltaY || e.deltaX)));
    }, { passive: false });
    addEventListener('blur', () => { this.orbiting = false; this.scanning = false; });
    addEventListener('keyup', (e) => { if (e.code === 'KeyX' || e.code === 'ShiftLeft' || e.code === 'ShiftRight') this.scanning = false; });
    addEventListener('keydown', (e) => {
      if (e.code === 'KeyX' || e.code === 'ShiftLeft' || e.code === 'ShiftRight') { this.scanning = true; return; }
      if (e.code === 'Space') { e.preventDefault(); this.buy(); }
      else if (e.code === 'KeyR') this.life.sporulate();
      else if (e.code === 'Digit1' || e.code === 'Digit2' || e.code === 'Digit3') this.life.pick(Number(e.code.slice(5)) - 1);
      else if (e.code === 'F3' || e.code === 'Backquote') { e.preventDefault(); this.hud.togglePerf(); }
      else if (e.code === 'KeyT' && this.hud.perfVisible) this.timeScale = this.timeScale === 1 ? 4 : 1;
      else if (e.code === 'KeyG' && this.hud.perfVisible) { const u = this.session.nextUpgrade; if (u) this.session.biomass += u.cost; }
      else if (e.code === 'KeyB' && this.hud.perfVisible) this.stage.bloomOn = !this.stage.bloomOn;
    });
  }

  private uiAccum = 0;
  private uiTick(dt: number) {
    this.uiAccum += dt;
    if (this.uiAccum < 0.1) return;
    this.uiAccum = 0;
    this.hud.update();
    if (!this.hud.perfVisible) return;
    const ft = [...this.frameTimes].sort((a, b) => a - b);
    const avg = ft.reduce((a, b) => a + b, 0) / ft.length;
    const m = this.meshStats;
    this.hud.setPerf([
      `${this.stage.backend} · ${this.tier.size}³ · ${this.chunks.chunkCount} chunks · meshing ${this.pool.mode}${this.pool.workerCount ? ` ×${this.pool.workerCount}` : ''}`,
      `fps ${(1000 / avg).toFixed(0)} · frame ${avg.toFixed(1)} ms · p95 ${(ft[Math.floor(ft.length * 0.95)] ?? 0).toFixed(1)} ms`,
      `tris ${(this.chunks.triangles / 1000).toFixed(0)}k · buffer grows ${this.chunks.grows} · pending ${this.pool.pending}`,
      `remesh ${m.count} · latency avg ${(m.latencySum / Math.max(1, m.count)).toFixed(1)} ms, max ${m.latencyMax.toFixed(0)} · ${(m.workerMs / Math.max(1, m.count)).toFixed(1)} ms/chunk`,
      `cells ${fmt(this.session.cells)} (${Math.min(this.session.clumps, MAX_CELLS)} drawn) · debris ~${(this.debris.live / 1000).toFixed(1)}k live / ${DEBRIS / 1024}k`,
      `[T] time ×${this.timeScale} · [B] bloom ${this.stage.bloomOn ? 'on' : 'off'} · [G] grant next step`,
    ].join('\n'));
  }

  private setLoading(text: string) { this.loading.textContent = text; }
}
