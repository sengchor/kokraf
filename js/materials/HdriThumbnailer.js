import * as THREE from 'three';
import { RGBELoader } from 'three/examples/jsm/loaders/RGBELoader.js';

export class HdriThumbnailer {
  constructor({ sphereSize = 192, panoWidth = 640, toneMapping = THREE.ACESFilmicToneMapping } = {}) {
    this.sphereSize = sphereSize;
    this.panoWidth = panoWidth;
    this.toneMapping = toneMapping;
    this.cache = new Map();
    this.loader = new RGBELoader();
    this.renderer = null;
  }

  render(url) {
    if (!this.cache.has(url)) {
      const p = this._render(url);
      p.catch(() => this.cache.delete(url));
      this.cache.set(url, p);
    }
    return this.cache.get(url);
  }

  _init() {
    if (this.renderer) return;

    this.renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(1);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.toneMapping = this.toneMapping;

    this.pmrem = new THREE.PMREMGenerator(this.renderer);
    this.pmrem.compileEquirectangularShader();

    // Mirror sphere
    this.sphereScene = new THREE.Scene();
    this.sphereCamera = new THREE.OrthographicCamera(-1.02, 1.02, 1.02, -1.02, 0.1, 10);
    this.sphereCamera.position.z = 3;
    this.sphere = new THREE.Mesh(
      new THREE.SphereGeometry(1, 64, 32),
      new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0 })
    );
    this.sphereScene.add(this.sphere);

    // Flat panorama (fullscreen quad)
    this.panoScene = new THREE.Scene();
    this.panoCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.panoQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial());
    this.panoScene.add(this.panoQuad);
  }

  async _render(url) {
    const hdr = await this.loader.loadAsync(url);
    this._init();

    // --- sphere ---
    this.renderer.setSize(this.sphereSize, this.sphereSize, false);
    const env = this.pmrem.fromEquirectangular(hdr).texture;
    this.sphereScene.environment = env;
    this.renderer.clear();
    this.renderer.render(this.sphereScene, this.sphereCamera);
    const sphere = this.renderer.domElement.toDataURL('image/png');
    this.sphereScene.environment = null;
    env.dispose();

    // --- panorama (2:1) ---
    this.renderer.setSize(this.panoWidth, this.panoWidth / 2, false);
    this.panoQuad.material.map = hdr;
    this.panoQuad.material.needsUpdate = true;
    this.renderer.clear();
    this.renderer.render(this.panoScene, this.panoCamera);
    const panorama = this.renderer.domElement.toDataURL('image/jpeg');
    this.panoQuad.material.map = null;

    hdr.dispose();
    return { sphere, panorama };
  }

  dispose() {
    if (!this.renderer) return;
    this.sphere.geometry.dispose();
    this.sphere.material.dispose();
    this.panoQuad.geometry.dispose();
    this.panoQuad.material.dispose();
    this.pmrem.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.renderer = null;
  }
}