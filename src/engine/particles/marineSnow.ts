// Ambient marine snow: slow-sinking specks that wrap inside the level's box. They ride the same current as
// spores, so the snow is how the player reads which way the water is moving.
import * as THREE from 'three/webgpu';
import { Fn, instancedArray, instanceIndex, uniform, hash, vec3, vec4, float, uv, sin, cos, fract } from 'three/tsl';

export class MarineSnow {
  readonly mesh: THREE.Sprite;
  private update: any;
  private init: any;
  private initialised = false;
  readonly uDt = uniform(1 / 60);
  readonly uTime = uniform(0);

  /**
   * @param size edge of the box (world units), centred on the origin
   * @param half offset from world to voxel coords (the current is defined in voxel coords)
   * @param strength current speed, matching LIFE.current
   */
  constructor(count: number, size: number, half: number, strength: number) {
    const pos = instancedArray(count, 'vec3');
    const uSize = uniform(size);
    const uHalf = uniform(half);
    const uStrength = uniform(strength);
    const { uDt, uTime } = this;

    this.init = Fn(() => {
      const s = instanceIndex.mul(3);
      pos.element(instanceIndex).assign(vec3(hash(s), hash(s.add(1)), hash(s.add(2))).sub(0.5).mul(uSize));
    })().compute(count);

    this.update = Fn(() => {
      const p = pos.element(instanceIndex);
      const r = hash(instanceIndex.mul(7).add(11));
      // Same field as currentAt() in lifecycle.ts, in voxel coords.
      const v = p.add(uHalf);
      const cx = sin(uTime.mul(0.31).add(v.y.mul(0.05)).add(v.z.mul(0.02))).mul(uStrength);
      const cz = cos(uTime.mul(0.23).add(v.x.mul(0.04))).mul(uStrength);
      const drift = vec3(cx.mul(r.mul(0.3).add(0.85)), r.mul(-0.8).sub(0.4), cz.mul(r.mul(0.3).add(0.85)));
      const np = p.add(drift.mul(uDt));
      // Wrap into [-size/2, size/2).
      p.assign(fract(np.div(uSize).add(0.5)).sub(0.5).mul(uSize));
    })().compute(count);

    const mat = new THREE.SpriteNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
    mat.positionNode = pos.toAttribute();
    mat.scaleNode = float(0.3);
    const mask = float(1).sub(uv().sub(0.5).length().mul(2)).clamp(0, 1).pow(2);
    mat.colorNode = vec4(vec3(0.35, 0.6, 0.7).mul(0.42), mask);
    this.mesh = new THREE.Sprite(mat);
    (this.mesh as any).count = count;
    this.mesh.frustumCulled = false;
  }

  step(renderer: THREE.WebGPURenderer, dt: number, t: number) {
    if (!this.initialised) { renderer.compute(this.init); this.initialised = true; }
    this.uDt.value = Math.min(dt, 1 / 30);
    this.uTime.value = t;
    renderer.compute(this.update);
  }
}
