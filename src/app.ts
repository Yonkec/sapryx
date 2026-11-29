import * as THREE from 'three/webgpu';
import { Stage } from './engine/stage';
import { MeshPool, type ChunkMesh } from './engine/meshPool';
import { ChunkMeshes } from './engine/chunkMeshes';
import { createTerrainMaterial, type TerrainMaterial } from './engine/terrainMaterial';
import { SliceVolume } from './engine/sliceVolume';
import { SliceView, INSET } from './view/sliceView';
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

  private pointer = new THREE.Vector2(-2, -2);
  private pointerInside = false;
  private steering = false;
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
    this.chunks = new ChunkMeshes(N, CHUNK, this.terrain.material);
    this.pool = new MeshPool(this.session.vol, CHUNK, palette, (r) => this.onMesh(r));
    this.snow = new MarineSnow(6000, N * 1.2);
    this.swarm.uColor.value.setRGB(...tier.palette.colony);
    this.stage.scene.add(this.chunks.group, this.swarm.mesh, this.debris.mesh, this.snow.mesh);
    this.stage.setLook(tier.palette, N);

    this.hud = new Hud(root.querySelector('#ui')!, this.session, () => this.buy());
    this.view = new SliceView(this.stage.camera, this.stage.scene, root.querySelector('#ui')!, N, tier.palette.colony);
    this.stage.setInset(this.view.insetCamera, INSET);
    this.stage.controls.enabled = false; // the slice view places the camera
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

    // Slice plane and camera, from the slice view.
    const camera = this.stage.camera;
    this.view.update(dt, this.colonyWorld, s.radius);
    const view = this.view;

    // Cursor ray: onto the slice plane, or onto the surface with the slice off.
    let target: Vec3 | null = null;
    if (this.pointerInside) {
      this.raycaster.setFromCamera(this.pointer, camera);
      if (this.sliceOn) {
        if (this.raycaster.ray.intersectPlane(view.plane, this.hit)) target = [this.hit.x + half, this.hit.y + half, this.hit.z + half];
      } else {
        const o = this.raycaster.ray.origin, d = this.raycaster.ray.direction;
        target = s.vol.raycast([o.x + half, o.y + half, o.z + half], [d.x, d.y, d.z]);
      }
    }
    if (target) this.terrain.uCursor.value.set(target[0] - half, target[1] - half, target[2] - half);
    else this.terrain.uCursor.value.set(0, -9999, 0);

    // Simulation, in fixed-size slices.
    let simDt = this.ready ? dt * this.timeScale : 0;
    let eaten = 0, active = false, blocked = 0;
    const f = view.plane.coplanarPoint(new THREE.Vector3()), n = view.n;
    while (simDt > 1e-6) {
      const step = Math.min(simDt, MAX_STEP);
      simDt -= step;
      const ev = s.step(step, { target, steering: this.steering });
      if (ev.box) {
        this.pool.markBox(ev.box.x0, ev.box.y0, ev.box.z0, ev.box.x1, ev.box.y1, ev.box.z1);
        this.slice.markBox(ev.box);
      }
      eaten += ev.eaten;
      active ||= ev.active;
      if (ev.main) this.lastMain = ev.main;
      if (ev.blocked) blocked = ev.blocked;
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
    tm.uCursorR.value = R;
    tm.uPlaneP.value.copy(f);
    tm.uPlaneN.value.copy(n);
    tm.uPlaneU.value.copy(view.u);
    tm.uPlaneV.value.copy(view.v);
    tm.uSlice.value = this.sliceOn ? 1 : 0;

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
    const shown = !this.sliceOn || view.onSlice(this.colonyWorld, R);
    this.swarm.mesh.visible = this.debris.mesh.visible = shown;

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
    this.view.zoom = 1;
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
    el.addEventListener('pointermove', (e) => {
      this.pointer.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
      this.pointerInside = true;
    });
    el.addEventListener('pointerleave', () => { this.pointerInside = false; });
    el.addEventListener('pointerdown', (e) => {
      if (e.button === 0) this.steering = true;
      else if (e.button === 2) this.orbiting = true;
      else return;
      el.setPointerCapture(e.pointerId);
    });
    el.addEventListener('pointermove', (e) => { if (this.orbiting) this.view.orbit(e.movementX, e.movementY); });
    el.addEventListener('pointerup', (e) => {
      if (e.button === 0) this.steering = false;
      else if (e.button === 2) this.orbiting = false;
    });
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    el.addEventListener('wheel', (e) => {
      e.preventDefault();
      const dir = Math.sign(e.deltaY || e.deltaX);
      if (e.shiftKey || e.ctrlKey || !this.sliceOn) this.view.setZoom(this.view.zoom * Math.pow(1.15, dir));
      else this.view.step(dir, this.session.radius);
    }, { passive: false });
    addEventListener('blur', () => { this.steering = false; this.orbiting = false; });
    addEventListener('keydown', (e) => {
      if (e.code === 'Space') { e.preventDefault(); this.buy(); }
      else if (e.code === 'KeyF') this.view.focusOn(this.colonyWorld);
      else if (e.code === 'Tab') { e.preventDefault(); this.view.setAxis(this.view.axisIndex + (e.shiftKey ? -1 : 1), this.colonyWorld); }
      else if (e.code === 'KeyV') { this.sliceOn = !this.sliceOn; this.view.setVisible(this.sliceOn); }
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
