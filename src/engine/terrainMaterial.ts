import * as THREE from 'three/webgpu';
import { attribute, positionWorld, uniform, sin, abs, float, vec3, mix, smoothstep, time } from 'three/tsl';
type RGB = [number, number, number];

/**
 * Bioluminescent terrain: per-vertex material colour + glow from the mesher, procedural veins that pulse,
 * and a glow where the colony is feeding. Returns the material and the uniforms the game drives.
 */
export function createTerrainMaterial(vein: RGB, colonyColor: RGB) {
  const uColony = uniform(new THREE.Vector3(0, -9999, 0));
  const uColonyR = uniform(2);
  const uFeeding = uniform(0);   // 0..1, how hard the colony is eating
  const uBlocked = uniform(0);   // 0..1, flash when pressed against something too hard
  const uCursor = uniform(new THREE.Vector3(0, -9999, 0));
  const uCursorR = uniform(2);
  const uVein = uniform(new THREE.Color(...vein));
  const uColonyColor = uniform(new THREE.Color(...colonyColor));

  const col = attribute('col', 'vec4');
  const wp = positionWorld;
  const veinWave = sin(wp.x.mul(0.19).add(sin(wp.z.mul(0.11)).mul(3.2)).add(wp.y.mul(0.23)));
  const vein01 = float(1).sub(abs(veinWave)).pow(28);
  const pulse = sin(time.mul(1.1).add(wp.y.mul(0.06)).add(wp.x.mul(0.02))).mul(0.3).add(0.7);
  const baseGlow = mix(col.rgb, uVein, 0.65).mul(col.a).mul(vein01.mul(2.2).add(0.1)).mul(pulse);

  const dist = wp.sub(uColony).length();
  const ring = sin(dist.mul(float(6).div(uColonyR.add(1))).sub(time.mul(5))).mul(0.5).add(0.5);
  const near = smoothstep(uColonyR.mul(2.2).add(2), uColonyR.mul(0.6), dist);
  const feed = uColonyColor.mul(near.mul(uFeeding.mul(0.35).add(0.1))).mul(ring.mul(0.9).add(0.3));
  const block = vec3(1.0, 0.25, 0.15).mul(near.mul(uBlocked)).mul(ring.mul(0.6).add(0.4));

  const cdist = wp.sub(uCursor).length();
  const cursorRing = smoothstep(uCursorR.add(0.6), uCursorR, cdist).mul(smoothstep(uCursorR.sub(0.8), uCursorR, cdist));
  const cursor = uColonyColor.mul(cursorRing.mul(0.35));

  const material = new THREE.MeshStandardNodeMaterial({ roughness: 0.85, metalness: 0 });
  material.colorNode = col.rgb;
  material.emissiveNode = baseGlow.add(feed).add(block).add(cursor);

  return { material, uColony, uColonyR, uFeeding, uBlocked, uCursor, uCursorR, uVein, uColonyColor };
}

export type TerrainMaterial = ReturnType<typeof createTerrainMaterial>;
