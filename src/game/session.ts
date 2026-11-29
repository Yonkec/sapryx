import { Volume, type Box, type DigRules, MAX_MATERIALS } from '../engine/volume';
import type { TierDef } from './tiers';
import { TRACK, type UpgradeDef } from './upgrades';

export type Vec3 = [number, number, number];

export interface SteerInput {
  /** Point under the cursor in voxel space, or null if the cursor is off the volume. */
  target: Vec3 | null;
  /** True while the player is holding the steer button. */
  steering: boolean;
  /**
   * Slice plane in voxel space (a point and a unit normal), if the view uses one. Left alone, the colony
   * drifts toward food on the plane, and onto the plane itself when it has nothing to eat, so it follows focus.
   */
  plane?: { p: Vec3; n: Vec3 };
}

/** Project a point onto a plane. */
function onPlane(q: Vec3, plane: { p: Vec3; n: Vec3 }): Vec3 {
  const { p, n } = plane;
  const k = (q[0] - p[0]) * n[0] + (q[1] - p[1]) * n[1] + (q[2] - p[2]) * n[2];
  return [q[0] - n[0] * k, q[1] - n[1] * k, q[2] - n[2] * k];
}

export interface DigEvent {
  center: Vec3;
  radius: number;
  /** Voxel bounds that changed, for re-meshing. Null if nothing was eaten this step. */
  box: Box | null;
  /** Voxels eaten this step, summed over materials. */
  eaten: number;
  /** True if any density changed (the colony is actively eating, even if no voxel finished). */
  active: boolean;
  /** Biomass value gained this step (voxels times material value). */
  gain: number;
  /** Smooth measure of what was digested this step: voxel-equivalents of density removed, times value. */
  fed: number;
  /** Material id that made up most of this step's meal. */
  main: number;
  /** Material id the colony is pressed against but cannot digest yet, or 0. */
  blocked: number;
}

/**
 * Colony tuning. Every colony stat derives from the number of divisions bought. Tune with `npm run sim`.
 * Mutable so the sim can try overrides (`npm run sim -- --balance '{"rate0":30}'`).
 */
export const BALANCE = {
  /** Dig radius in voxels: radius0 + radiusPerDiv * divisions. */
  radius0: 1.2,
  radiusPerDiv: 0.55,
  /** Density units removed per second per voxel, before hardness: rate0 * (1 + ratePerDiv * divisions). */
  rate0: 5,
  ratePerDiv: 0.8,
  /** Steering speed in voxels per second: speed0 + speedPerR * radius. */
  speed0: 0.6,
  speedPerR: 0.4,
  /** Speed multiplier while the colony's centre is inside solid matter. */
  solidDrag: 0.25,
  /** Fraction of steering speed used when drifting toward food on its own. */
  drift: 0.25,
  /**
   * Population multiplier per division. A fish takes on the order of 10^13 bacteria, so the count grows
   * by about an order of magnitude per step (12 steps: 1 cell to ~9 trillion). Visuals don't follow it:
   * each rendered cell stands for a clump (see clumps).
   */
  popPerDiv: 12,
  /** Biomass multiplier on material value. */
  yield: 1,
};

/**
 * Simulation state for one tier: the volume, the colony and the economy. No rendering, no DOM,
 * so the same code drives the game and the headless pacing sim (tools/sim.ts).
 */
export class Session {
  readonly vol: Volume;
  readonly rules: DigRules;
  readonly initialSolid = new Int32Array(MAX_MATERIALS);
  /** Voxels digested per material. */
  readonly digested: Float64Array;

  pos: Vec3 = [0, 0, 0];
  divisions = 0;
  enzyme = 0;
  /** Index of the next upgrade on the track. */
  next = 0;
  biomass = 0;
  /** Biomass this life has digested but not yet banked: a surviving spore banks it with the lineage bonus. */
  pending = 0;
  earned = 0;
  elapsed = 0;
  completedAt: number | null = null;
  edibleTotal = 0;

  private eaten = new Float64Array(MAX_MATERIALS);
  private blocked = new Float64Array(MAX_MATERIALS);
  private removed = new Float64Array(MAX_MATERIALS);
  private tmp = new Float64Array(3);
  private starve = 0;

  constructor(readonly tier: TierDef, seed = 1) {
    this.vol = new Volume(tier.size);
    this.rules = { hardness: new Float32Array(MAX_MATERIALS).fill(1), allowed: new Uint8Array(MAX_MATERIALS) };
    tier.materials.forEach((m, i) => { this.rules.hardness[i] = m.hardness; });
    this.digested = new Float64Array(tier.materials.length);
    this.reset(seed);
  }

  reset(seed = 1) {
    const { spawn } = this.tier.generate(this.vol, seed);
    this.vol.clearBorder();
    this.vol.recount();
    this.initialSolid.set(this.vol.solid);
    this.edibleTotal = 0;
    this.tier.materials.forEach((m, i) => { if (Number.isFinite(m.digestTier)) this.edibleTotal += this.initialSolid[i]; });
    this.pos = [...spawn];
    this.divisions = 0;
    this.enzyme = 0;
    this.next = 0;
    this.biomass = 0;
    this.pending = 0;
    this.earned = 0;
    this.elapsed = 0;
    this.completedAt = null;
    this.digested.fill(0);
    this.updateRules();
  }

  // ---- Colony stats, all derived from the upgrade path ----
  /** True population, for display. */
  get cells() { return Math.round(BALANCE.popPerDiv ** this.divisions); }
  /** Rendered cell sprites: doubles per division, each one a clump of the real population. */
  get clumps() { return 2 ** this.divisions; }
  /** Dig radius in voxels. */
  get radius() { return BALANCE.radius0 + BALANCE.radiusPerDiv * this.divisions; }
  /** Density units removed per second per voxel, before hardness. */
  get rate() { return BALANCE.rate0 * (1 + BALANCE.ratePerDiv * this.divisions); }
  /** Steering speed in voxels per second. */
  get speed() { return (BALANCE.speed0 + BALANCE.speedPerR * this.radius) * this.speedMul; }
  /** Run-only speed multiplier (lineage adaptations). */
  speedMul = 1;

  get nextUpgrade(): UpgradeDef | null { return TRACK[this.next] ?? null; }

  /** Move this life's pending biomass into the bank, times `mul`. Returns the amount banked. */
  bank(mul: number) {
    const v = this.pending * mul;
    this.biomass += v;
    this.pending = 0;
    return v;
  }

  canDigest(mat: number) { return this.rules.allowed[mat] === 1; }

  buy(): boolean {
    const u = this.nextUpgrade;
    if (!u || this.biomass < u.cost) return false;
    this.biomass -= u.cost;
    this.next++;
    if (u.effect.kind === 'divide') this.divisions++;
    else { this.enzyme = Math.max(this.enzyme, u.effect.tier); this.updateRules(); }
    return true;
  }

  /** Fraction of edible voxels eaten, 0..1. */
  get consumed() {
    let left = 0;
    this.tier.materials.forEach((m, i) => { if (Number.isFinite(m.digestTier)) left += this.vol.solid[i]; });
    return this.edibleTotal ? 1 - left / this.edibleTotal : 1;
  }

  /** Fraction of a material still solid, 0..1. */
  remaining(mat: number) {
    return this.initialSolid[mat] ? this.vol.solid[mat] / this.initialSolid[mat] : 0;
  }

  step(dt: number, input: SteerInput): DigEvent {
    this.elapsed += dt;
    const R = this.radius, p = this.pos;

    // Movement: steer toward the cursor, or drift toward nearby food (innate chemotaxis).
    let goal: Vec3 | null = null, spd = 0;
    if (input.steering && input.target) { goal = input.target; spd = this.speed; }
    else {
      const step = Math.max(1, Math.round(R / 3));
      if (this.vol.edibleCentroid(p[0], p[1], p[2], R * 1.6 + 2, step, this.rules.allowed, this.tmp)) {
        goal = [this.tmp[0], this.tmp[1], this.tmp[2]];
        spd = this.speed * BALANCE.drift;
      }
      if (input.plane) {
        const off = onPlane(p, input.plane);
        const away = Math.hypot(off[0] - p[0], off[1] - p[1], off[2] - p[2]);
        goal = goal ? onPlane(goal, input.plane) : off;
        // Refocusing moves the colony at full speed; on the plane it just drifts.
        spd = this.speed * (away > 1 ? 1 : BALANCE.drift);
      }
    }
    if (goal) {
      const dx = goal[0] - p[0], dy = goal[1] - p[1], dz = goal[2] - p[2];
      const dist = Math.hypot(dx, dy, dz);
      if (dist > 1e-3) {
        // Cells push slowly through undigested matter, so the colony advances about as fast as it eats.
        // Matter it can't digest (seabed, bone it lacks enzymes for) doesn't slow it: it slides over the top.
        if (this.vol.solidAt(p[0], p[1], p[2]) && this.canDigest(this.vol.materialAt(p[0], p[1], p[2]))) spd *= BALANCE.solidDrag;
        const k = Math.min(dist, spd * dt) / dist;
        p[0] += dx * k; p[1] += dy * k; p[2] += dz * k;
      }
    }
    const N = this.vol.N;
    for (let a = 0; a < 3; a++) p[a] = Math.min(N - 1, Math.max(0, p[a]));
    // Never sink into matter it can't digest; rise onto its surface instead.
    for (let i = 0; i < 6 && this.vol.solidAt(p[0], p[1], p[2]) && !this.canDigest(this.vol.materialAt(p[0], p[1], p[2])); i++) p[1] = Math.min(N - 1, p[1] + 0.5);

    // Digestion.
    const eaten = this.eaten, blocked = this.blocked;
    eaten.fill(0);
    blocked.fill(0);
    this.removed.fill(0);
    const box = this.vol.dig(p[0], p[1], p[2], R, this.rate * dt, this.rules, eaten, blocked, this.removed);
    let total = 0, main = 0, block = 0, gain = 0, fed = 0;
    const mats = this.tier.materials;
    for (let i = 1; i < mats.length; i++) {
      if (this.removed[i]) {
        fed += (this.removed[i] / 255) * mats[i].value;
        if (!main || this.removed[i] > this.removed[main]) main = i;
      }
      if (eaten[i]) {
        total += eaten[i];
        this.digested[i] += eaten[i];
        gain += eaten[i] * mats[i].value;
      }
      // Only a material that can be unlocked later counts as "too hard"; scenery is just scenery.
      if (blocked[i] > 0 && Number.isFinite(mats[i].digestTier) && (!block || blocked[i] > blocked[block])) block = i;
    }
    gain *= BALANCE.yield;
    this.pending += gain;
    this.earned += gain;

    if (this.completedAt === null && this.consumed >= this.tier.clearAt) this.completedAt = this.elapsed;
    if (total) this.starve = 0; else this.starve += dt;
    // "Too hard" only once the colony has gone a moment without eating anything.
    return { center: [p[0], p[1], p[2]], radius: R, box, eaten: total, gain, fed, active: box !== null, main, blocked: this.starve > 0.4 ? block : 0 };
  }

  private updateRules() {
    const { allowed } = this.rules;
    allowed.fill(0);
    this.tier.materials.forEach((m, i) => { allowed[i] = m.digestTier <= this.enzyme ? 1 : 0; });
  }
}
