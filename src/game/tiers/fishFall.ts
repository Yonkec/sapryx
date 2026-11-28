import { fbm2, noise3 } from '../../engine/noise';
import type { Volume } from '../../engine/volume';
import type { MaterialDef, TierDef } from './types';

/** Material ids for this tier (index into `materials`). */
export const FISH = { EMPTY: 0, SEDIMENT: 1, SKIN: 2, FLESH: 3, VISCERA: 4, CARTILAGE: 5, BONE: 6 } as const;

const materials: MaterialDef[] = [
  { key: 'empty', name: 'Empty', color: [0, 0, 0], glow: 0, particle: [0, 0, 0], hardness: 1, value: 0, digestTier: Infinity },
  { key: 'sediment', name: 'Sediment', color: [0.07, 0.11, 0.13], glow: 0.2, particle: [0.2, 0.8, 0.9], hardness: 1, value: 0, digestTier: Infinity },
  { key: 'skin', name: 'Skin', color: [0.34, 0.39, 0.45], glow: 0.07, particle: [0.7, 0.85, 1.0], hardness: 1.6, value: 1, digestTier: 0 },
  { key: 'flesh', name: 'Flesh', color: [0.62, 0.36, 0.38], glow: 0.08, particle: [1.0, 0.5, 0.6], hardness: 1, value: 1, digestTier: 0 },
  { key: 'viscera', name: 'Viscera', color: [0.55, 0.2, 0.19], glow: 0.3, particle: [1.0, 0.35, 0.3], hardness: 0.6, value: 3, digestTier: 0 },
  { key: 'cartilage', name: 'Cartilage', color: [0.5, 0.6, 0.66], glow: 0.18, particle: [0.6, 0.9, 1.0], hardness: 2, value: 4, digestTier: 1 },
  { key: 'bone', name: 'Bone', color: [0.86, 0.82, 0.7], glow: 0.05, particle: [1.0, 0.95, 0.8], hardness: 3, value: 8, digestTier: 2 },
];

const clamp01 = (t: number) => Math.min(1, Math.max(0, t));
const smooth = (a: number, b: number, t: number) => { const x = clamp01((t - a) / (b - a)); return x * x * (3 - 2 * x); };

/**
 * A dead fish lying on its side on the seabed. Length runs along x (head at +x), the dorsal edge faces +z,
 * and the flat side faces up (+y), so the camera sees its silhouette.
 */
function generate(vol: Volume, seed: number) {
  const N = vol.N, d = vol.density, m = vol.material;
  const S = 24; // density units per voxel of signed distance (keeps a smooth gradient for marching cubes)
  const cx = N * 0.5, cz = N * 0.5;
  const L = N * 0.36;   // half length of the body
  const D = N * 0.13;   // max half depth (dorsal to ventral, along z)
  // Seabed mound that falls away toward the volume's edges, so the level reads as a patch of floor, not a slab.
  const seabed = (x: number, z: number) => {
    const r = Math.hypot(x - N * 0.5, z - N * 0.5) / (N * 0.5);
    return N * 0.27 + fbm2(x * 0.02, z * 0.02, 4, seed + 1) * N * 0.035 - smooth(0.6, 1.05, r) * N * 0.22;
  };
  const cy = seabed(cx, cz) + D * 0.3;

  // Body half-depth along the length: deepest a little forward of centre, narrow at the tail stalk.
  const depthAt = (u: number) => {
    if (u <= -0.92 || u >= 1) return 0;
    const t = (u + 0.92) / 1.92;
    return Math.max(D * Math.pow(Math.sin(Math.PI * Math.pow(t, 1.25)), 0.7), u > -0.92 ? D * 0.12 : 0);
  };
  const thickAt = (depth: number) => Math.max(1.6, depth * 0.5);
  // Slight post-mortem curl.
  const bendAt = (u: number) => Math.sin(u * 1.6) * N * 0.018;

  for (let z = 0; z < N; z++) {
    for (let x = 0; x < N; x++) {
      const h = seabed(x, z);
      const u = (x - cx) / L;
      const depth = depthAt(u);
      const thick = thickAt(depth);
      const bend = bendAt(u);
      const dz = z - cz - bend;
      const spineZ = depth * 0.12;
      const ribPhase = Math.abs(((x / 3.4) % 1) - 0.5);

      for (let y = 0; y < N; y++) {
        let v = (h - y) * 1.0;
        let mat: number = FISH.SEDIMENT;
        const dy = y - cy;
        const lump = noise3(x * 0.18, y * 0.18, z * 0.18, seed + 7) * 0.7;

        // ---- Body ----
        let body = -1e9;
        let e = 9;
        if (depth > 0) {
          e = Math.sqrt((dz / depth) ** 2 + (dy / thick) ** 2);
          body = (1 - e) * Math.min(depth, thick) + lump;
        }

        // ---- Fins (cartilage) ----
        let fin = -1e9;
        const finThick = 1.4 - Math.abs(dy);
        // Tail: a forked fan behind the stalk.
        if (u < -0.86 && u > -1.32) {
          const s = (-0.86 - u) / 0.46;
          const span = D * (0.16 + 0.95 * s);
          const notch = s > 0.45 ? Math.abs(dz) - (s - 0.45) * D * 1.1 : 1e9;
          fin = Math.max(fin, Math.min(span - Math.abs(dz), finThick, (1 - s) * 0.46 * L, notch));
        }
        // Dorsal fin on the +z edge, anal fin on the -z edge.
        const finAt = (u0: number, u1: number, height: number, sign: number) => {
          if (u <= u0 || u >= u1) return -1e9;
          const t = (u - u0) / (u1 - u0);
          const hf = height * Math.pow(Math.sin(Math.PI * Math.pow(t, 0.7)), 0.8);
          const out = sign * dz - depth * 0.85;
          return Math.min(hf - out, out + 3, finThick, Math.min(t, 1 - t) * (u1 - u0) * L);
        };
        fin = Math.max(fin, finAt(-0.5, 0.32, D * 0.6, 1), finAt(-0.7, -0.32, D * 0.4, -1));
        // Pectoral fin, lying flat on the upturned side behind the head.
        if (u > 0.3 && u < 0.62) {
          const t = (u - 0.3) / 0.32;
          const top = dy - thickAt(depth) * 0.75;
          const w = D * 0.28 * Math.sin(Math.PI * t);
          fin = Math.max(fin, Math.min(1.2 - Math.abs(top - 0.6), w - Math.abs(dz + D * 0.15), Math.min(t, 1 - t) * 0.32 * L));
        }

        const fish = Math.max(body, fin);
        if (fish > v) {
          v = fish;
          if (fin > body) mat = FISH.CARTILAGE;
          else {
            const inside = body;
            const sz = dz - spineZ;
            const spineR = 1.3 + 0.7 * (0.5 + 0.5 * Math.cos((x / 3.4) * Math.PI * 2));
            const eyeU = 0.86, eyeX = cx + eyeU * L;
            const eyeD = Math.hypot(x - eyeX, dz - depthAt(eyeU) * 0.25, dy - thickAt(depthAt(eyeU)) * 0.55);
            if (eyeD < 2.6) mat = FISH.VISCERA;
            else if (inside < 1.6) mat = FISH.SKIN;
            else if (u > 0.72 && e > 0.42 && e < 0.88) mat = FISH.BONE; // skull
            else if (u > 0.55 && u <= 0.72 && e > 0.4 && e < 0.86 && ((u - 0.55) / 0.04) % 1 < 0.45) mat = FISH.CARTILAGE; // gill arches
            else if (u > -0.9 && u < 0.74 && Math.hypot(sz, dy) < spineR) mat = FISH.BONE; // spine
            else if (u > -0.2 && u < 0.56 && sz < -1 && e > 0.6 && e < 0.8 && ribPhase < 0.13) mat = FISH.BONE; // ribs
            else if (u > -0.15 && u < 0.56 && sz < -1.5 && e < 0.56) mat = FISH.VISCERA;
            else mat = FISH.FLESH;
          }
        }

        const sd = v * S;
        const i = x + N * (y + N * z);
        d[i] = sd <= -128 ? 0 : sd >= 127 ? 255 : (128 + sd) | 0;
        m[i] = mat;
      }
    }
  }

  // Start on the upturned flank behind the rib cage, where there's soft flesh under the skin.
  const su = -0.4;
  const sx = cx + su * L, sz = cz + bendAt(su) - depthAt(su) * 0.35;
  let sy = N - 1;
  while (sy > 0 && !vol.solidAt(sx, sy, sz)) sy--;
  return { spawn: [sx, sy + 0.5, sz] as [number, number, number] };
}

export const fishFall: TierDef = {
  id: 'fish-fall',
  act: 1,
  name: 'Fish fall',
  blurb: 'A dead fish has settled on the abyssal floor. One cell lands on it.',
  size: 128,
  materials,
  palette: {
    background: 0x01070d,
    fog: 1 / 300,
    hemiSky: 0x4f93a8,
    hemiGround: 0x0a0f14,
    key: 0x9fc4dc,
    vein: [0.08, 0.85, 1.0],
    colony: [0.25, 1.0, 0.8],
  },
  clearAt: 0.95,
  generate,
};
