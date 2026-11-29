import * as THREE from 'three/webgpu';
import { Stage } from './engine/stage';
import { MeshPool, type ChunkMesh } from './engine/meshPool';
import { ChunkMeshes } from './engine/chunkMeshes';
import { createTerrainMaterial, type TerrainMaterial } from './engine/terrainMaterial';
import { SliceVolume } from './engine/sliceVolume';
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

/** Camera distance that frames a colony of radius R. */
const frameDistance = (R: number) => 14 + R * 8;
/** Focus depth change per wheel notch, in voxels: base + perR * colony radius. */
const FOCUS_STEP = { base: 1.5, perR: 0.35 };

/** Wires the simulation (Session) to the renderer, particles, input and HUD. */
export class App {
  private stage: Stage;
  private session: Session;
  private terrain: TerrainMaterial;
  private chunks: ChunkMeshes;
  private pool: MeshPool;
  private slice: SliceVolume;
  /** Point the slice plane passes through (world space). Follows the colony sideways; the wheel sets its depth. */
  private focus = new THREE.Vector3();
  private viewN = new THREE.Vector3(0, 1, 0);
  private sliceOn = true;
  /** Player zoom on top of the automatic framing (Shift or Ctrl + wheel). */
  private zoom = 1;
  private plane = new THREE.Plane();
  private hit = new THREE.Vector3();
  private depthEl: { root: HTMLElement; focus: HTMLElement; colony: HTMLElement; label: HTMLElement };
  private swarm = new Swarm(MAX_CELLS);
  private debris = new Debris(DEBRIS);
  private snow: MarineSnow;
  private hud: Hud;
  private loading: HTMLElement;

  private pointer = new THREE.Vector2(-2, -2);
  private pointerInside = false;
  private steering = false;
  private raycaster = new THREE.Raycaster();
  private colonyWorld = new THREE.Vector3();
  private lastMain = 0;
  private blockedFlash = 0;
  private feeding = 0;
  private lastBlockToast = 0;
  private framedRadius = 0;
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
    this.snow = new MarineSnow(6000, N * 1.2);
    this.swarm.uColor.value.setRGB(...tier.palette.colony);
    this.stage.scene.add(this.chunks.group, this.swarm.mesh, this.debris.mesh, this.snow.mesh);
    this.stage.setLook(tier.palette, N);

    this.hud = new Hud(root.querySelector('#ui')!, this.session, () => this.buy());
    this.depthEl = this.createDepthGauge(root.querySelector('#ui')!);
    this.stage.controls.enableZoom = false; // the wheel is the focus knob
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

    // Slice plane: through the focus point, facing the camera.
    const { camera, controls } = this.stage;
    this.viewN.copy(camera.position).sub(controls.target).normalize();
    this.plane.setFromNormalAndCoplanarPoint(this.viewN, this.focus);

    // Cursor ray: onto the slice plane, or onto the surface with the slice off.
    let target: Vec3 | null = null;
    if (this.pointerInside) {
      this.raycaster.setFromCamera(this.pointer, camera);
      if (this.sliceOn) {
        if (this.raycaster.ray.intersectPlane(this.plane, this.hit)) target = [this.hit.x + half, this.hit.y + half, this.hit.z + half];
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
    const f = this.focus, n = this.viewN;
    const plane = this.sliceOn ? { p: [f.x + half, f.y + half, f.z + half] as Vec3, n: [n.x, n.y, n.z] as Vec3 } : undefined;
    while (simDt > 1e-6) {
      const step = Math.min(simDt, MAX_STEP);
      simDt -= step;
      const ev = s.step(step, { target, steering: this.steering, plane });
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
    this.followFocus(dt);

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
    tm.uPlaneP.value.copy(this.focus);
    tm.uPlaneN.value.copy(this.viewN);
    tm.uSlice.value = this.sliceOn ? 1 : 0;

    this.swarm.uCenter.value.copy(this.colonyWorld);
    this.swarm.uRadius.value = R;
    this.swarm.uCount.value = Math.min(s.clumps, MAX_CELLS);
    this.swarm.uFeeding.value = this.feeding;
    this.swarm.uSize.value = Math.min(1.6, Math.max(0.3, (R * 1.7) / Math.cbrt(s.clumps)));
    // Additive sprites stack up; dim each cell as the colony gets denser so it stays readable.
    this.swarm.uBrightness.value = 0.45 / Math.cbrt(s.clumps);

    const light = this.stage.colonyLight;
    light.position.copy(this.colonyWorld).add(new THREE.Vector3(0, R * 0.8 + 1, 0));
    light.distance = R * 8 + 12;
    light.intensity = (2 + R * R * 2) * (0.5 + this.feeding * 0.6);

    this.followCamera(dt, R);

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
    this.focus.copy(this.colonyWorld);
    this.framedRadius = s.radius;
    const dir = new THREE.Vector3(0.45, 0.85, 0.75).normalize();
    this.stage.controls.target.copy(this.focus);
    this.stage.camera.position.copy(this.focus).addScaledVector(dir, frameDistance(s.radius) * this.zoom);
    this.stage.controls.update();
  }

  /** The focus slides sideways (within the plane) to stay on the colony; only the wheel changes its depth. */
  private followFocus(dt: number) {
    const d = this.colonyWorld.clone().sub(this.focus);
    if (this.sliceOn) d.addScaledVector(this.viewN, -d.dot(this.viewN));
    this.focus.addScaledVector(d, Math.min(1, dt * 4));
  }

  /** Move the focus deeper (+1) or shallower (-1) along the view direction. */
  private refocus(dir: number) {
    const s = this.session, half = s.vol.N / 2;
    const step = FOCUS_STEP.base + FOCUS_STEP.perR * s.radius;
    this.focus.addScaledVector(this.viewN, -dir * step);
    this.focus.clampScalar(-half, half);
  }

  private setZoom(z: number) {
    const { camera, controls } = this.stage;
    const nz = Math.min(5, Math.max(0.4, z));
    const off = camera.position.clone().sub(controls.target).multiplyScalar(nz / this.zoom);
    camera.position.copy(controls.target).add(off);
    this.zoom = nz;
  }

  /** Keep the focus centred; pull the camera back as the colony grows (progress shown by scale). */
  private followCamera(dt: number, R: number) {
    const { camera, controls } = this.stage;
    const delta = this.focus.clone().sub(controls.target).multiplyScalar(Math.min(1, dt * 3));
    controls.target.add(delta);
    camera.position.add(delta);
    if (R !== this.framedRadius) {
      const k = Math.pow(frameDistance(R) / frameDistance(this.framedRadius), Math.min(1, dt * 2));
      const off = camera.position.clone().sub(controls.target).multiplyScalar(k);
      camera.position.copy(controls.target).add(off);
      if (Math.abs(frameDistance(R) - frameDistance(this.framedRadius)) < 0.05) this.framedRadius = R;
      else this.framedRadius += (R - this.framedRadius) * Math.min(1, dt * 2);
    }
    controls.update();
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
      if (e.button !== 0) return;
      this.steering = true;
      el.setPointerCapture(e.pointerId);
    });
    el.addEventListener('pointerup', (e) => { if (e.button === 0) this.steering = false; });
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    el.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (e.shiftKey || e.ctrlKey || !this.sliceOn) this.setZoom(this.zoom * Math.pow(1.12, Math.sign(e.deltaY || e.deltaX)));
      else this.refocus(Math.sign(e.deltaY));
    }, { passive: false });
    addEventListener('blur', () => { this.steering = false; });
    addEventListener('keydown', (e) => {
      if (e.code === 'Space') { e.preventDefault(); this.buy(); }
      else if (e.code === 'KeyF') this.focus.copy(this.colonyWorld);
      else if (e.code === 'KeyV') { this.sliceOn = !this.sliceOn; this.depthEl.root.style.display = this.sliceOn ? '' : 'none'; }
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
    this.updateDepthGauge();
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

  // ---------------------------------------------------------------- depth gauge

  private createDepthGauge(ui: HTMLElement) {
    const root = document.createElement('div');
    root.className = 'depth';
    root.innerHTML = '<div class="depth-label">Focus</div><div class="depth-track"><div class="depth-colony"></div><div class="depth-focus"></div></div><div class="depth-hint">Wheel</div>';
    ui.append(root);
    return {
      root,
      focus: root.querySelector<HTMLElement>('.depth-focus')!,
      colony: root.querySelector<HTMLElement>('.depth-colony')!,
      label: root.querySelector<HTMLElement>('.depth-label')!,
    };
  }

  /** Focus and colony depth along the view axis, across the volume's extent on that axis. */
  private updateDepthGauge() {
    const n = this.viewN, half = this.session.vol.N / 2;
    const ext = half * (Math.abs(n.x) + Math.abs(n.y) + Math.abs(n.z));
    const at = (p: THREE.Vector3) => `${(100 * (-p.dot(n) + ext)) / (2 * ext)}%`;
    this.depthEl.focus.style.top = at(this.focus);
    this.depthEl.colony.style.top = at(this.colonyWorld);
  }
}
