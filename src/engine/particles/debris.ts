// Digested matter as GPU particles: flecks burst out of the feeding front, then stream back into the colony
// and vanish when absorbed. One compute pass per frame spawns (ring buffer) and integrates every fleck.
import * as THREE from 'three/webgpu';
import { Fn, If, instancedArray, instanceIndex, uniform, hash, vec3, vec4, float, uint, uv, sin, cos, smoothstep, max } from 'three/tsl';

export class Debris {
  readonly capacity: number;
  readonly mesh: THREE.Sprite;
  private update: any;
  private spawnStart = 0;
  private pending = 0;
  private recent: { t: number; n: number }[] = [];

  readonly uSpawnStart = uniform(0, 'uint');
  readonly uSpawnCount = uniform(0, 'uint');
  readonly uSeed = uniform(0, 'uint');
  readonly uSpawnAt = uniform(new THREE.Vector3());
  readonly uSpawnR = uniform(2);
  readonly uColor = uniform(new THREE.Color(1, 1, 1));
  /** Where flecks are absorbed: the colony centre. */
  readonly uTarget = uniform(new THREE.Vector3());
  readonly uAbsorbR = uniform(1.5);
  readonly uDt = uniform(1 / 60);
  readonly uTime = uniform(0);
  readonly uBrightness = uniform(0.35);
  readonly uSize = uniform(0.35);

  constructor(capacity: number) {
    this.capacity = capacity;
    const P = capacity;
    // Packed into three buffers (pos + life, vel + age, colour) so the WebGL 2 fallback's transform
    // feedback stays within its varying limit.
    const pos = instancedArray(P, 'vec4');
    const vel = instancedArray(P, 'vec4');
    const col = instancedArray(P, 'vec3');
    const { uSpawnStart, uSpawnCount, uSeed, uSpawnAt, uSpawnR, uColor, uTarget, uAbsorbR, uDt, uTime } = this;

    this.update = Fn(() => {
      const i = instanceIndex;
      const pe = pos.element(i), ve = vel.element(i);
      const p = pe.xyz, v = ve.xyz, l = pe.w, a = ve.w;
      const rel = i.add(uint(P)).sub(uSpawnStart).mod(uint(P));

      If(rel.lessThan(uSpawnCount), () => {
        const s = i.mul(4).add(uSeed);
        const r1 = hash(s), r2 = hash(s.add(1)), r3 = hash(s.add(2)), r4 = hash(s.add(3));
        const theta = r1.mul(6.2831853);
        const phi = r2.mul(2).sub(1).acos();
        const dir = vec3(phi.sin().mul(theta.cos()), phi.cos(), phi.sin().mul(theta.sin()));
        pe.assign(vec4(uSpawnAt.add(dir.mul(uSpawnR.mul(r3.pow(0.33)))), r4.mul(1.5).add(2.5)));
        ve.assign(vec4(dir.mul(r4.mul(6).add(2)).add(vec3(0, 2, 0)), 0));
        col.element(i).assign(uColor.mul(r3.mul(0.6).add(0.7)));
      });

      If(l.greaterThan(0), () => {
        // Burst outward, then the colony reels the fleck in harder the longer it lives.
        const toT = uTarget.sub(p);
        const d = toT.length();
        const pull = toT.div(max(d, 0.001)).mul(smoothstep(0.1, 1.2, a).mul(40).add(2));
        const swirl = vec3(sin(p.y.mul(0.4).add(uTime.mul(1.3))), 0, cos(p.x.mul(0.4).add(uTime.mul(1.1)))).mul(3);
        const nv = v.mul(float(1).sub(uDt.mul(3))).add(pull.add(swirl).mul(uDt));
        const na = a.add(uDt);
        // Absorbed once it reaches the colony (after a short burst), otherwise it ages out.
        const nl = d.lessThan(uAbsorbR).and(a.greaterThan(0.3)).select(float(0), l.sub(uDt));
        ve.assign(vec4(nv, na));
        pe.assign(vec4(p.add(nv.mul(uDt)), nl));
      });
    })().compute(P);

    const mat = new THREE.SpriteNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
    const posA = pos.toAttribute();
    const lifeA = posA.w;
    const fade = smoothstep(0, 0.4, lifeA);
    mat.positionNode = posA.xyz;
    mat.scaleNode = this.uSize.mul(fade).mul(lifeA.greaterThan(0).select(1, 0));
    const mask = float(1).sub(uv().sub(0.5).length().mul(2)).clamp(0, 1).pow(1.5);
    mat.colorNode = vec4(col.toAttribute().mul(fade).mul(this.uBrightness), mask);

    this.mesh = new THREE.Sprite(mat);
    (this.mesh as any).count = P;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 1;
  }

  /**
   * Queue n flecks at a point. One spawn batch per frame (the last call wins its position and colour),
   * which is plenty for a single feeding front.
   */
  spawn(n: number, at: THREE.Vector3, radius: number, color: [number, number, number]) {
    n = Math.min(n | 0, this.capacity);
    if (n <= 0) return;
    this.pending = n;
    this.uSpawnAt.value.copy(at);
    this.uSpawnR.value = radius;
    this.uColor.value.setRGB(color[0], color[1], color[2]);
  }

  /** Approximate live flecks, from recent spawn counts (no GPU readback). */
  get live() {
    let n = 0;
    for (const r of this.recent) n += r.n;
    return Math.min(n, this.capacity);
  }

  step(renderer: THREE.WebGPURenderer, dt: number, t: number) {
    this.uDt.value = Math.min(dt, 1 / 30);
    this.uTime.value = t;
    this.uSeed.value = (Math.random() * 1e9) >>> 0;
    this.uSpawnStart.value = this.spawnStart;
    this.uSpawnCount.value = this.pending;
    this.spawnStart = (this.spawnStart + this.pending) % this.capacity;
    const now = performance.now();
    if (this.pending) this.recent.push({ t: now, n: this.pending });
    while (this.recent.length && now - this.recent[0].t > 3000) this.recent.shift();
    this.pending = 0;
    renderer.compute(this.update);
  }
}
