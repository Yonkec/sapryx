import * as THREE from 'three/webgpu';
import { pass } from 'three/tsl';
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
    this.pipeline.outputNode = color.add(bloom(color, 0.6, 0.4, 0.55));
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
    if (this.bloomOn) this.pipeline.render();
    else this.renderer.render(this.scene, this.camera);
  }
}
