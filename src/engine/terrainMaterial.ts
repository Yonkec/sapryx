import * as THREE from 'three/webgpu';
import {
  attribute, positionWorld, uniform, sin, abs, float, vec3, mix, smoothstep, time, select, frontFacing,
  cameraPosition, texture3D, normalView, positionViewDirection, dot, exp, max,
} from 'three/tsl';
type RGB = [number, number, number];

/**
 * Bioluminescent terrain, seen as a slide.
 *
 * A slice plane through the focus point, facing the camera, cuts the volume: everything in front of it is
 * discarded. Where the cut passes through solid matter we see the back faces of the mesh; those are
 * painted as a flat cap whose colour is sampled from the colour volume at the exact point where the view
 * ray crosses the plane, so the cut shows a true cross-section (bone, gut, fat), not the far wall.
 *
 * A second material draws the cut-away part as a faint ghost, with rich tissue glowing through.
 *
 * @param colors rgb + glow per voxel (SliceVolume.texture)
 * @param N volume edge in voxels; world space is voxel space shifted by -N/2
 */
export function createTerrainMaterial(vein: RGB, colonyColor: RGB, colors: THREE.Data3DTexture, N: number) {
  const uColony = uniform(new THREE.Vector3(0, -9999, 0));
  const uColonyR = uniform(2);
  const uFeeding = uniform(0);   // 0..1, how hard the colony is eating
  const uBlocked = uniform(0);   // 0..1, flash when pressed against something too hard
  const uCursor = uniform(new THREE.Vector3(0, -9999, 0));
  const uCursorR = uniform(2);
  const uVein = uniform(new THREE.Color(...vein));
  const uColonyColor = uniform(new THREE.Color(...colonyColor));
  /** Slice plane: a point on it and its unit normal, pointing toward the camera. */
  const uPlaneP = uniform(new THREE.Vector3());
  const uPlaneN = uniform(new THREE.Vector3(0, 1, 0));
  /** 1 = slice view on, 0 = whole volume (comparison view). */
  const uSlice = uniform(1);

  const wp = positionWorld;
  const col = attribute('col', 'vec4');
  const ahead = dot(wp.sub(uPlaneP), uPlaneN); // > 0: between the plane and the camera

  // Where this pixel's view ray crosses the plane. Only meaningful on back faces (the cut).
  const rayDir = wp.sub(cameraPosition).normalize();
  const tHit = dot(uPlaneP.sub(cameraPosition), uPlaneN).div(dot(rayDir, uPlaneN));
  const cutPoint = cameraPosition.add(rayDir.mul(tHit));
  const cutSample = texture3D(colors, cutPoint.add(N / 2 + 0.5).div(N));
  const isCut = frontFacing.not().and(uSlice.greaterThan(0.5));

  // Shading position: the real surface, or the point on the cut.
  const sp = select(isCut, cutPoint, wp);
  const baseCol = select(isCut, cutSample.rgb, col.rgb);
  const glow = select(isCut, cutSample.a, col.a);

  const veinWave = sin(sp.x.mul(0.19).add(sin(sp.z.mul(0.11)).mul(3.2)).add(sp.y.mul(0.23)));
  const vein01 = float(1).sub(abs(veinWave)).pow(28);
  const pulse = sin(time.mul(1.1).add(sp.y.mul(0.06)).add(sp.x.mul(0.02))).mul(0.3).add(0.7);
  const baseGlow = mix(baseCol, uVein, 0.65).mul(glow).mul(vein01.mul(2.2).add(0.1)).mul(pulse);
  // The cut face glows a little by itself, so a section reads as tissue lit from inside.
  const cutGlow = select(isCut, baseCol.mul(glow.mul(1.2).add(0.05)), vec3(0));

  const dist = sp.sub(uColony).length();
  const ring = sin(dist.mul(float(6).div(uColonyR.add(1))).sub(time.mul(5))).mul(0.5).add(0.5);
  const near = smoothstep(uColonyR.mul(2.2).add(2), uColonyR.mul(0.6), dist);
  const feed = uColonyColor.mul(near.mul(uFeeding.mul(0.35).add(0.1))).mul(ring.mul(0.9).add(0.3));
  const block = vec3(1.0, 0.25, 0.15).mul(near.mul(uBlocked)).mul(ring.mul(0.6).add(0.4));

  const cdist = sp.sub(uCursor).length();
  const cursorRing = smoothstep(uCursorR.add(0.6), uCursorR, cdist).mul(smoothstep(uCursorR.sub(0.8), uCursorR, cdist));
  const cursor = uColonyColor.mul(cursorRing.mul(0.5));

  const material = new THREE.MeshStandardNodeMaterial({ roughness: 0.85, metalness: 0, side: THREE.DoubleSide });
  material.colorNode = baseCol;
  material.emissiveNode = baseGlow.add(cutGlow).add(feed).add(block).add(cursor);
  // The cut faces the camera; light it as a flat section.
  material.normalNode = select(isCut, vec3(0, 0, 1), normalView);
  // Keep what's behind the plane. With the slice off, keep front faces only (the old look).
  material.maskNode = select(uSlice.greaterThan(0.5), ahead.lessThanEqual(0), frontFacing);

  // ---- Ghost: the cut-away part, as a faint outline with rich tissue glowing through ----
  const fres = float(1).sub(abs(dot(normalView, positionViewDirection))).pow(2.5);
  const fade = exp(ahead.negate().div(uColonyR.mul(3).add(10)));       // strongest just in front of the plane
  const rich = max(col.a.sub(0.1), 0).mul(2.5);                          // viscera and other rich tissue
  const ghost = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
  ghost.colorNode = col.rgb.mul(fres.mul(0.1).add(rich.mul(fade).mul(0.35))).add(uVein.mul(fres.mul(0.05)));
  ghost.maskNode = ahead.greaterThan(0).and(uSlice.greaterThan(0.5));

  return { material, ghost, uColony, uColonyR, uFeeding, uBlocked, uCursor, uCursorR, uVein, uColonyColor, uPlaneP, uPlaneN, uSlice };
}

export type TerrainMaterial = ReturnType<typeof createTerrainMaterial>;
