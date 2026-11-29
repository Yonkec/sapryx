import * as THREE from 'three/webgpu';
import type { ChunkMesh } from './meshPool';

/**
 * One persistent Mesh per chunk with grow-only GPU buffers. A re-mesh copies into the existing arrays
 * and uploads only the used range, so digging creates no new GPU buffers or render objects.
 *
 * Do not set DynamicDrawUsage on these attributes: in three r187's WebGPU backend that re-uploads the
 * whole attribute every frame. A version bump (needsUpdate) plus an update range uploads only on change.
 */
export class ChunkMeshes {
  readonly group = new THREE.Group();
  triangles = 0;
  grows = 0;
  private meshes: (THREE.Mesh | null)[];
  /** Extra meshes sharing each chunk's geometry, one per overlay material (e.g. the slice ghost). */
  private overlays: (THREE.Mesh[] | null)[];
  private verts: Int32Array;
  private readonly cpa: number;

  constructor(N: number, private CS: number, private material: THREE.Material, private overlayMaterials: THREE.Material[] = []) {
    this.cpa = N / CS;
    const count = this.cpa ** 3;
    this.meshes = new Array(count).fill(null);
    this.overlays = new Array(count).fill(null);
    this.verts = new Int32Array(count);
    // Voxel space is [0, N)^3; centre it on the origin.
    this.group.position.set(-N / 2, -N / 2, -N / 2);
  }

  get chunkCount() { return this.meshes.length; }

  apply(r: ChunkMesh) {
    const n = r.vertexCount;
    this.triangles += (n - this.verts[r.id]) / 3;
    this.verts[r.id] = n;
    let mesh = this.meshes[r.id];
    if (n === 0) {
      if (mesh) this.setVisible(r.id, false);
      return;
    }
    const cap = mesh ? (mesh.geometry.getAttribute('position') as THREE.BufferAttribute).count : 0;
    if (!mesh || n > cap) {
      // Rare: grow with headroom so later digs in this chunk fit.
      if (mesh) { mesh.geometry.dispose(); this.group.remove(mesh, ...(this.overlays[r.id] ?? [])); }
      mesh = this.create(r.id, Math.ceil((n * 1.5) / 1024) * 1024);
      this.meshes[r.id] = mesh;
      this.grows++;
    }
    const g = mesh.geometry;
    const put = (name: string, src: Float32Array, size: number) => {
      const a = g.getAttribute(name) as THREE.BufferAttribute;
      (a.array as Float32Array).set(src.subarray(0, n * size));
      a.clearUpdateRanges();
      a.addUpdateRange(0, n * size);
      a.needsUpdate = true;
    };
    put('position', r.positions, 3);
    put('normal', r.normals, 3);
    put('col', r.colors, 4);
    g.setDrawRange(0, n);
    this.setVisible(r.id, true);
  }

  private setVisible(id: number, v: boolean) {
    this.meshes[id]!.visible = v;
    for (const o of this.overlays[id] ?? []) o.visible = v;
  }

  dispose() {
    for (const m of this.meshes) m?.geometry.dispose();
    this.group.clear();
  }

  private create(id: number, capacity: number) {
    const { cpa, CS } = this;
    const g = new THREE.BufferGeometry();
    const attr = (size: number) => new THREE.BufferAttribute(new Float32Array(capacity * size), size);
    g.setAttribute('position', attr(3));
    g.setAttribute('normal', attr(3));
    g.setAttribute('col', attr(4));
    const ox = (id % cpa) * CS, oy = (Math.floor(id / cpa) % cpa) * CS, oz = Math.floor(id / (cpa * cpa)) * CS;
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(ox + CS / 2, oy + CS / 2, oz + CS / 2), CS * 0.9 + 1);
    g.boundingBox = new THREE.Box3(new THREE.Vector3(ox - 1, oy - 1, oz - 1), new THREE.Vector3(ox + CS + 1, oy + CS + 1, oz + CS + 1));
    const mesh = new THREE.Mesh(g, this.material);
    this.group.add(mesh);
    this.overlays[id] = this.overlayMaterials.map((m) => {
      const o = new THREE.Mesh(g, m);
      o.renderOrder = 1;
      this.group.add(o);
      return o;
    });
    return mesh;
  }
}
