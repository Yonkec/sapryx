import * as THREE from 'three/webgpu';
import {
  attribute, positionWorld, uniform, sin, abs, float, vec3, mix, smoothstep, time, select, frontFacing,
  cameraPosition, texture3D, normalView, dot, positionViewDirection, exp, fract,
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
 * Tissue boundaries on the cut are outlined, and the cut is unlit (emissive only) so its colours stay true.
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
  /** Unit vectors spanning the plane, for outlining tissue boundaries on the cut. */
  const uPlaneU = uniform(new THREE.Vector3(1, 0, 0));
  const uPlaneV = uniform(new THREE.Vector3(0, 0, 1));
  /** 1 = slice view on, 0 = whole volume (comparison view). */
  const uSlice = uniform(1);

  const wp = positionWorld;
  const col = attribute('col', 'vec4');
  const ahead = dot(wp.sub(uPlaneP), uPlaneN); // > 0: between the plane and the camera

  // Where this pixel's view ray crosses the plane. Only meaningful on back faces (the cut).
  const rayDir = wp.sub(cameraPosition).normalize();
  const tHit = dot(uPlaneP.sub(cameraPosition), uPlaneN).div(dot(rayDir, uPlaneN));
  const cutPoint = cameraPosition.add(rayDir.mul(tHit));
  const sampleAt = (p: any) => texture3D(colors, p.add(N / 2 + 0.5).div(N));
  const cutSample = sampleAt(cutPoint);
  // Outline where tissues meet: colour change across the plane, about half a voxel each way.
  const du = uPlaneU.mul(0.6), dv = uPlaneV.mul(0.6);
  const edge = sampleAt(cutPoint.add(du)).rgb.sub(sampleAt(cutPoint.sub(du)).rgb).length()
    .add(sampleAt(cutPoint.add(dv)).rgb.sub(sampleAt(cutPoint.sub(dv)).rgb).length());
  const outline = smoothstep(0.06, 0.25, edge);
  const isCut = frontFacing.not().and(uSlice.greaterThan(0.5));

  // Shading position: the real surface, or the point on the cut.
  const sp = select(isCut, cutPoint, wp);
  const baseCol = select(isCut, cutSample.rgb, col.rgb);
  const glow = select(isCut, cutSample.a, col.a);

  const veinWave = sin(sp.x.mul(0.19).add(sin(sp.z.mul(0.11)).mul(3.2)).add(sp.y.mul(0.23)));
  const vein01 = float(1).sub(abs(veinWave)).pow(28);
  const pulse = sin(time.mul(1.1).add(sp.y.mul(0.06)).add(sp.x.mul(0.02))).mul(0.3).add(0.7);
  const baseGlow = select(isCut, vec3(0), mix(baseCol, uVein, 0.65).mul(glow).mul(vein01.mul(2.2).add(0.1)).mul(pulse));
  const cutGlow = select(isCut, baseCol.mul(glow.mul(0.9).add(0.55)).mul(float(1).sub(outline.mul(0.8))), vec3(0));

  const dist = sp.sub(uColony).length();
  const ring = sin(dist.mul(float(6).div(uColonyR.add(1))).sub(time.mul(5))).mul(0.5).add(0.5);
  const near = smoothstep(uColonyR.mul(2.2).add(2), uColonyR.mul(0.6), dist);
  const feed = uColonyColor.mul(near.mul(uFeeding.mul(0.35).add(0.1))).mul(ring.mul(0.9).add(0.3));
  const block = vec3(1.0, 0.25, 0.15).mul(near.mul(uBlocked)).mul(ring.mul(0.6).add(0.4));

  const cdist = sp.sub(uCursor).length();
  const cursorRing = smoothstep(uCursorR.add(0.6), uCursorR, cdist).mul(smoothstep(uCursorR.sub(0.8), uCursorR, cdist));
  const cursor = uColonyColor.mul(cursorRing.mul(0.5));

  const material = new THREE.MeshStandardNodeMaterial({ roughness: 0.85, metalness: 0, side: THREE.DoubleSide });
  material.colorNode = select(isCut, vec3(0), baseCol);
  material.emissiveNode = baseGlow.add(cutGlow).add(feed).add(block).add(cursor);
  // The cut faces the camera; light it as a flat section.
  material.normalNode = select(isCut, vec3(0, 0, 1), normalView);
  // Keep what's behind the plane. With the slice off, keep front faces only (the old look).
  material.maskNode = select(uSlice.greaterThan(0.5), ahead.lessThanEqual(0), frontFacing);

  // ---- Ghost: what's still above the slice, as faint stacked layer outlines that fade with height ----
  const LAYER = 2; // voxels between outlines
  const layerLine = float(1).sub(smoothstep(0.0, 0.12, abs(fract(ahead.div(LAYER)).sub(0.5)).mul(-1).add(0.5)));
  const rim = float(1).sub(abs(dot(normalView, positionViewDirection))).pow(3);
  const heightFade = exp(ahead.negate().div(uColonyR.mul(2).add(22)));
  const ghost = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.FrontSide });
  ghost.colorNode = mix(uVein, col.rgb, 0.35).mul(layerLine.mul(0.45).add(rim.mul(0.18))).mul(heightFade);
  ghost.maskNode = ahead.greaterThan(0.3).and(uSlice.greaterThan(0.5));

  return { material, ghost, uPlaneU, uPlaneV, uColony, uColonyR, uFeeding, uBlocked, uCursor, uCursorR, uVein, uColonyColor, uPlaneP, uPlaneN, uSlice };
}

export type TerrainMaterial = ReturnType<typeof createTerrainMaterial>;
