// The colony's cells: one GPU compute pass springs every cell toward a jittered home inside the colony sphere.
// Cells beyond the live count wait at the centre, so a division visibly buds new cells out of the colony.
import * as THREE from 'three/webgpu';
import { Fn, If, instancedArray, instanceIndex, uniform, hash, vec3, vec4, uv, sin, cos, smoothstep } from 'three/tsl';

export class Swarm {
  readonly capacity: number;
  readonly mesh: THREE.Sprite;
  private update: any;

  readonly uCenter = uniform(new THREE.Vector3());
  readonly uRadius = uniform(1);
  readonly uCount = uniform(1, 'uint');
  readonly uDt = uniform(1 / 60);
  readonly uTime = uniform(0);
  readonly uFeeding = uniform(0);
  readonly uSize = uniform(1);
  readonly uColor = uniform(new THREE.Color(0.25, 1, 0.8));
  readonly uBrightness = uniform(0.4);

  constructor(capacity: number) {
    this.capacity = capacity;
    const pos = instancedArray(capacity, 'vec3');
    const vel = instancedArray(capacity, 'vec3');
    const alive = instancedArray(capacity, 'float');
    const { uCenter, uRadius, uCount, uDt, uTime, uFeeding } = this;

    this.update = Fn(() => {
      const i = instanceIndex;
      const p = pos.element(i);
      const v = vel.element(i);
      If(i.lessThan(uCount), () => {
        const s = i.mul(3);
        const r1 = hash(s), r2 = hash(s.add(1)), r3 = hash(s.add(2));
        const theta = r1.mul(6.2831853).add(uTime.mul(r3.sub(0.5).mul(0.6)));
        const phi = r2.mul(2).sub(1).acos();
        const dir = vec3(phi.sin().mul(theta.cos()), phi.cos(), phi.sin().mul(theta.sin()));
        // Cell 0 sits at the centre; the rest fill the sphere. Feeding makes the colony churn.
        const shell = r3.pow(0.33).mul(i.greaterThan(0).select(1, 0));
        const wobble = vec3(
          sin(uTime.mul(1.7).add(r1.mul(40))),
          cos(uTime.mul(1.3).add(r2.mul(40))),
          sin(uTime.mul(1.1).add(r3.mul(40))),
        ).mul(uRadius.mul(0.12).add(0.08)).mul(uFeeding.mul(1.5).add(1));
        const home = uCenter.add(dir.mul(uRadius.mul(0.9).mul(shell))).add(wobble);
        const acc = home.sub(p).mul(18).sub(v.mul(7));
        v.addAssign(acc.mul(uDt));
        p.addAssign(v.mul(uDt));
        alive.element(i).assign(1);
      }).Else(() => {
        p.assign(uCenter);
        v.assign(vec3(0));
        alive.element(i).assign(0);
      });
    })().compute(capacity);

    const mat = new THREE.SpriteNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
    mat.positionNode = pos.toAttribute();
    mat.scaleNode = this.uSize.mul(alive.toAttribute());
    // A membrane ring with a bright nucleus reads as a cell rather than a dot.
    const r = uv().sub(0.5).length().mul(2);
    const membrane = smoothstep(1, 0.8, r).mul(smoothstep(0.45, 0.8, r)).mul(0.9);
    const nucleus = smoothstep(0.4, 0.0, r).mul(0.7);
    const shade = membrane.add(nucleus);
    mat.colorNode = vec4(this.uColor.mul(this.uBrightness).mul(shade), shade);

    this.mesh = new THREE.Sprite(mat);
    (this.mesh as any).count = capacity;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
  }

  step(renderer: THREE.WebGPURenderer, dt: number, t: number) {
    this.uDt.value = Math.min(dt, 1 / 30);
    this.uTime.value = t;
    renderer.compute(this.update);
  }
}
