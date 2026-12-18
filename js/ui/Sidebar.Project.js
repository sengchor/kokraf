import * as THREE from 'three';
import { WebGLPathTracer } from 'three-gpu-pathtracer';
import { HdriThumbnailer } from '../materials/HdriThumbnailer.js';
import { Outline } from '../core/Outline.js';

export class SidebarProject {
  constructor(editor) {
    this.editor = editor;
    this.config = editor.config;
    this.renderer = editor.renderer;

    this.antialiasCheckbox = document.getElementById('antialias');
    this.shadowsCheckbox = document.getElementById('shadows');
    this.shadowTypeSelect = document.getElementById('shadows-options');
    this.tonemappingSelect = document.getElementById('tonemapping-options');
    this.hdriCheckbox = document.getElementById('hdri');

    this.shadingSelect = document.getElementById('shading-options');
    this.samplesSetting = document.getElementById('samples-setting');
    this.samplesInput = document.getElementById('pathtracerSamples');
    this.widthInput = document.getElementById('image-width');
    this.heightInput = document.getElementById('image-height');
    this.renderImageBtn = document.getElementById('image-render-button');

    this.hdriPreview = document.getElementById('hdri-preview');
    this.hdriPreviewImg = document.getElementById('hdri-preview-img');
    this.hdriPopup = document.getElementById('hdri-popup');
    this.imageOverlays = document.getElementById('image-overlays');

    this.setupShadingUI();
    this.config.ready.then(() => this.init());
  }

  init() {
    this.initRendererSettingsUI();
    this.initImageRenderUI();
    this.initHdriUI();
    this.syncHdriUI();
  }

  setupShadingUI() {
    const updateSamplesVisibility = () => {
      this.samplesSetting.style.display = this.shadingSelect.value === 'realistic' ? 'flex' : 'none';
    };

    updateSamplesVisibility();
    this.shadingSelect.addEventListener('change', updateSamplesVisibility);
  }

  initRendererSettingsUI() {
    this.antialiasCheckbox.checked = this.config.get('antialias');
    this.shadowsCheckbox.checked = this.config.get('shadows');
    this.shadowTypeSelect.value = this.config.get('shadowType');
    this.tonemappingSelect.value = this.config.get('tonemapping');
    this.hdriCheckbox.checked = this.config.get('hdri');

    const reloadRequired = (configKey, parse) => async (e) => {
      const newVal = parse ? parse(e.target.value) : e.target.checked;
      const confirmed = confirm('Changing this setting requires reloading the page. Do you want to continue?');
      if (confirmed) {
        await this.config.set(configKey, newVal);
        window.location.reload();
      } else {
        const current = this.config.get(configKey);
        if (parse) e.target.value = current;
        else e.target.checked = current;
      }
    }

    this.antialiasCheckbox.addEventListener('change', reloadRequired('antialias'));
    this.shadowsCheckbox.addEventListener('change', reloadRequired('shadows'));
    this.shadowTypeSelect.addEventListener('change', reloadRequired('shadowType', parseInt));
    this.tonemappingSelect.addEventListener('change', reloadRequired('tonemapping', parseInt));
    this.hdriCheckbox.addEventListener('change', reloadRequired('hdri'));
  }

  initImageRenderUI() {
    this.renderImageBtn.addEventListener('click', () => {
      this.renderImage();
    });
  }

  renderOverlays(renderer, camera, { outline = null, depthPrepass = false } = {}) {
    const { mainScene, sceneHelpers, sceneEditorHelpers, gridHelper } = this.editor.sceneManager;
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;

    if (depthPrepass) {
      const color = renderer.state.buffers.color;
      renderer.clearDepth();
      color.setMask(false);
      color.setLocked(true);
      renderer.render(mainScene, camera);
      color.setLocked(false);
      color.setMask(true);
    }

    outline?.render(mainScene, camera);

    gridHelper.updateUniforms(camera);
    const restore = this.renderer.hideActiveCameraHelper();
    renderer.render(sceneHelpers, camera);
    restore();
    renderer.render(sceneEditorHelpers, camera);

    renderer.autoClear = autoClear;
  }

  renderImage() {
    const width = Math.max(1, Math.min(10000, parseInt(this.widthInput.value || 0)));
    const height = Math.max(1, Math.min(10000, parseInt(this.heightInput.value || 0)));
    if (!Number.isFinite(width) || !Number.isFinite(height)) {
      alert('Please enter a valid width / height (1-10000).');
      return;
    }

    const scene = this.editor.sceneManager.mainScene;
    const baseCamera = this.editor.cameraManager.camera;
    const renderCamera = baseCamera.clone();
    this.renderer.fitCameraAspect(renderCamera, width / height);

    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(window.devicePixelRatio);
    renderer.setSize(width, height);
    this.applyRenderSettings(renderer);

    const hdr = this.config.get('hdri') ? this.editor.renderer.hdriTexture : null;

    if (this.shadingSelect.value === 'realistic' && !this.validateSceneMaterials(scene)) {
      alert('Only MeshStandardMaterial / MeshPhysicalMaterial are supported.');
      return;
    }

    const output = this.openRenderPopup(renderer, width, height);
    if (!output) return;

    const overlays = this.imageOverlays.checked;
    let outline = null;
    if (overlays) {
      outline = new Outline(renderer);
      outline.setSize(width * window.devicePixelRatio, height * window.devicePixelRatio);
    }

    if (this.shadingSelect.value === 'solid') {
      let envMap = null;
      if (hdr) {
        const pmrem = new THREE.PMREMGenerator(renderer);
        envMap = pmrem.fromEquirectangular(hdr).texture;
        pmrem.dispose();
      }

      const prevEnv = scene.environment;
      scene.environment = envMap;
      renderer.render(scene, renderCamera);
      scene.environment = prevEnv;

      if (overlays) this.renderOverlays(renderer, renderCamera, { outline });

      envMap?.dispose();
      outline?.dispose();
      renderer.dispose();
    } else if (this.shadingSelect.value === 'realistic') {
      this.startPathTracer(scene, renderCamera, renderer, output, overlays, outline, hdr);
    }
  }

  startPathTracer(scene, camera, renderer, output, overlays = false, outline = null, hdr = null) {
    // Build a progress overlay in the pop‑up
    const status = document.createElement('div');
    status.style.cssText = `
      position:absolute;top:10px;left:10px;color:#fff;
      font:12px system-ui;pointer-events:none;
    `;
    output.document.body.appendChild(status);

    // Init the path‑tracer
    const tracer = new WebGLPathTracer(renderer);

    const prevEnv = scene.environment;
    scene.environment = hdr;
    tracer.setScene(scene, camera);
    scene.environment = prevEnv;
    tracer.tiles.set(3, 3);
    const maxSamples = Math.max(5, Math.min(8192,
                      parseInt(this.samplesInput?.value ?? 64)));
    
    const cleanup = () => {
      tracer.dispose();
      outline?.dispose();
      renderer.dispose();
    };

    const sample = () => {
      if (output.closed) { cleanup(); return; }

      tracer.renderSample();
      if (overlays) this.renderOverlays(renderer, camera, { outline, depthPrepass: true });

      const s = tracer.samples;
      const pct = Math.floor(s / maxSamples * 100);
      status.textContent = `${s} / ${maxSamples} (${pct} %)`;

      if (s < maxSamples) requestAnimationFrame(sample);
      else { status.textContent += ' ✓'; cleanup(); }
    };
    sample();
  }

  openRenderPopup(renderer, width, height) {
    const popupWidth = width / window.devicePixelRatio;
    const popupHeight = height / window.devicePixelRatio;
    const left = (screen.width - popupWidth) / 2;
    const top = (screen.height - popupHeight) / 2;

    const output = window.open('', '_blank', `location=no,left=${left},top=${top},width=${popupWidth},height=${popupHeight}`);

    if (!output) {
      alert('Pop-up blocked. Please allow pop-ups for this site.');
      return;
    }

    const meta = document.createElement('meta');
    meta.name = 'viewport';
    meta.content = 'width=device-width, user-scalable=no, minimum-scale=1.0, maximum-scale=1.0';
    output.document.head.appendChild(meta);

    output.document.body.style.background = '#000';
    output.document.body.style.margin = '0';
    output.document.body.style.overflow = 'hidden';

    const canvas = renderer.domElement;
    canvas.style.width = `${popupWidth}px`;
    canvas.style.height = `${popupHeight}px`;
    output.document.body.appendChild(canvas);

    return output;
  }

  validateSceneMaterials(scene) {
    let valid = true;

    scene.traverseVisible((object) => {
      if (!valid) return;

      if (object.isMesh) {
        const materials = Array.isArray(object.material) ? object.material : [object.material];
        for (const mat of materials) {
          if (!mat.isMeshStandardMaterial && !mat.isMeshPhysicalMaterial) {
            valid = false;
            break;
          }
        }
      }
    });

    return valid;
  }

  applyRenderSettings(renderer) {
    const src = this.editor.renderer.renderer;
    renderer.toneMapping = src.toneMapping;
    renderer.toneMappingExposure = src.toneMappingExposure;
    renderer.outputColorSpace = src.outputColorSpace;
    renderer.shadowMap.enabled = src.shadowMap.enabled;
    renderer.shadowMap.type = src.shadowMap.type;
  }

  openHdriPopup() {
    this.loadHdriThumbnails();

    const r = this.hdriPreview.getBoundingClientRect();
    this.hdriPopup.hidden = false;
    this.hdriPopup.style.top = `${r.bottom + 2}px`;
    this.hdriPopup.style.right = `${window.innerWidth - r.right}px`;

    const p = this.hdriPopup.getBoundingClientRect();
    if (p.bottom > window.innerHeight) this.hdriPopup.style.top = `${r.top - p.height - 2}px`;

    this.hdriPreview.setAttribute('aria-expanded', 'true');
    document.body.classList.add('hdri-popup-open');
  }

  closeHdriPopup() {
    if (this.hdriPopup.hidden) return;
    this.hdriPopup.hidden = true;
    this.hdriPreview.setAttribute('aria-expanded', 'false');
    document.body.classList.remove('hdri-popup-open');
  }

  initHdriUI() {
    document.body.appendChild(this.hdriPopup);

    this.hdriThumbnailer = new HdriThumbnailer({ sphereSize: 192, panoWidth: 640 });
    this.hdriBalls = [...this.hdriPopup.querySelectorAll('.hdri-ball[data-src]')];

    const close = () => this.closeHdriPopup();

    this.hdriPreview.addEventListener('click', () =>
      this.hdriPopup.hidden ? this.openHdriPopup() : this.closeHdriPopup()
    );
    document.addEventListener('pointerdown', (e) => {
      if (!this.hdriPopup.hidden && !this.hdriPopup.contains(e.target) && !this.hdriPreview.contains(e.target)) close();
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
    document.getElementById('right-panel-container').addEventListener('scroll', close);
    window.addEventListener('resize', close);

    this.hdriPopup.addEventListener('click', (e) => {
      const ball = e.target.closest('.hdri-ball[data-src]');
      if (!ball) return;
      close();
      this.selectHdriBall(ball);
    });
  }

  syncHdriUI() {
    const url = this.editor.renderer.hdriUrl ?? this.config.get('hdriPath');
    if (!url) return;
    const ball = this.hdriBalls.find((b) => b.dataset.src === url) ?? null;
    this.markHdriSelected(ball, url);
  }

  markHdriSelected(ball, url) {
    this.hdriBalls.forEach((b) => {
      const on = b === ball;
      b.classList.toggle('selected', on);
      b.setAttribute('aria-selected', on);
    });

    const title = ball?.title ?? url.split('/').pop().replace(/\.(hdr|exr)$/i, '');
    this.hdriPreview.title = this.hdriPreviewImg.alt = title;

    this._hdriPreviewUrl = url;
    this.hdriThumbnailer.render(url)
      .then(({ sphere, panorama }) => {
        if (ball) ball.querySelector('img').src = sphere;
        if (this._hdriPreviewUrl === url) this.hdriPreviewImg.src = panorama;
      })
      .catch((err) => console.error('HDRI thumbnail failed:', url, err));
  }

  selectHdriBall(ball) {
    const url = ball.dataset.src;
    this.markHdriSelected(ball, url);
    this.config.set('hdriPath', url);
    this.editor.renderer.loadHDRI(url);
  }

  loadHdriThumbnails() {
    if (this._hdriThumbsRequested) return;
    this._hdriThumbsRequested = true;

    const jobs = this.hdriBalls.map((ball) =>
      this.hdriThumbnailer.render(ball.dataset.src).then(({ sphere }) => {
        ball.querySelector('img').src = sphere;
      })
    );
    Promise.allSettled(jobs).then(() => this.hdriThumbnailer.dispose());
  }
}