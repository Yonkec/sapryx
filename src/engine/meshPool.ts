import type { Volume } from './volume';
import { meshChunk } from './mesher';

export interface ChunkMesh {
  id: number;
  vertexCount: number;
  positions: Float32Array; // may be longer than vertexCount * 3; read only the prefix
  normals: Float32Array;
  colors: Float32Array;
  workerMs: number;   // time spent meshing
  latencyMs: number;  // dirty -> result available
}

/**
 * Re-meshes dirty chunks on a pool of Web Workers. Falls back to time-sliced main-thread meshing
 * if workers can't be created (e.g. a sandbox that blocks them).
 */
export class MeshPool {
  mode: 'workers' | 'main-thread';
  workerCount: number;
  private workers: Worker[] = [];
  private free: Worker[] = [];
  private dirty = new Set<number>();
  private dirtySince = new Map<number, number>();
  private inflight = new Map<number, boolean>(); // id -> re-dirtied while in flight
  private job = 0;
  private outFree: { p: ArrayBuffer; n: ArrayBuffer; c: ArrayBuffer }[] = [];
  private inFree: { d: Uint8Array; m: Uint8Array }[] = [];

  private chunksPerAxis: number;

  constructor(
    private vol: Volume,
    private CS: number,
    private palette: Float32Array,
    private onResult: (r: ChunkMesh) => void,
  ) {
    this.chunksPerAxis = vol.N / CS;
    const want = Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 4) - 1));
    try {
      for (let i = 0; i < want; i++) {
        const w = new Worker(new URL('./mesher.worker.ts', import.meta.url), { type: 'module' });
        w.onmessage = (ev) => this.handle(w, ev.data);
        w.onmessageerror = () => this.fallback();
        w.onerror = (e) => { console.error('mesher worker error, falling back to main thread', e); this.fallback(); };
        w.postMessage({ type: 'palette', palette });
        this.workers.push(w);
        this.free.push(w);
      }
    } catch (e) {
      console.warn('Workers unavailable, meshing on main thread', e);
      this.workers = [];
      this.free = [];
    }
    this.mode = this.workers.length ? 'workers' : 'main-thread';
    this.workerCount = this.workers.length;
  }

  /** A worker failed to load or crashed (e.g. blocked by a sandbox): mesh on the main thread from now on. */
  private fallback() {
    if (this.mode === 'main-thread') return;
    for (const w of this.workers) w.terminate();
    this.workers = []; this.free = [];
    for (const id of this.inflight.keys()) { this.dirty.add(id); if (!this.dirtySince.has(id)) this.dirtySince.set(id, performance.now()); }
    this.inflight.clear();
    this.mode = 'main-thread';
    this.workerCount = 0;
  }

  /** Swap the material palette (e.g. on a tier change) and re-mesh everything. */
  setPalette(palette: Float32Array) {
    this.palette = palette;
    for (const w of this.workers) w.postMessage({ type: 'palette', palette });
    this.markAll();
  }

  markAll() {
    const n = this.chunksPerAxis;
    for (let i = 0; i < n * n * n; i++) this.markDirty(i);
  }

  dispose() {
    for (const w of this.workers) w.terminate();
    this.workers = []; this.free = [];
  }

  get pending() { return this.dirty.size + this.inflight.size; }

  markDirty(id: number) {
    if (this.inflight.has(id)) { this.inflight.set(id, true); return; }
    if (!this.dirty.has(id)) { this.dirty.add(id); this.dirtySince.set(id, performance.now()); }
  }

  /** Mark every chunk overlapping a voxel box (with 1-voxel gradient padding). */
  markBox(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number) {
    const CS = this.CS, n = this.chunksPerAxis;
    const c = (v: number) => Math.min(n - 1, Math.max(0, Math.floor(v / CS)));
    for (let cz = c(z0 - 2); cz <= c(z1 + 2); cz++)
      for (let cy = c(y0 - 2); cy <= c(y1 + 2); cy++)
        for (let cx = c(x0 - 2); cx <= c(x1 + 2); cx++)
          this.markDirty(cx + n * (cy + n * cz));
  }

  private origin(id: number): [number, number, number] {
    const n = this.chunksPerAxis, CS = this.CS;
    return [(id % n) * CS, (Math.floor(id / n) % n) * CS, Math.floor(id / (n * n)) * CS];
  }

  private take(): number | undefined {
    const it = this.dirty.values().next();
    if (it.done) return undefined;
    this.dirty.delete(it.value);
    return it.value;
  }

  /** Call once per frame. In fallback mode, meshes on the main thread for up to budgetMs. */
  pump(budgetMs = 6) {
    const CS = this.CS, D = CS + 3, size = D * D * D;
    if (this.mode === 'workers') {
      while (this.free.length && this.dirty.size) {
        const id = this.take()!;
        const w = this.free.pop()!;
        const inb = this.inFree.pop() ?? { d: new Uint8Array(size), m: new Uint8Array(size) };
        const o = this.origin(id);
        this.vol.extract(o[0] / CS, o[1] / CS, o[2] / CS, CS, inb.d, inb.m);
        this.inflight.set(id, false);
        const recycle = this.outFree.pop();
        const transfer: ArrayBuffer[] = [inb.d.buffer as ArrayBuffer, inb.m.buffer as ArrayBuffer];
        if (recycle) transfer.push(recycle.p, recycle.n, recycle.c);
        w.postMessage({ id, job: ++this.job, d: inb.d, m: inb.m, CS, origin: o, recycle }, transfer);
      }
      return;
    }
    const start = performance.now();
    const d = new Uint8Array(size), m = new Uint8Array(size);
    while (this.dirty.size && performance.now() - start < budgetMs) {
      const id = this.take()!;
      const o = this.origin(id);
      this.vol.extract(o[0] / CS, o[1] / CS, o[2] / CS, CS, d, m);
      const r = meshChunk(d, m, CS, o, this.palette);
      const since = this.dirtySince.get(id) ?? performance.now();
      this.dirtySince.delete(id);
      this.onResult({ id, vertexCount: r.vertexCount, positions: r.positions, normals: r.normals, colors: r.colors, workerMs: r.ms, latencyMs: performance.now() - since });
    }
  }

  private handle(w: Worker, data: any) {
    this.free.push(w);
    const id = data.id as number;
    const redirty = this.inflight.get(id);
    this.inflight.delete(id);
    const since = this.dirtySince.get(id) ?? performance.now();
    this.dirtySince.delete(id);
    this.onResult({ id, vertexCount: data.vertexCount, positions: data.positions, normals: data.normals, colors: data.colors, workerMs: data.ms, latencyMs: performance.now() - since });
    // The result has been copied into GPU-bound arrays by now: recycle the buffers.
    if (this.outFree.length < 16) this.outFree.push({ p: data.positions.buffer, n: data.normals.buffer, c: data.colors.buffer });
    if (this.inFree.length < 16) this.inFree.push({ d: data.d, m: data.m });
    if (redirty) this.markDirty(id);
    this.pump();
  }
}
