/** Density at or above this is solid. Density is 0..255; the surface is the 128 isosurface. */
export const ISO = 128;

/** Max material ids a volume can hold (material ids are bytes). */
export const MAX_MATERIALS = 256;

export interface Box { x0: number; y0: number; z0: number; x1: number; y1: number; z1: number }

/**
 * Per-material rules for digging. Kept as typed arrays indexed by material id so the dig loop
 * stays branch-light, and so the engine knows nothing about what a material "is".
 */
export interface DigRules {
  /** Dig-rate divisor per material. */
  hardness: Float32Array;
  /** 1 if the digger can eat this material right now, 0 if it is too hard or inedible. */
  allowed: Uint8Array;
}

/** Bounded N^3 voxel volume: density + material id per voxel. Pure data, no rendering. */
export class Volume {
  readonly N: number;
  readonly density: Uint8Array;
  readonly material: Uint8Array;
  /** Solid (density >= ISO) voxel count per material, kept current by dig(). */
  readonly solid = new Int32Array(MAX_MATERIALS);

  constructor(N: number) {
    this.N = N;
    this.density = new Uint8Array(N * N * N);
    this.material = new Uint8Array(N * N * N);
  }

  idx(x: number, y: number, z: number) { return x + this.N * (y + this.N * z); }

  /**
   * Empty the outermost layer of voxels, so every solid region has a closed surface. The slice view
   * relies on this: the cut is drawn on the back faces of the mesh, and an open bottom would show as a hole.
   */
  clearBorder() {
    const N = this.N, d = this.density, m = this.material;
    for (let z = 0; z < N; z++) for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      if (x === 0 || y === 0 || z === 0 || x === N - 1 || y === N - 1 || z === N - 1) { const i = this.idx(x, y, z); d[i] = 0; m[i] = 0; }
    }
  }

  /** Recompute per-material solid counts. Call once after a generator writes the arrays. */
  recount() {
    this.solid.fill(0);
    const d = this.density, m = this.material;
    for (let i = 0; i < d.length; i++) if (d[i] >= ISO) this.solid[m[i]]++;
  }

  /**
   * Carve a sphere. Density drops by at most `rate / hardness` per voxel per call, never below the
   * sphere's own SDF, so repeated calls round out a smooth hole. Voxels whose material is not allowed
   * are left alone and counted in `blocked`. `eaten` counts voxels per material that went from solid to empty;
   * `removed`, if given, sums the density taken per material (a smooth measure of how much is being digested).
   * Returns the touched voxel bounds, or null if nothing changed.
   */
  dig(px: number, py: number, pz: number, R: number, rate: number, rules: DigRules, eaten: Float64Array, blocked: Float64Array, removed?: Float64Array): Box | null {
    const N = this.N, d = this.density, m = this.material, solid = this.solid;
    const { hardness, allowed } = rules;
    const pad = 2;
    const x0 = Math.max(0, Math.floor(px - R - pad)), x1 = Math.min(N - 1, Math.ceil(px + R + pad));
    const y0 = Math.max(0, Math.floor(py - R - pad)), y1 = Math.min(N - 1, Math.ceil(py + R + pad));
    const z0 = Math.max(0, Math.floor(pz - R - pad)), z1 = Math.min(N - 1, Math.ceil(pz + R + pad));
    if (x0 > x1 || y0 > y1 || z0 > z1) return null;
    let any = false;
    for (let z = z0; z <= z1; z++) {
      const dz = z - pz;
      for (let y = y0; y <= y1; y++) {
        const dy = y - py;
        let i = x0 + N * (y + N * z);
        for (let x = x0; x <= x1; x++, i++) {
          const old = d[i];
          if (old === 0) continue;
          const dx = x - px;
          const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
          const carve = 128 + (dist - R) * 32;
          if (carve >= old) continue;
          const mat = m[i];
          if (!allowed[mat]) { if (old >= ISO) blocked[mat]++; continue; }
          const nv = Math.max(carve, old - rate / hardness[mat], 0) | 0;
          if (nv < old) {
            if (old >= ISO && nv < ISO) { solid[mat]--; eaten[mat]++; }
            if (removed) removed[mat] += old - nv;
            d[i] = nv;
            any = true;
          }
        }
      }
    }
    return any ? { x0, y0, z0, x1, y1, z1 } : null;
  }

  /**
   * Centroid of edible solid voxels within `r` of a point, sampled every `step` voxels.
   * Used for the colony's innate drift toward food. Returns the count sampled (0 means nothing nearby).
   */
  edibleCentroid(px: number, py: number, pz: number, r: number, step: number, allowed: Uint8Array, out: Float64Array): number {
    const N = this.N, d = this.density, m = this.material;
    let sx = 0, sy = 0, sz = 0, n = 0;
    const r2 = r * r;
    for (let z = Math.max(0, Math.ceil(pz - r)); z <= Math.min(N - 1, pz + r); z += step) {
      for (let y = Math.max(0, Math.ceil(py - r)); y <= Math.min(N - 1, py + r); y += step) {
        for (let x = Math.max(0, Math.ceil(px - r)); x <= Math.min(N - 1, px + r); x += step) {
          const dx = x - px, dy = y - py, dz = z - pz;
          if (dx * dx + dy * dy + dz * dz > r2) continue;
          const i = x + N * (y + N * z);
          if (d[i] >= ISO && allowed[m[i]]) { sx += x; sy += y; sz += z; n++; }
        }
      }
    }
    if (n) { out[0] = sx / n; out[1] = sy / n; out[2] = sz / n; }
    return n;
  }

  /** Copy a chunk's padded region (CS+3)^3 for meshing. Outside the volume reads as empty. */
  extract(cx: number, cy: number, cz: number, CS: number, outD: Uint8Array, outM: Uint8Array) {
    const N = this.N, D = CS + 3;
    const ox = cx * CS - 1, oy = cy * CS - 1, oz = cz * CS - 1;
    let o = 0;
    for (let z = 0; z < D; z++) {
      const gz = oz + z;
      for (let y = 0; y < D; y++) {
        const gy = oy + y;
        const inside = gz >= 0 && gz < N && gy >= 0 && gy < N;
        for (let x = 0; x < D; x++, o++) {
          const gx = ox + x;
          if (inside && gx >= 0 && gx < N) {
            const i = gx + N * (gy + N * gz);
            outD[o] = this.density[i];
            outM[o] = this.material[i];
          } else {
            outD[o] = 0;
            outM[o] = 0;
          }
        }
      }
    }
  }

  solidAt(x: number, y: number, z: number) {
    const N = this.N;
    const xi = x | 0, yi = y | 0, zi = z | 0;
    if (xi < 0 || yi < 0 || zi < 0 || xi >= N || yi >= N || zi >= N) return false;
    return this.density[xi + N * (yi + N * zi)] >= ISO;
  }

  materialAt(x: number, y: number, z: number) {
    const N = this.N;
    const xi = x | 0, yi = y | 0, zi = z | 0;
    if (xi < 0 || yi < 0 || zi < 0 || xi >= N || yi >= N || zi >= N) return 0;
    return this.material[xi + N * (yi + N * zi)];
  }

  /** Ray-march in voxel space. Returns the first solid point or null. */
  raycast(o: [number, number, number], dir: [number, number, number], maxT = this.N * 3): [number, number, number] | null {
    const N = this.N;
    let t0 = 0, t1 = maxT;
    for (let a = 0; a < 3; a++) {
      if (Math.abs(dir[a]) < 1e-9) {
        if (o[a] < 0 || o[a] > N) return null;
        continue;
      }
      let ta = (0 - o[a]) / dir[a], tb = (N - o[a]) / dir[a];
      if (ta > tb) [ta, tb] = [tb, ta];
      t0 = Math.max(t0, ta);
      t1 = Math.min(t1, tb);
      if (t0 > t1) return null;
    }
    for (let t = t0; t <= t1; t += 0.5) {
      const x = o[0] + dir[0] * t, y = o[1] + dir[1] * t, z = o[2] + dir[2] * t;
      if (this.solidAt(x, y, z)) return [x, y, z];
    }
    return null;
  }
}
