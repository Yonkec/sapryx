// Headless pacing sim: plays a tier with a simple bot and prints when each upgrade lands and when the
// tier clears. Uses the same Session code as the game. Run with `npm run sim` (add `-- --idle` for a
// player who never steers, `-- --seed 3` for another seed).
import { BALANCE, Session, type Vec3 } from '../src/game/session';
import { TIERS } from '../src/game/tiers';
import { ISO } from '../src/engine/volume';

declare const process: { argv: string[] };
const args = process.argv.slice(2);
const idle = args.includes('--idle');
const seedArg = args.indexOf('--seed');
const seed = seedArg >= 0 ? +args[seedArg + 1] : 1;
const balArg = args.indexOf('--balance');
if (balArg >= 0) Object.assign(BALANCE, JSON.parse(args[balArg + 1]));
const limit = 30 * 60;
const dt = 1 / 30;

const tier = TIERS[0];
const s = new Session(tier, seed);
const { vol } = s;
const N = vol.N;

// Candidate food voxels: everything edible at the start.
let food: number[] = [];
for (let i = 0; i < vol.density.length; i++) {
  if (vol.density[i] >= ISO && Number.isFinite(tier.materials[vol.material[i]].digestTier)) food.push(i);
}
console.log(`${tier.name}: ${N}^3, ${food.length} edible voxels, seed ${seed}${idle ? ', idle player' : ''}`);
for (let i = 1; i < tier.materials.length; i++) {
  const m = tier.materials[i];
  if (Number.isFinite(m.digestTier)) console.log(`  ${m.name.padEnd(10)} ${String(s.initialSolid[i]).padStart(6)} voxels, tier ${m.digestTier}`);
}

const nearestFood = (): Vec3 | null => {
  const p = s.pos;
  let best = -1, bestD = Infinity;
  const next: number[] = [];
  for (const i of food) {
    if (vol.density[i] < ISO) continue;
    next.push(i);
    if (!s.canDigest(vol.material[i])) continue;
    const x = i % N, y = Math.floor(i / N) % N, z = Math.floor(i / (N * N));
    const d = (x - p[0]) ** 2 + (y - p[1]) ** 2 + (z - p[2]) ** 2;
    if (d < bestD) { bestD = d; best = i; }
  }
  food = next;
  if (best < 0) return null;
  return [best % N + 0.5, Math.floor(best / N) % N + 0.5, Math.floor(best / (N * N)) + 0.5];
};

const fmtN = (n: number) => (n < 1000 ? String(n) : n < 1e6 ? (n / 1e3).toFixed(1) + 'k' : n < 1e9 ? (n / 1e6).toFixed(1) + 'M' : n < 1e12 ? (n / 1e9).toFixed(1) + 'B' : (n / 1e12).toFixed(1) + 'T');
const fmt = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
let target: Vec3 | null = null;
let recent = 0, think = 0, report = 0;
const t0 = performance.now();

while (s.elapsed < limit && s.completedAt === null) {
  think -= dt;
  if (!idle && think <= 0) {
    think = 0.25;
    // Steer when the colony is starving (eating under ~one voxel per second).
    target = recent < 0.25 ? nearestFood() : null;
    recent = 0;
  }
  const ev = s.step(dt, { target, steering: target !== null });
  recent += ev.eaten;
  while (s.nextUpgrade && s.biomass >= s.nextUpgrade.cost) {
    const u = s.nextUpgrade;
    s.buy();
    console.log(`${fmt(s.elapsed).padStart(6)}  ${u.name.padEnd(16)} cost ${String(u.cost).padStart(5)}  cells ${fmtN(s.cells).padStart(6)}  R ${s.radius.toFixed(1).padStart(4)}  eaten ${(s.consumed * 100).toFixed(0).padStart(3)}%`);
  }
  if (s.elapsed >= report) {
    report += 60;
    console.log(`${fmt(s.elapsed).padStart(6)}  -- eaten ${(s.consumed * 100).toFixed(1)}%, biomass ${s.biomass.toFixed(0)}, earned ${s.earned.toFixed(0)}`);
  }
}

const left = tier.materials.map((m, i) => (Number.isFinite(m.digestTier) ? `${m.name} ${(s.remaining(i) * 100).toFixed(0)}%` : '')).filter(Boolean).join(', ');
console.log(s.completedAt !== null
  ? `Cleared ${(tier.clearAt * 100).toFixed(0)}% in ${fmt(s.completedAt)}. Left: ${left}`
  : `Not cleared after ${fmt(limit)}: ${(s.consumed * 100).toFixed(1)}% eaten. Left: ${left}`);
console.log(`(sim took ${((performance.now() - t0) / 1000).toFixed(1)} s)`);
