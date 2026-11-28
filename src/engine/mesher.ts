// Marching cubes over a padded chunk region. Pure function: runs in a Web Worker or on the main thread.
// Material colour comes from a flat palette (rgb + glow per material id) so the mesher stays tier-agnostic.
import { edgeTable, triTable } from 'three/examples/jsm/objects/MarchingCubes.js';
import { ISO } from './volume';

export interface MeshResult {
  // Views into reusable scratch buffers: valid until the next meshChunk call. Copy out what you need.
  positions: Float32Array; // voxel-space positions, vertexCount * 3
  normals: Float32Array;   // vertexCount * 3
  colors: Float32Array;    // rgb + glow, vertexCount * 4
  vertexCount: number;
  ms: number;
}

// Corner offsets (Bourke ordering, matches three's tables).
const CO = [
  [0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0],
  [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1],
];
const EDGE = [
  [0, 1], [1, 2], [2, 3], [3, 0],
  [4, 5], [5, 6], [6, 7], [7, 4],
  [0, 4], [1, 5], [2, 6], [3, 7],
];

// Growable scratch buffers, reused across calls inside one worker.
let cap = 0;
let P = new Float32Array(0), Nn = new Float32Array(0), C = new Float32Array(0);
function ensure(vertCount: number) {
  if (vertCount <= cap) return;
  let n = Math.max(cap * 2, 65536);
  while (n < vertCount) n *= 2;
  const p = new Float32Array(n * 3), nn = new Float32Array(n * 3), c = new Float32Array(n * 4);
  p.set(P); nn.set(Nn); c.set(C);
  P = p; Nn = nn; C = c; cap = n;
}

/**
 * @param d density region, size D^3 where D = CS + 3, origin at chunk voxel (-1,-1,-1)
 * @param m material region, same layout
 * @param origin chunk origin in voxel space (cx*CS, cy*CS, cz*CS)
 * @param palette rgb + glow per material id (4 floats each)
 */
export function meshChunk(d: Uint8Array, m: Uint8Array, CS: number, origin: [number, number, number], palette: Float32Array): MeshResult {
  const t0 = performance.now();
  const D = CS + 3, D2 = D * D;
  const at = (x: number, y: number, z: number) => x + D * y + D2 * z;
  let vc = 0;
  const vx = new Float32Array(12 * 3), vn = new Float32Array(12 * 3), vcol = new Float32Array(12 * 4);
  const cd = new Float32Array(8);
  const ci = new Int32Array(8);

  for (let z = 1; z <= CS; z++) {
    for (let y = 1; y <= CS; y++) {
      for (let x = 1; x <= CS; x++) {
        let cube = 0;
        for (let k = 0; k < 8; k++) {
          const i = at(x + CO[k][0], y + CO[k][1], z + CO[k][2]);
          ci[k] = i;
          cd[k] = d[i];
          if (cd[k] < ISO) cube |= 1 << k;
        }
        const bits = edgeTable[cube];
        if (bits === 0) continue;

        for (let e = 0; e < 12; e++) {
          if (!(bits & (1 << e))) continue;
          const a = EDGE[e][0], b = EDGE[e][1];
          const da = cd[a], db = cd[b];
          const t = (ISO - da) / (db - da);
          const ax = x + CO[a][0], ay = y + CO[a][1], az = z + CO[a][2];
          const bx = x + CO[b][0], by = y + CO[b][1], bz = z + CO[b][2];
          vx[e * 3] = ax + (bx - ax) * t;
          vx[e * 3 + 1] = ay + (by - ay) * t;
          vx[e * 3 + 2] = az + (bz - az) * t;
          // Density gradient at both corners (central differences), interpolated. Normal points to empty space.
          const ia = ci[a], ib = ci[b];
          const gax = d[ia + 1] - d[ia - 1], gay = d[ia + D] - d[ia - D], gaz = d[ia + D2] - d[ia - D2];
          const gbx = d[ib + 1] - d[ib - 1], gby = d[ib + D] - d[ib - D], gbz = d[ib + D2] - d[ib - D2];
          let nx = -(gax + (gbx - gax) * t), ny = -(gay + (gby - gay) * t), nz = -(gaz + (gbz - gaz) * t);
          const len = Math.hypot(nx, ny, nz) || 1;
          vn[e * 3] = nx / len; vn[e * 3 + 1] = ny / len; vn[e * 3 + 2] = nz / len;
          // Material from the solid side of the edge.
          const pm = m[da >= db ? ia : ib] * 4;
          vcol[e * 4] = palette[pm]; vcol[e * 4 + 1] = palette[pm + 1]; vcol[e * 4 + 2] = palette[pm + 2]; vcol[e * 4 + 3] = palette[pm + 3];
        }

        const base = cube * 16;
        for (let k = 0; triTable[base + k] !== -1; k += 3) {
          ensure(vc + 3);
          for (let j = 0; j < 3; j++) {
            const e = triTable[base + k + j];
            const o3 = (vc + j) * 3, o4 = (vc + j) * 4;
            P[o3] = vx[e * 3] - 1 + origin[0];
            P[o3 + 1] = vx[e * 3 + 1] - 1 + origin[1];
            P[o3 + 2] = vx[e * 3 + 2] - 1 + origin[2];
            Nn[o3] = vn[e * 3]; Nn[o3 + 1] = vn[e * 3 + 1]; Nn[o3 + 2] = vn[e * 3 + 2];
            C[o4] = vcol[e * 4]; C[o4 + 1] = vcol[e * 4 + 1]; C[o4 + 2] = vcol[e * 4 + 2]; C[o4 + 3] = vcol[e * 4 + 3];
          }
          vc += 3;
        }
      }
    }
  }

  return {
    positions: P.subarray(0, vc * 3),
    normals: Nn.subarray(0, vc * 3),
    colors: C.subarray(0, vc * 4),
    vertexCount: vc,
    ms: performance.now() - t0,
  };
}
