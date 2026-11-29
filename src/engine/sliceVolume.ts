import * as THREE from 'three/webgpu';
import { ISO, type Box, type Volume } from './volume';

/** Seconds between GPU uploads of the colour volume while digging. */
const UPLOAD_INTERVAL = 0.12;

/**
 * The volume's material colours as a 3D texture (rgb + glow per voxel, black where empty), so the terrain
 * shader can paint a true cross-section wherever the slice plane cuts through solid matter.
 *
 * Digging marks a dirty box; the CPU copy is patched for that box and the texture is re-uploaded at most
 * every UPLOAD_INTERVAL seconds.
 */
export class SliceVolume {
  readonly texture: THREE.Data3DTexture;
  private data: Uint8Array;
  private dirty: Box | null = null;
  private sinceUpload = 0;

  constructor(private vol: Volume, private palette: Float32Array) {
    const N = vol.N;
    this.data = new Uint8Array(N * N * N * 4);
    const t = new THREE.Data3DTexture(this.data, N, N, N);
    t.format = THREE.RGBAFormat;
    t.type = THREE.UnsignedByteType;
    t.minFilter = THREE.LinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.wrapS = t.wrapT = t.wrapR = THREE.ClampToEdgeWrapping;
    t.unpackAlignment = 1;
    t.colorSpace = THREE.NoColorSpace;
    this.texture = t;
    this.rebuild();
  }

  /** Recompute every voxel (after a reset or palette change). */
  rebuild() {
    const N = this.vol.N;
    this.patch({ x0: 0, y0: 0, z0: 0, x1: N - 1, y1: N - 1, z1: N - 1 });
    this.texture.needsUpdate = true;
    this.dirty = null;
  }

  markBox(b: Box) {
    const d = this.dirty;
    this.dirty = d
      ? { x0: Math.min(d.x0, b.x0), y0: Math.min(d.y0, b.y0), z0: Math.min(d.z0, b.z0), x1: Math.max(d.x1, b.x1), y1: Math.max(d.y1, b.y1), z1: Math.max(d.z1, b.z1) }
      : { ...b };
  }

  /** Call once per frame; uploads pending changes on the interval. */
  pump(dt: number) {
    this.sinceUpload += dt;
    if (!this.dirty || this.sinceUpload < UPLOAD_INTERVAL) return;
    this.patch(this.dirty);
    this.dirty = null;
    this.sinceUpload = 0;
    this.texture.needsUpdate = true;
  }

  private patch(b: Box) {
    const { N, density, material } = this.vol;
    const out = this.data, pal = this.palette;
    for (let z = b.z0; z <= b.z1; z++) {
      for (let y = b.y0; y <= b.y1; y++) {
        let i = b.x0 + N * (y + N * z);
        for (let x = b.x0; x <= b.x1; x++, i++) {
          const o = i * 4;
          if (density[i] < ISO) { out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 0; continue; }
          const p = material[i] * 4;
          out[o] = Math.min(255, pal[p] * 255);
          out[o + 1] = Math.min(255, pal[p + 1] * 255);
          out[o + 2] = Math.min(255, pal[p + 2] * 255);
          out[o + 3] = Math.min(255, pal[p + 3] * 255);
        }
      }
    }
  }
}
