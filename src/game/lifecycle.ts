import type { Volume } from '../engine/volume';
import type { Vec3 } from './session';

/**
 * One colony's life cycle, on top of a Session (which owns the volume, the eating and the permanent upgrades).
 *
 *   aim ──drop──▶ drift ──lands──▶ grow ──sporulate──▶ fruiting ──▶ drift ──lands──▶ draft ──pick──▶ grow …
 *                   │                │                                 │
 *                   │             starves                           eaten
 *                   ▼                ▼                                 ▼
 *                 (a fresh drop is never eaten)   the lineage ends: all adaptations lost, back to aim
 *
 * A lineage is the current streak of life: each spore that survives adds a generation and one adaptation
 * (a run-only perk that stacks). Death ends the lineage and loses every adaptation; the permanent skill
 * tree lives in the Session and is never lost.
 * Pure logic, no rendering, so the sim can drive it too.
 */
export type Mode = 'aim' | 'drift' | 'grow' | 'fruiting' | 'draft';

export interface Adaptation { key: string; name: string; desc: string }

export const ADAPTATIONS: Adaptation[] = [
  { key: 'senses', name: 'Keen senses', desc: 'The colony is drawn harder toward food' },
  { key: 'thrift', name: 'Thrifty', desc: 'Burns energy 20% slower' },
  { key: 'appetite', name: 'Big appetite', desc: 'Absorb 30% more energy, and faster' },
  { key: 'coat', name: 'Tough coat', desc: 'Sporulated spores: +25% survival' },
  { key: 'cilia', name: 'Strong cilia', desc: 'Moves 25% faster' },
  { key: 'reserves', name: 'Fat reserves', desc: '30% more energy to spend' },
];

/** Tuning for the life cycle. */
export const LIFE = {
  /** Energy a colony starts each life with, and its cap. */
  energy: 10,
  /** Energy burned per second at birth, and how much faster it burns per second of age. */
  drain: 0.5,
  drainPerSec: 0.02,
  /** Most energy a colony can absorb per second, however rich the food (Big appetite raises it). */
  maxIntake: 2.5,
  /** Each generation a lineage survives adds this to the biomass multiplier a surviving spore banks. */
  lineageBonus: 0.25,
  /** Share of its biomass a life banks when the lineage ends (starved or eaten). */
  lossKeep: 0.5,
  /** Energy per voxel-equivalent digested (times the material's value). Plain flesh at birth gives about +1.4/s. */
  bite: 0.4,
  /** Pull toward food, 0..1, before adaptations: low on purpose, the colony is mostly blind. */
  instinct: 0.25,
  /** Spores sink this fast (voxels/s) and drift sideways with the current at up to this speed. */
  sink: 7,
  current: 6,
  /** Random gusts on top of the current (voxels/s), so a drop never lands exactly where the preview says. */
  gust: 2.5,
  /** A sporulated spore is launched upward at this speed before it sinks. */
  launch: 10,
  /** Seconds the fruiting body takes to grow. */
  fruiting: 1.6,
  /** Spore survival odds: base, plus this much at full energy (Tough coat adds 0.25 per stack). */
  survivalBase: 0.3,
  survivalEnergy: 0.6,
};

export interface Spore { p: Vec3; v: Vec3; coat: number; fresh: boolean; age: number; /** Age at which a predator takes it (Infinity: it survives). */ doomAt: number }

export class Life {
  mode: Mode = 'aim';
  spore: Spore | null = null;
  energy = 0;
  age = 0;
  generation = 0;
  adaptations: Adaptation[] = [];
  choices: Adaptation[] = [];
  fruitingT = 0;
  /** Energy coming in per second from feeding, smoothed, for the HUD. */
  intake = 0;
  /** Where the last spore was eaten or the colony starved, for feedback. */
  lastLoss: 'eaten' | 'starved' | null = null;
  private wander: Vec3 = [1, 0, 0];

  constructor(private rand: () => number = Math.random) {}

  has(key: string) { return this.adaptations.filter((a) => a.key === key).length; }
  get maxEnergy() { return LIFE.energy * (1 + 0.3 * this.has('reserves')); }
  get drainRate() { return (LIFE.drain + LIFE.drainPerSec * this.age) * Math.pow(0.8, this.has('thrift')); }
  get biteGain() { return LIFE.bite * (1 + 0.3 * this.has('appetite')); }
  get instinct() { return Math.min(0.85, LIFE.instinct + 0.15 * this.has('senses')); }
  /** Biomass multiplier a spore that survives now would bank with (it becomes generation + 1). */
  get bankMul() { return 1 + LIFE.lineageBonus * (this.generation + 1); }
  get speedMul() { return 1 + 0.25 * this.has('cilia'); }
  get energyFrac() { return this.maxEnergy ? this.energy / this.maxEnergy : 0; }

  /** Drop a fresh spore from above (voxel coords x, z; released at height y). */
  drop(x: number, y: number, z: number) {
    if (this.mode !== 'aim') return;
    this.spore = { p: [x, y, z], v: [0, -LIFE.sink, 0], coat: 1, fresh: true, age: 0, doomAt: Infinity };
    this.mode = 'drift';
  }

  /** Chance a spore released now survives the drift: more energy and Tough coat make a safer spore. */
  get sporeSurvival() {
    return Math.min(0.95, LIFE.survivalBase + LIFE.survivalEnergy * this.energyFrac + 0.25 * this.has('coat'));
  }

  /** Start fruiting. The spore's coat is the energy left: sporulating well fed makes a safer spore. */
  sporulate() {
    if (this.mode !== 'grow') return;
    this.mode = 'fruiting';
    this.fruitingT = 0;
  }

  /** Advance the fruiting body; returns true when the spore is released from `top`. */
  stepFruiting(dt: number, top: Vec3) {
    this.fruitingT += dt;
    if (this.fruitingT < LIFE.fruiting) return false;
    const a = this.rand() * Math.PI * 2;
    const survives = this.rand() < this.sporeSurvival;
    this.spore = { p: [...top], v: [Math.cos(a) * 2, LIFE.launch, Math.sin(a) * 2], coat: this.energyFrac, fresh: false, age: 0,
      doomAt: survives ? Infinity : 1 + this.rand() * 3 };
    this.mode = 'drift';
    return true;
  }

  /** Move a drifting spore. Returns what happened this step. */
  stepSpore(dt: number, t: number, vol: Volume): 'landed' | 'eaten' | null {
    const s = this.spore;
    if (!s || this.mode !== 'drift') return null;
    s.age += dt;
    advance(s, dt, t, vol.N, LIFE.gust, this.rand);
    // Predators only take sporulated spores; a coat (energy at sporulation, plus Tough coat) protects it.
    if (!s.fresh && s.age >= s.doomAt) { this.lose('eaten'); return 'eaten'; }
    if (landed(s, vol)) {
      this.energy = this.maxEnergy;
      this.age = 0;
      this.intake = 0;
      if (s.fresh) this.mode = 'grow';
      else { this.generation++; this.choices = this.draw(3); this.mode = 'draft'; }
      return 'landed';
    }
    return null;
  }

  /** The path a fresh spore dropped at p right now would take, without gusts (voxel coords). */
  predict(p: Vec3, t: number, vol: Volume, maxSteps = 400): Vec3[] {
    const s: Spore = { p: [...p], v: [0, -LIFE.sink, 0], coat: 1, fresh: true, age: 0, doomAt: Infinity };
    const out: Vec3[] = [[...s.p]];
    const dt = 1 / 15;
    for (let i = 0; i < maxSteps; i++) {
      advance(s, dt, t + i * dt, vol.N, 0, Math.random);
      out.push([...s.p]);
      if (landed(s, vol)) break;
    }
    return out;
  }

  /** Pick an adaptation after a surviving spore lands. */
  pick(i: number) {
    if (this.mode !== 'draft') return;
    const a = this.choices[i];
    if (a) this.adaptations.push(a);
    this.choices = [];
    this.mode = 'grow';
  }

  /** Burn energy and feed. Returns true if the colony starved. */
  stepGrow(dt: number, eatenValue: number) {
    if (this.mode !== 'grow') return false;
    this.age += dt;
    const gain = Math.min(eatenValue * this.biteGain, LIFE.maxIntake * (1 + 0.3 * this.has('appetite')) * dt);
    this.intake += (gain / Math.max(dt, 1e-6) - this.intake) * Math.min(1, dt * 2);
    this.energy = Math.min(this.maxEnergy, this.energy + gain - this.drainRate * dt);
    if (this.energy > 0) return false;
    this.energy = 0;
    this.lose('starved');
    return true;
  }

  /**
   * Where the colony wants to go: a wandering heading that turns slowly at random, bent toward food by
   * instinct. `food` is the direction to nearby edible matter, or null.
   */
  heading(dt: number, food: Vec3 | null, scent = false): Vec3 {
    const w = this.wander;
    const turn = 1.6 * Math.sqrt(dt);
    for (let a = 0; a < 3; a++) w[a] += (this.rand() * 2 - 1) * turn;
    w[1] *= 0.85; // wander mostly sideways, a colony doesn't climb much
    norm(w);
    // A hungry colony out of reach of food follows the faint scent harder than it would a meal at hand.
    const k = !food ? 0 : scent ? Math.min(0.85, this.instinct + 0.25) : this.instinct;
    const h: Vec3 = [w[0] * (1 - k), w[1] * (1 - k), w[2] * (1 - k)];
    if (food) for (let a = 0; a < 3; a++) h[a] += food[a] * k;
    return norm(h);
  }

  private lose(why: 'eaten' | 'starved') {
    this.lastLoss = why;
    this.adaptations = [];
    this.generation = 0;
    this.spore = null;
    this.mode = 'aim';
  }

  private draw(n: number) {
    const pool = [...ADAPTATIONS];
    const out: Adaptation[] = [];
    while (out.length < n && pool.length) out.push(pool.splice(Math.floor(this.rand() * pool.length), 1)[0]);
    return out;
  }
}

/** The current at a point (voxel coords): a slow, swirling sideways flow that varies with place and time. */
export function currentAt(p: Vec3, t: number): [number, number] {
  return [
    Math.sin(t * 0.31 + p[1] * 0.05 + p[2] * 0.02) * LIFE.current,
    Math.cos(t * 0.23 + p[0] * 0.04) * LIFE.current,
  ];
}

/** Spore physics: sink, follow the current, plus random gusts. */
function advance(s: Spore, dt: number, t: number, N: number, gust: number, rand: () => number) {
  const [cx, cz] = currentAt(s.p, t);
  const k = Math.min(1, dt * 1.5);
  s.v[0] += (cx + (rand() * 2 - 1) * gust - s.v[0]) * k;
  s.v[2] += (cz + (rand() * 2 - 1) * gust - s.v[2]) * k;
  s.v[1] += (-LIFE.sink - s.v[1]) * Math.min(1, dt * 1.2);
  for (let a = 0; a < 3; a++) s.p[a] = Math.min(N - 2, Math.max(1, s.p[a] + s.v[a] * dt));
}

function landed(s: Spore, vol: Volume) {
  return s.v[1] < 0 && (vol.solidAt(s.p[0], s.p[1], s.p[2]) || s.p[1] <= 1.5);
}

function norm(v: Vec3): Vec3 {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  v[0] /= l; v[1] /= l; v[2] /= l;
  return v;
}
