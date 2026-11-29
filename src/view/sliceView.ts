import * as THREE from 'three/webgpu';

/** A fixed slice orientation: the plane normal (camera side) and the screen's up direction. */
interface Axis { name: string; n: THREE.Vector3; up: THREE.Vector3 }

/**
 * Slice axes for a fish lying on its side (length along x, dorsal edge +z, upturned flank +y).
 * Top is the lengthwise section through the flank: spine, ribs, gut and skull in one picture.
 */
const AXES: Axis[] = [
  { name: 'Top', n: new THREE.Vector3(0, 1, 0), up: new THREE.Vector3(0, 0, 1) },
  { name: 'Back', n: new THREE.Vector3(0, 0, 1), up: new THREE.Vector3(0, 1, 0) },
  { name: 'Front', n: new THREE.Vector3(1, 0, 0), up: new THREE.Vector3(0, 1, 0) },
];

/** Inset size in CSS pixels, and its margin from the bottom-left corner (above the help bar). */
export const INSET = { w: 300, h: 210, left: 12, bottom: 52 };

/** Layer for things only the inset camera sees (the slice outline, the colony beacon). */
const INSET_LAYER = 1;

/**
 * The CT-scanner view. The slice plane is fixed to one of three axes and the camera looks straight at it.
 * The wheel moves the slice (its depth along the axis); zoom runs from the whole section framed down to
 * the colony. A small inset shows the whole carcass cut at the slice, from an angle, so you can see where
 * you are. Owns cameras and overlays only; no game state.
 */
export class SliceView {
  axisIndex = 0;
  /** Slice position along the axis normal, in world units. */
  depth = 0;
  /** 1 = the whole section framed; smaller zooms in toward the colony. */
  zoom = 1;
  readonly plane = new THREE.Plane();
  readonly insetCamera: THREE.PerspectiveCamera;
  readonly u = new THREE.Vector3();
  readonly v = new THREE.Vector3();

  private outline: THREE.LineSegments;
  private beacon: THREE.Mesh;
  private camPos = new THREE.Vector3();
  private camTarget = new THREE.Vector3();
  private snapped = false;
  private marker: HTMLElement;
  private insetFrame: HTMLElement;
  private insetLabel: HTMLElement;

  constructor(private camera: THREE.PerspectiveCamera, scene: THREE.Scene, ui: HTMLElement, private N: number, colonyColor: [number, number, number]) {
    const half = N / 2;
    // Slice outline: a square the size of the volume, oriented per axis each frame.
    const s = half;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-s, -s, 0, s, -s, 0, s, -s, 0, s, s, 0, s, s, 0, -s, s, 0, -s, s, 0, -s, -s, 0], 3));
    this.outline = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: new THREE.Color(...colonyColor), transparent: true, opacity: 0.9 }));
    this.outline.layers.set(INSET_LAYER);
    this.beacon = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), new THREE.MeshBasicMaterial({ color: new THREE.Color(...colonyColor) }));
    this.beacon.layers.set(INSET_LAYER);
    scene.add(this.outline, this.beacon);

    this.insetCamera = new THREE.PerspectiveCamera(40, INSET.w / INSET.h, 0.5, N * 10);
    this.insetCamera.layers.enable(INSET_LAYER);
    this.insetCamera.position.set(N * 0.75, N * 1.05, N * 1.2);
    this.insetCamera.lookAt(0, -half * 0.15, 0);

    this.marker = document.createElement('div');
    this.marker.className = 'colony-marker';
    this.insetFrame = document.createElement('div');
    this.insetFrame.className = 'inset';
    Object.assign(this.insetFrame.style, { width: `${INSET.w}px`, height: `${INSET.h}px`, left: `${INSET.left}px`, bottom: `${INSET.bottom}px` });
    this.insetLabel = document.createElement('div');
    this.insetLabel.className = 'inset-label';
    this.insetFrame.append(this.insetLabel);
    ui.append(this.marker, this.insetFrame);
    this.setAxis(0, new THREE.Vector3());
  }

  get axis() { return AXES[this.axisIndex]; }
  get n() { return this.axis.n; }

  /** Switch axis, putting the slice through `at` (usually the colony). */
  setAxis(i: number, at: THREE.Vector3) {
    this.axisIndex = (i + AXES.length) % AXES.length;
    const a = this.axis;
    this.v.copy(a.up);
    this.u.crossVectors(this.v, a.n).normalize(); // screen right, seen from the camera side
    this.depth = at.dot(a.n);
    this.snapped = false;
    this.insetLabel.textContent = `${a.name} slice · Tab to turn`;
  }

  focusOn(p: THREE.Vector3) { this.depth = p.dot(this.n); }

  /** Move the slice away from the camera (+1) or toward it (-1). */
  step(dir: number, R: number) {
    const half = this.N / 2;
    this.depth = Math.min(half, Math.max(-half, this.depth - dir * (1 + R * 0.3)));
  }

  setZoom(z: number) { this.zoom = Math.min(1, Math.max(0.1, z)); }

  /** Place the camera and the slice for this frame. */
  update(dt: number, colony: THREE.Vector3, R: number) {
    const { n, up } = this.axis;
    // A point on the plane, level with the colony sideways.
    const onPlane = colony.clone().addScaledVector(n, this.depth - colony.dot(n));
    this.plane.setFromNormalAndCoplanarPoint(n, onPlane);

    // Framing: whole section at zoom 1, the colony and its surroundings when zoomed in.
    const fov = THREE.MathUtils.degToRad(this.camera.fov);
    const full = (this.N * 0.56) / Math.tan(fov / 2) / Math.min(1, this.camera.aspect);
    const dist = Math.max(this.zoom * full, 10 + R * 6);
    const follow = THREE.MathUtils.clamp((1 - this.zoom) / 0.5, 0, 1);
    const centre = n.clone().multiplyScalar(this.depth);
    const target = centre.lerp(onPlane, follow);
    const pos = target.clone().addScaledVector(n, dist);
    const k = this.snapped ? Math.min(1, dt * 5) : 1;
    this.camTarget.lerp(target, k);
    this.camPos.lerp(pos, k);
    this.snapped = true;
    this.camera.up.copy(up);
    this.camera.position.copy(this.camPos);
    this.camera.lookAt(this.camTarget);
    this.camera.far = dist + this.N * 3;
    this.camera.updateProjectionMatrix();

    // Inset helpers.
    this.outline.position.copy(centre);
    this.outline.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), n);
    this.beacon.position.copy(colony);
    this.beacon.scale.setScalar(Math.max(2.5, R));
  }

  /** Screen marker around the colony, dimmed when it isn't on the slice. */
  updateMarker(colony: THREE.Vector3, R: number) {
    const p = colony.clone().project(this.camera);
    const edge = colony.clone().addScaledVector(this.u, R).project(this.camera);
    const px = ((p.x + 1) / 2) * innerWidth, py = ((1 - p.y) / 2) * innerHeight;
    const r = Math.max(14, Math.abs(edge.x - p.x) * innerWidth / 2 + 8);
    Object.assign(this.marker.style, { left: `${px - r}px`, top: `${py - r}px`, width: `${r * 2}px`, height: `${r * 2}px` });
    const off = colony.dot(this.n) - this.depth;
    this.marker.dataset.state = Math.abs(off) <= R + 1 ? 'on' : off > 0 ? 'above' : 'below';
  }

  setVisible(v: boolean) {
    this.marker.style.display = this.insetFrame.style.display = v ? '' : 'none';
  }
}
