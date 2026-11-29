import * as THREE from 'three';
import { AutoUVUnwrap } from '../uv/AutoUVUnwrap.js';
import { ProjectionPainter } from './ProjectionPainter.js';
import { PaintStrokeCommand } from '../commands/PaintStrokeCommand.js';
import { SwitchPaintMapCommand } from '../commands/SwitchPaintMapCommand.js';
import { SetUVsCommand } from '../commands/SetUVsCommand.js';
import { GPUDepthReader } from '../utils/GPUDepthReader.js';
import { PaintTool } from './PaintTool.js';
import { EraseTool } from './EraseTool.js';
import { FillTool } from './FillTool.js';
import { TileRecorder } from './PaintTiles.js';

const COLOR_TYPE_BY_MAP = {
  map: 'rgb',
  metalnessMap: 'grayscale',
  roughnessMap: 'grayscale',
  normalMap: 'rgb',
};

const DEFAULT_BRUSH_COLOR_BY_MAP = {
  map: '#0099ff',
  metalnessMap: '#ffffff',
  roughnessMap: '#ffffff',
  normalMap: '#8080ff',
};

export class TexturePainter {
  constructor(editor) {
    this.editor = editor;
    this.signals = editor.signals;

    this.object = null;
    this.isActive = false;
    this.isPainting = false;
    this.lastHit = null;

    this.tools = {
      paint: new PaintTool(),
      erase: new EraseTool(() => this.baseImageData),
      fill: new FillTool(),
    };
    this.tool = this.tools.paint;
    
    this.paintMap = 'map';
    this.originalMaterial = null;
    this.previewMaterial = null;

    // Brush
    this.color = DEFAULT_BRUSH_COLOR_BY_MAP.map;
    this._brushColors = {};
    this.size = 20;
    this.opacity = 1.0;
    this.hardness = 0.8;

    this.texture = null;
    this.projectionPainter = null;
    this._resolution = 1024;

    this._preparedBake = null;

    this._strokeRecorder = null;
    this._strokeTouched = false;
    this._activeTouchPointers = new Set();
    this._pendingTouchId = null;

    this._raycaster = new THREE.Raycaster();
    this._domElement = editor.renderer.renderer.domElement;

    this.depthReader = new GPUDepthReader(
      editor.renderer.renderer, 
      window.innerWidth, 
      window.innerHeight
    );

    this.brushCursor = document.createElement('div');

    Object.assign(this.brushCursor.style, {
      position: 'absolute',
      border: '1px solid white',
      outline: '1px solid black',
      outlineOffset: '-2px',
      borderRadius: '50%',
      pointerEvents: 'none',
      boxSizing: 'border-box',
      transform: 'translate(-50%, -50%)',
      display: 'none',
      zIndex: 1000,
    });

    this._domElement.parentElement.appendChild(this.brushCursor);

    this._onPointerDown = this._onPointerDown.bind(this);
    this._onPointerMove = this._onPointerMove.bind(this);
    this._onPointerUp = this._onPointerUp.bind(this);

    this._onPointerEnter = this._onPointerEnter.bind(this);
    this._onPointerLeave = this._onPointerLeave.bind(this);

    this._initBrushControls();
    this._initPaintMapControl();
    this.setupListeners();
  }

  async attach(object) {
    this._domElement.style.cursor = 'none';
    this.brushCursor.style.display = 'block';
    this.setSize(this.size);

    if (this.object !== object) {
      this._disposeAllMaps();
      this.projectionPainter = null;
    }

    this.object = object;
    this.isActive = false;

    this.originalMaterial = object.material || new THREE.MeshStandardMaterial();
    this.previewMaterial = new THREE.MeshStandardMaterial({
      metalness: 0.2,
      roughness: 0.2,
    });

    const bakeMesh = this._createBakeMesh(object);

    this._maps = {};
    this._switchPaintMap(this.paintMap);

    if (!this.projectionPainter) {
      this.projectionPainter = new ProjectionPainter();
    }
    this.projectionPainter.attach(object, this.paintCanvas, bakeMesh);

    this._showPreviewMaterial();
    this._bindEvents();
    this.isActive = true;
    
    if (this._prevHighlightVisible === undefined) {
      this._prevHighlightVisible = this.editor.selection.highlightVisible;
    }
    this.editor.selection.setHighlightVisible(false);

    this.signals.shadingModeChanged.dispatch('material');
  }

  detach() {
    if (!this.isActive && !this.isPainting) return;
    this._unbindEvents();

    this.isActive = false;
    this.isPainting = false;
    this.lastHit = null;
    this._activeTouchPointers.clear();

    if (this.object && this.originalMaterial) {
      this.object.material = this.originalMaterial;
    }

    this._disposeAllMaps();
    if (this.previewMaterial) {
      this.previewMaterial.dispose();
      this.previewMaterial = null;
    }

    this.object = null;
    this.originalMaterial = null;
    this.previewMaterial = null;

    this._domElement.style.cursor = '';
    this.brushCursor.style.display = 'none';

    this.editor.selection.setHighlightVisible(this._prevHighlightVisible ?? true);
    this._prevHighlightVisible = undefined;
  }

  setupListeners() {
    this.signals.setPaintTool.add((name) => {
      this.setTool(name);
    });
  }

  setTool(name) {
    if (!this.tools[name]) return;

    this.tool = this.tools[name];

    const isFill = name === 'fill';
    
    if (isFill) {
      this._domElement.style.cursor = 'crosshair';
      this.brushCursor.style.display = 'none';
    } else {
      this._domElement.style.cursor = 'none';
      this.brushCursor.style.display = 'block';
    }

    this._syncBrushControlsUI();
  }

  _createMapEntry(mapKey) {
    const existingMap = this.originalMaterial?.[mapKey];
    const existingImage = existingMap?.image;

    const resolution = existingImage
      ? Math.min(Math.max(existingImage.width, existingImage.height), 2048)
      : this._resolution;

    const baseCanvas = document.createElement('canvas');
    baseCanvas.width = baseCanvas.height = resolution;
    const baseCtx = baseCanvas.getContext('2d', { willReadFrequently: true });
    baseCtx.fillStyle = this._defaultFillColor(mapKey);
    baseCtx.fillRect(0, 0, resolution, resolution);
    const baseImageData = baseCtx.getImageData(0, 0, resolution, resolution);

    const paintCanvas = document.createElement('canvas');
    paintCanvas.width = paintCanvas.height = resolution;
    const paintCtx = paintCanvas.getContext('2d', { willReadFrequently: true });
    paintCtx.drawImage(baseCanvas, 0, 0);
    if (existingImage) paintCtx.drawImage(existingImage, 0, 0, resolution, resolution);

    const texture = new THREE.CanvasTexture(paintCanvas);
    texture.colorSpace = mapKey === 'map' ? THREE.SRGBColorSpace : THREE.NoColorSpace;

    return { resolution, baseCanvas, baseCtx, baseImageData, paintCanvas, paintCtx, texture };
  }

  _defaultFillColor(mapKey) {
    switch (mapKey) {
      case 'map': return '#dcdcdc';
      case 'metalnessMap': return '#000000';
      case 'roughnessMap': return '#808080';
      case 'normalMap': return '#8080ff';
      default: return '#dcdcdc';
    }
  }

  _defaultBrushColor(mapKey) {
    return DEFAULT_BRUSH_COLOR_BY_MAP[mapKey] ?? DEFAULT_BRUSH_COLOR_BY_MAP.map;
  }

  _switchPaintMap(mapKey) {
    // Each map keeps its own brush color (e.g. grayscale for metalness/roughness)
    this.color = this._brushColors[mapKey] ?? this._defaultBrushColor(mapKey);

    if (!this.object) return;

    let entry = this._maps[mapKey];
    if (!entry) {
      entry = this._createMapEntry(mapKey);
      this._maps[mapKey] = entry;
    }

    this.baseCanvas = entry.baseCanvas;
    this.baseCtx = entry.baseCtx;
    this.baseImageData = entry.baseImageData;
    this.paintCanvas = entry.paintCanvas;
    this.paintCtx = entry.paintCtx;
    this.texture = entry.texture;
    this._resolution = entry.resolution;

    if (this.originalMaterial) {
      this.originalMaterial[mapKey] = entry.texture;
      this.originalMaterial.needsUpdate = true;
    }

    this._showPreviewMaterial();
    this.projectionPainter?.setPaintCanvas(this.paintCanvas);

    this._syncBrushControlsUI();
  }

  _showPreviewMaterial() {
    if (!this.object || !this.texture) return;

    this.previewMaterial.map = this.texture;
    this.previewMaterial.side = this.originalMaterial?.side ?? THREE.FrontSide;
    this.previewMaterial.needsUpdate = true;

    this.object.material = this.previewMaterial;
  }

  getMapKey(type) {
    const mapTypes = {
      baseColor: 'map',
      metalness: 'metalnessMap',
      roughness: 'roughnessMap',
      normal: 'normalMap',
    };

    return mapTypes[type] ?? 'map';
  }

  getPaintType(mapKey) {
    const mapTypes = {
      map: 'baseColor',
      metalnessMap: 'metalness',
      roughnessMap: 'roughness',
      normalMap: 'normal',
    };

    return mapTypes[mapKey] ?? 'baseColor';
  }

  setPaintMap(mapKey) {
    if (mapKey === this.paintMap && this.texture) return;

    this.paintMap = mapKey;

    const type = this.getPaintType(mapKey);

    const select = document.getElementById('paint-map-select');
    if (select && select.value !== type) {
      select.value = type;
    }

    this._switchPaintMap(mapKey);
  }

  _restoreOriginalMaterial() {
    if (!this.isActive || !this.object || !this.originalMaterial) return false;

    this.object.material = this.originalMaterial;
    return true;
  }

  _restorePreviewMaterial() {
    if (!this.isActive || !this.object || !this.previewMaterial) return;

    this.object.material = this.previewMaterial;
  }

  _updateBrushCursor(event) {
    const rect = this._domElement.getBoundingClientRect();

    this.brushCursor.style.left = `${event.clientX - rect.left}px`;
    this.brushCursor.style.top = `${event.clientY - rect.top}px`;
    this.brushCursor.style.width = `${this.size * 2}px`;
    this.brushCursor.style.height = `${this.size * 2}px`;
  }

  async preparePaint(object) {
    const meshData = object.userData.meshData;
    this._preparedBake = null;

    const result = { uvChange: null };

    if (AutoUVUnwrap.hasUVs(meshData)) return result;

    const oldUVs = SetUVsCommand.capture(meshData.uvs);
    let newUVs = null;
    let bakeGeometry = null;

    try {
      const { output, inputMesh } = await AutoUVUnwrap.unwrap(meshData);

      if (output?.positions?.length && output.indices?.length) {
        newUVs = SetUVsCommand.capture(meshData.uvs);
        bakeGeometry = AutoUVUnwrap._buildOutputGeometry(output, inputMesh);
      }
    } finally {
      TexturePainter._applyUVSnapshot(meshData, oldUVs);
    }

    if (!newUVs) {
      throw new Error(`UV unwrap failed for "${object.name}".`);
    }

    result.uvChange = { newUVs, oldUVs };
    this._preparedBake = { object, geometry: bakeGeometry };
    return result;
  }

  clearPrepared() {
    this._preparedBake = null;
  }

  static _applyUVSnapshot(meshData, snapshot) {
    meshData.uvs.clear();
    for (const [faceId, corners] of snapshot) meshData.uvs.set(faceId, corners);
  }

  _createBakeMesh(object) {
    const meshData = object.userData.meshData;

    const prepared = this._preparedBake?.object === object ? this._preparedBake.geometry : null;
    this._preparedBake = null;

    if (!prepared && !AutoUVUnwrap.hasUVs(meshData)) {
      throw new Error(`"${object.name}" has no UVs. Re-enter Texture Paint to unwrap it.`);
    }

    const bakeGeometry = prepared ?? object.geometry;

    this.editor.vertexEditor.setObject(object);
    this.editor.vertexEditor.updateGeometry();

    const bakeMesh = new THREE.Mesh(bakeGeometry);
    bakeMesh.matrixWorld.copy(object.matrixWorld);

    this.bakeMesh = bakeMesh;
    return bakeMesh;
  }

  restoreBaseSnapshot() {
    this.baseCanvas = document.createElement('canvas');
    this.baseCanvas.width = this._resolution;
    this.baseCanvas.height = this._resolution;
    this.baseCtx = this.baseCanvas.getContext('2d', { willReadFrequently: true });

    this.baseCtx.fillStyle = '#dcdcdc';
    this.baseCtx.fillRect(0, 0, this._resolution, this._resolution);

    this.baseImageData = this.baseCtx.getImageData(0, 0, this._resolution, this._resolution);
  }

  _initPaintCanvas(existingImage) {
    this.paintCanvas = document.createElement('canvas');
    this.paintCanvas.width = this._resolution;
    this.paintCanvas.height = this._resolution;
    this.paintCtx = this.paintCanvas.getContext('2d', { willReadFrequently: true });

    this.paintCtx.drawImage(this.baseCanvas, 0, 0);

    if (existingImage) {
      this.paintCtx.drawImage(existingImage, 0, 0, this._resolution, this._resolution);
    }
  }

  _initBrushControls() {
    this._brushEls = {
      color: document.getElementById('brush-color'),
      colorControl: document.getElementById('brush-color-control'),
      value: document.getElementById('brush-value'),
      valueControl: document.getElementById('brush-value-control'),
      valueDisplay: document.getElementById('brush-value-value'),
      size: document.getElementById('brush-size'),
      opacity: document.getElementById('brush-opacity'),
      hardness: document.getElementById('brush-hardness'),
      sizeValue: document.getElementById('brush-size-value'),
      opacityValue: document.getElementById('brush-opacity-value'),
      hardnessValue: document.getElementById('brush-hardness-value'),
    };

    const { color, value, valueDisplay, size, opacity, hardness, sizeValue, opacityValue, hardnessValue } = this._brushEls;

    color.addEventListener('input', (e) => {
      this.setColor(e.target.value);
    });

    value.addEventListener('input', (e) => {
      const frac = Number(e.target.value);
      this.setColor(this._grayHexFromFraction(frac));
      valueDisplay.textContent = frac.toFixed(2);
    });

    size.addEventListener('input', (e) => {
      const value = Number(e.target.value);
      this.setSize(value);
      sizeValue.textContent = value;
    });

    opacity.addEventListener('input', (e) => {
      const value = Number(e.target.value);
      this.setOpacity(value);
      opacityValue.textContent = value.toFixed(2);
    });

    hardness.addEventListener('input', (e) => {
      const value = Number(e.target.value);
      this.setHardness(value);
      hardnessValue.textContent = value.toFixed(2);
    });

    this._syncBrushControlsUI();
  }

  _initPaintMapControl() {
    const select = document.getElementById('paint-map-select');
    select?.addEventListener('change', (e) => {
      const type = e.target.value;
      const key = this.getMapKey(type);

      if (key === this.paintMap) return;
      
      this.editor.execute(new SwitchPaintMapCommand(this.editor, this.object, key, this.paintMap));
     });
  }

  _syncBrushControlsUI() {
    const {
      color, value, valueDisplay, colorControl, valueControl,
      size, opacity, hardness, sizeValue, opacityValue, hardnessValue,
    } = this._brushEls;

    const usesColor = this.tool.usesColor !== false;
    const isGrayscale = this._getColorType(this.paintMap) === 'grayscale';

    colorControl.classList.toggle('hidden', isGrayscale);
    valueControl.classList.toggle('hidden', !isGrayscale);

    if (isGrayscale) {
      value.disabled = !usesColor;
      valueControl.classList.toggle('is-disabled', !usesColor);
      const frac = this._grayFractionFromHex(this.color);
      value.value = frac;
      valueDisplay.textContent = frac.toFixed(2);
    } else {
      color.disabled = !usesColor;
      color.parentElement?.classList.toggle('is-disabled', !usesColor);
      color.value = this.color;
    }

    size.value = this.size;
    sizeValue.textContent = this.size;

    opacity.value = this.opacity;
    opacityValue.textContent = this.opacity.toFixed(2);

    hardness.value = this.hardness;
    hardnessValue.textContent = this.hardness.toFixed(2);
  }

  resetBrush() {
    this._brushColors = {};
    this.color = this._defaultBrushColor(this.paintMap);
    this.size = 20;
    this.opacity = 1.0;
    this.hardness = 0.8;

    this._syncBrushControlsUI();
  }

  _bindEvents() {
    this._domElement.addEventListener('pointerdown', this._onPointerDown);
    this._domElement.addEventListener('pointermove', this._onPointerMove);
    this._domElement.addEventListener('pointerup', this._onPointerUp);
    this._domElement.addEventListener('pointercancel', this._onPointerUp);

    this._domElement.addEventListener('pointerenter', this._onPointerEnter);
    this._domElement.addEventListener('pointerleave', this._onPointerLeave);
  }

  _unbindEvents() {
    this._domElement.removeEventListener('pointerdown', this._onPointerDown);
    this._domElement.removeEventListener('pointermove', this._onPointerMove);
    this._domElement.removeEventListener('pointerup', this._onPointerUp);
    this._domElement.removeEventListener('pointercancel', this._onPointerUp);

    this._domElement.removeEventListener('pointerenter', this._onPointerEnter);
    this._domElement.removeEventListener('pointerleave', this._onPointerLeave);
  }

  _getHit(event) {
    const rect = this._domElement.getBoundingClientRect();
    const sx = event.clientX - rect.left;
    const sy = event.clientY - rect.top;

    const ndc = new THREE.Vector2((sx / rect.width) * 2 - 1, -(sy / rect.height) * 2 + 1);
    const camera = this.editor.cameraManager.camera;
    this._raycaster.setFromCamera(ndc, camera);
    const hits = this._raycaster.intersectObject(this.object, false);
    if (!hits.length) return null;

    return {
      point: hits[0].point,
      normal: hits[0].face?.normal,
      screen: { x: sx, y: sy },
      rect: { width: rect.width, height: rect.height },
    };
  }

  _worldQueryRadius(hitPoint, camera, rect) {
    const ndc = hitPoint.clone().project(camera);
    const offsetNdc = new THREE.Vector3(ndc.x + (this.size / rect.width) * 2, ndc.y, ndc.z);
    const offsetWorld = offsetNdc.unproject(camera);
    return hitPoint.distanceTo(offsetWorld);
  }

  _onPointerDown(event) {
    if (event.button !== 0 || !this.isActive) return;
    event.stopPropagation();

    const isTouch = event.pointerType === 'touch';

    if (isTouch) {
      this._activeTouchPointers.add(event.pointerId);
      this._updateBrushCursor(event);

      let hit = this._getHit(event);
      if (hit) {
        this.signals.transformDragStarted.dispatch('paint');
      } else {
        this._setCursorVisible(false);
      }

      // Second finger arrived
      if (this._activeTouchPointers.size >= 2) {
        this._cancelTouchPaint();
        return;
      }

      this._pendingTouchId = event.pointerId;

      setTimeout(() => {
        if (this._pendingTouchId === event.pointerId && this._activeTouchPointers.size === 1) {
          this._startPainting(event, true);
        }
      }, 10);
      
      return;
    }

    this._startPainting(event, false);
  }

  _onPointerMove(event) {
    if (event.pointerType === 'touch' && this._activeTouchPointers.size >= 2) {
      return;
    }

    this._updateBrushCursor(event);

    if (!this.isPainting) return;
    event.stopPropagation();
    
    let hit = this._getHit(event);

    if (!hit && this.lastHit) {
      hit = this._getVirtualHit(event, this.lastHit);
    }

    if (!hit) {
      this.lastHit = null;
      return;
    }

    this._paintAt(hit, this.lastHit);
    
    this.lastHit = hit;
  }

  _onPointerUp(event) {
    if (event.pointerType === 'touch') {
      this._activeTouchPointers.delete(event.pointerId);

      // Force the paint to start if a quick tap ends before the delay
      if (this._pendingTouchId === event.pointerId) {
        this._startPainting(event, true);
        this._pendingTouchId = null;
      }
    }

    if (event.pointerType === 'touch' && this.isActive && this.tool.continuous !== false) {
      this._setCursorVisible(true);
    }

    try {
      this.isPainting = false;
      this.lastHit = null;
      this._domElement.releasePointerCapture(event.pointerId);

      if (this._strokeTouched && this._strokeRecorder) {
        const tiles = this._strokeRecorder.finish(this.projectionPainter.imageData.data);
        if (tiles.length) {
          const { width, height } = this.paintCanvas;
          this.editor.execute(new PaintStrokeCommand(this.editor, this.object, this.paintMap, tiles, width, height));
        }
      }
    } finally {
      this._strokeTouched = false;
      this.signals.transformDragEnded.dispatch('paint');
    }
  }

  _onPointerEnter() {
    if (!this.isActive) return;

    if (this.tool.continuous === false) {
      this._domElement.style.cursor = 'crosshair';
      this.brushCursor.style.display = 'none';
    } else {
      this._domElement.style.cursor = 'none';
      this.brushCursor.style.display = 'block';
    }
  }

  _onPointerLeave() {
    this._domElement.style.cursor = '';
    this.brushCursor.style.display = 'none';
  }

  _cancelTouchPaint() {
    if (this._strokeRecorder && this._strokeTouched) {
      const img = this.projectionPainter.imageData;
      this._strokeRecorder.revert(img.data);
      this.paintCtx.putImageData(img, 0, 0);
      this.texture.needsUpdate = true;
    }
    this._strokeRecorder = null;
    this.isPainting = false;
    this.lastHit = null;
    this._strokeTouched = false;
    this._pendingTouchId = null;
    this.signals.transformDragEnded.dispatch('paint');

    this._setCursorVisible(false);
  }

  _startPainting(event, isTouch) {
    event.stopPropagation();

    // Handle non-continuous tools (like Fill)
    if (this.tool.continuous === false) {
      const hit = this._getHit(event);
      if (!hit) return;
      this._runFill(event);
      return;
    }

    const hit = this._getHit(event);
    if (!hit) {
      if (isTouch) { 
        this._setCursorVisible(false);
        return;
      }
    }

    this.signals.transformDragStarted.dispatch('paint');
    this._setCursorVisible(true);

    this.isPainting = true;
    this._domElement.setPointerCapture(event.pointerId);

    const camera = this.editor.cameraManager.camera;
    const scene = this.editor.sceneManager.mainScene;
    this.depthReader.updateDepthBuffer(scene, camera);

    this._strokeRecorder = new TileRecorder(this.paintCanvas.width, this.paintCanvas.height);
    this._strokeTouched = false;

    this.lastHit = hit;
    if (hit) this._paintAt(hit, null);
  }

  _paintAt(hit, prevHit) {
    const camera = this.editor.cameraManager.camera;
    const viewDir = camera.getWorldDirection(new THREE.Vector3());
    const worldQueryRadius = this._worldQueryRadius(hit.point, camera, hit.rect);

    const paintContext = {
      stroke: {
        current: hit,
        previous: prevHit,
      },
      brush: {
        radius: this.size,
        color: this.color,
        opacity: this.opacity,
        hardness: this.hardness,
      },
      tool: this.tool,
      projection: {
        camera,
        viewDir,
        depthReader: this.depthReader,
        worldQueryRadius,
      },
      recorder: this._strokeRecorder,
    };

    const touched = this.projectionPainter.paintDab(paintContext);
    this._strokeTouched = this._strokeTouched || touched;

    if (touched) {
      this.texture.needsUpdate = true;
    }
  }

  setColor(hex) {
    this.color = hex;
    this._brushColors[this.paintMap] = hex;
  }
  setSize(px) { 
    this.size = Math.max(1, px);

    this.brushCursor.style.width = `${this.size * 2}px`;
    this.brushCursor.style.height = `${this.size * 2}px`;
  }
  setOpacity(v) { this.opacity = Math.max(0, Math.min(1, v)); }
  setHardness(v) { this.hardness = Math.max(0, Math.min(1, v)); }

  toBlob(type = 'image/png') {
    return new Promise(resolve => this.paintCanvas.toBlob(resolve, type));
  }

  _runFill(event) {
    const hit = this._getHit(event);
    if (!hit) return;

    const coord = this.projectionPainter.hitToCanvasCoord(hit.point);
    if (!coord || coord.islandId === undefined) return;

    const img = this.projectionPainter.imageData;
    const { width, height } = img;
    const before = new ImageData(new Uint8ClampedArray(img.data), width, height);

    const rgba = [...this.tool._hexToRGB(this.color), Math.round(this.opacity * 255)];
    const islandMaskData = this.projectionPainter.generateIslandMask(coord.islandId, width, height);

    if (!this.tool.fill(img, coord, rgba, islandMaskData, this.hardness * 0.3)) return;

    const tiles = TileRecorder.diff(before, img);
    if (!tiles.length) return;

    this.editor.execute(new PaintStrokeCommand(this.editor, this.object, this.paintMap, tiles, width, height));
  }

  _getVirtualHit(event, lastHit) {
    const rect = this._domElement.getBoundingClientRect();
    const sx = event.clientX - rect.left;
    const sy = event.clientY - rect.top;
    const ndc = new THREE.Vector2((sx / rect.width) * 2 - 1, -(sy / rect.height) * 2 + 1);
    
    const camera = this.editor.cameraManager.camera;
    this._raycaster.setFromCamera(ndc, camera);

    // Create a virtual plane at the last hit point, facing directly at the camera
    const planeNormal = camera.getWorldDirection(new THREE.Vector3()).negate();
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(planeNormal, lastHit.point);
    const target = new THREE.Vector3();

    // Intersect the mouse ray with this invisible plane
    if (this._raycaster.ray.intersectPlane(plane, target)) {
      return {
        point: target,
        normal: lastHit.normal,
        screen: { x: sx, y: sy },
        rect: { width: rect.width, height: rect.height },
      };
    }
    
    return null;
  }

  _disposeAllMaps() {
    if (this._maps) {
      for (const key in this._maps) {
        if (this._maps[key]?.texture) {
          this._maps[key].texture.dispose();
        }
      }
      this._maps = {};
    }
    
    this.texture = null;
    this.paintCanvas = null;
    this.baseCanvas = null;
    this.baseCtx = null;
    this.paintCtx = null;
    this.baseImageData = null;
  }

  _getColorType(mapKey) {
    return COLOR_TYPE_BY_MAP[mapKey] ?? 'rgb';
  }

  _grayHexFromFraction(frac) {
    const v = Math.round(frac * 255);
    const hex = v.toString(16).padStart(2, '0');
    return `#${hex}${hex}${hex}`;
  }

  _grayFractionFromHex(hex) {
    const r = parseInt(hex.slice(1, 3), 16) || 0;
    const g = parseInt(hex.slice(3, 5), 16) || 0;
    const b = parseInt(hex.slice(5, 7), 16) || 0;
    const luminance = 0.299 * r + 0.587 * g + 0.114 * b;
    return luminance / 255;
  }

  _setCursorVisible(visible) {
    if (!this.isActive) return;
    if (this.tool.continuous === false) {
      this.brushCursor.style.display = 'none';
      return;
    }
    this.brushCursor.style.display = visible ? 'block' : 'none';
  }

  toJSON() {
    return {
      color: this.color,
      size: this.size,
      opacity: this.opacity,
      hardness: this.hardness,
    };
  }

  fromJSON(json) {
    if (!json) return;

    if (json.color !== undefined) this.setColor(json.color);
    if (json.size !== undefined) this.setSize(json.size);
    if (json.opacity !== undefined) this.setOpacity(json.opacity);
    if (json.hardness !== undefined) this.setHardness(json.hardness);

    this._syncBrushControlsUI();
  }
}