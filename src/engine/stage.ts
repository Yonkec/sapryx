import * as THREE from 'three/webgpu';
import { pass, texture, screenUV, uniform, select, vec2 } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

export interface StageLook {
  background: number;
  fog: number;
  hemiSky: number;
  hemiGround: number;
  key: number;
  colony: [number, number, number];
}

/**
 * Renderer, scene, camera, lights and the bloom pipeline. WebGPU first; three falls back to WebGL 2 by itself
 * where WebGPU is missing. Owns no game state.
 */
export class Stage {
  readonly renderer: THREE.WebGPURenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly controls: OrbitControls;
  readonly colonyLight: THREE.PointLight;
  backend = '';
  bloomOn = true;
  private pipeline!: THREE.RenderPipeline;
  private hemi: THREE.HemisphereLight;
  private keyLight: THREE.DirectionalLight;
  /** Optional picture-in-picture: a second camera rendered to a target and composited into a screen rect. */
  private inset: { camera: THREE.Camera; target: THREE.RenderTarget; rect: { w: number; h: number; left: number; bottom: number } } | null = null;
  private uInsetRect = uniform(new THREE.Vector4(0, 0, 0, 0)); // x0, y0, x1, y1 in screen UV (top-left origin)

  constructor(container: HTMLElement) {
    this.renderer = new THREE.WebGPURenderer({ antialias: false });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.setSize(innerWidth, innerHeight);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.1;
    container.appendChild(this.renderer.domElement);

    this.camera = new THREE.PerspectiveCamera(50, innerWidth / innerHeight, 0.1, 2000);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.enablePan = false; // the camera follows the colony instead
    this.controls.mouseButtons = { LEFT: -1 as any, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.ROTATE };
    this.controls.minDistance = 3;

    this.hemi = new THREE.HemisphereLight(0xffffff, 0x000000, 0.9);
    this.keyLight = new THREE.DirectionalLight(0xffffff, 0.8);
    this.keyLight.position.set(0.3, 1, 0.4);
    this.colonyLight = new THREE.PointLight(0x30ffd0, 0, 30, 1.4);
    this.scene.add(this.hemi, this.keyLight, this.colonyLight);

    addEventListener('resize', () => {
      this.camera.aspect = innerWidth / innerHeight;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(innerWidth, innerHeight);
    });
  }

  async init() {
    await this.renderer.init();
    this.backend = (this.renderer.backend as any).isWebGPUBackend ? 'WebGPU' : 'WebGL 2';
    this.pipeline = new THREE.RenderPipeline(this.renderer);
    const scenePass = pass(this.scene, this.camera);
    const color = scenePass.getTextureNode('output');
    const main = color.add(bloom(color, 0.6, 0.4, 0.55));
    if (this.inset) {
      const r = this.uInsetRect;
      const inside = screenUV.x.greaterThan(r.x).and(screenUV.x.lessThan(r.z)).and(screenUV.y.greaterThan(r.y)).and(screenUV.y.lessThan(r.w));
      const local = vec2(screenUV.x.sub(r.x).div(r.z.sub(r.x)), screenUV.y.sub(r.y).div(r.w.sub(r.y)));
      this.pipeline.outputNode = select(inside, texture(this.inset.target.texture, local), main);
    } else {
      this.pipeline.outputNode = main;
    }
  }

  /** Render `camera` into a small rect (CSS px from the bottom-left) on top of the main view. Call before init. */
  setInset(camera: THREE.Camera, rect: { w: number; h: number; left: number; bottom: number }) {
    const dpr = this.renderer.getPixelRatio();
    const target = new THREE.RenderTarget(rect.w * dpr, rect.h * dpr, { type: THREE.HalfFloatType });
    this.inset = { camera, target, rect };
  }

  private updateInsetRect() {
    const r = this.inset!.rect;
    this.uInsetRect.value.set(r.left / innerWidth, 1 - (r.bottom + r.h) / innerHeight, (r.left + r.w) / innerWidth, 1 - r.bottom / innerHeight);
  }

  /** Apply a tier's look and frame a level of edge `size`. */
  setLook(look: StageLook, size: number) {
    const bg = new THREE.Color(look.background);
    this.scene.background = bg;
    this.scene.fog = new THREE.FogExp2(bg.getHex(), look.fog);
    this.hemi.color.setHex(look.hemiSky);
    this.hemi.groundColor.setHex(look.hemiGround);
    this.keyLight.color.setHex(look.key);
    this.colonyLight.color.setRGB(...look.colony);
    this.camera.far = size * 8;
    this.camera.updateProjectionMatrix();
    this.controls.maxDistance = size * 2;
  }

  render() {
    if (this.inset && this.bloomOn) {
      this.updateInsetRect();
      this.renderer.setRenderTarget(this.inset.target);
      this.renderer.render(this.scene, this.inset.camera);
      this.renderer.setRenderTarget(null);
    }
    if (this.bloomOn) this.pipeline.render();
    else this.renderer.render(this.scene, this.camera);
  }
}
