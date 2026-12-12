import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';

const MATCAP_URL = 'assets/textures/matcaps/040full.jpg';
const MATCAP_COLOR = 0xcccccc;
const XRAY_OPACITY = 0.4;

// Every vertex of a skipped draw is moved outside the clip volume, so the GPU
// culls the whole draw before rasterising: one override material can then serve
// a pass that must only draw opaque surfaces, or only see-through ones.
const SKIP_VERTEX_PARS = 'uniform bool oitSkip;\n';
const SKIP_VERTEX = 'if ( oitSkip ) gl_Position = vec4( 2.0, 2.0, 2.0, 1.0 );\n';

// Weighted Blended OIT (McGuire & Bavoil 2013), written in a single pass to two
// attachments. WebGL2 blends every attachment with the same function (ONE, ONE),
// so revealage, the product of (1 - alpha), is accumulated as a sum of
// -log(1 - alpha) and recovered with exp() in the composite.
const ACCUM_FRAGMENT_PARS = 'layout( location = 1 ) out highp vec4 oitRevealage;\n';
const ACCUM_FRAGMENT = `
  {
    float oitAlpha = clamp( gl_FragColor.a, 0.0, 0.999 );
    float oitWeight = clamp(
      pow( min( 1.0, oitAlpha * 10.0 ) + 0.01, 3.0 ) * 1e8 * pow( 1.0 - gl_FragCoord.z * 0.9, 3.0 ),
      1e-2, 3e3
    );
    gl_FragColor = vec4( gl_FragColor.rgb * oitAlpha, oitAlpha ) * oitWeight;
    oitRevealage = vec4( - log( 1.0 - oitAlpha ) );
  }
`;

const NORMAL_COLOR_FRAGMENT = `
  {
    vec2 oitShade = normalize( normal ).xy * 0.5 + 0.75;
    gl_FragColor.rgb = gl_FrontFacing
      ? vec3( 0.0, oitShade )
      : vec3( 1.0, 0.0, 1.0 ) * ( ( oitShade.x + oitShade.y ) * 0.5 + 0.25 );
  }
`;

const DEPTH_VERTEX = `
#include <common>
#include <batching_pars_vertex>
#include <clipping_planes_pars_vertex>
${SKIP_VERTEX_PARS}
void main() {
  #include <batching_vertex>
  #include <begin_vertex>
  #include <project_vertex>
  #include <clipping_planes_vertex>
  ${SKIP_VERTEX}
}`;

const DEPTH_FRAGMENT = `
#include <clipping_planes_pars_fragment>
void main() {
  #include <clipping_planes_fragment>
  gl_FragColor = vec4( 1.0 );
}`;

const COMPOSITE_VERTEX = `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4( position.xy, 0.0, 1.0 );
}`;

const COMPOSITE_FRAGMENT = `
uniform sampler2D tAccum;
uniform sampler2D tRevealage;
varying vec2 vUv;
void main() {
  float revealage = exp( - texture2D( tRevealage, vUv ).r );
  if ( revealage > 0.9999 ) discard;

  vec4 accum = texture2D( tAccum, vUv );
  vec3 color = accum.rgb / max( accum.a, 1e-5 );
  if ( any( isinf( accum ) ) ) color = vec3( 1.0 ); // half-float overflow

  gl_FragColor = vec4( color, 1.0 - revealage );

  #ifdef OIT_OUTPUT_TRANSFORM
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  #endif
}`;

const _clearColor = new THREE.Color();
const _size = new THREE.Vector2();

function injectAtEnd(shader, code) {
  return shader.replace(/\}\s*$/, `${code}}\n`);
}

// onBeforeCompile of the accumulation copies made of scene materials in
// material shading. One shared function keeps one program cache key per variant.
function injectAccumOutput(shader) {
  shader.fragmentShader = ACCUM_FRAGMENT_PARS + injectAtEnd(shader.fragmentShader, ACCUM_FRAGMENT);
}

function applyAccumState(material) {
  material.visible = true;
  material.transparent = true;
  material.blending = THREE.CustomBlending;
  material.blendEquation = THREE.AddEquation;
  material.blendSrc = THREE.OneFactor;
  material.blendDst = THREE.OneFactor;
  material.blendEquationAlpha = null;
  material.blendSrcAlpha = null;
  material.blendDstAlpha = null;
  material.premultipliedAlpha = false;
  material.alphaToCoverage = false;
  material.colorWrite = true;
  material.depthWrite = false;
  material.forceSinglePass = true;
}

function setUniform(material, name, value) {
  const uniform = material.uniforms[name];
  if (uniform.value !== value) {
    uniform.value = value;
    material.uniformsNeedUpdate = true;
  }
}

/**
 * Offscreen accumulation target and composite for Weighted Blended OIT.
 * Attachment 0 holds sum(color * alpha * w) and sum(alpha * w); attachment 1
 * holds sum(-log(1 - alpha)), so a single clear to zero resets both.
 */
class WeightedBlendedOIT {
  constructor() {
    this.target = null;

    this.compositeMaterial = new THREE.ShaderMaterial({
      name: 'WeightedBlendedOITComposite',
      uniforms: {
        tAccum: { value: null },
        tRevealage: { value: null },
      },
      vertexShader: COMPOSITE_VERTEX,
      fragmentShader: COMPOSITE_FRAGMENT,
      transparent: true,
      blending: THREE.NormalBlending,
      depthTest: false,
      depthWrite: false,
    });

    this.quad = new FullScreenQuad(this.compositeMaterial);
  }

  isSupported(renderer) {
    const extensions = renderer.extensions;
    return extensions.has('EXT_color_buffer_float') || extensions.has('EXT_color_buffer_half_float');
  }

  // Lit shaders hand over linear colour and leave tone mapping and the output
  // colour space to the composite; the normal shader writes display values as is.
  setOutputTransform(enabled) {
    const material = this.compositeMaterial;
    if (!!material.defines.OIT_OUTPUT_TRANSFORM === enabled) return;

    if (enabled) {
      material.defines.OIT_OUTPUT_TRANSFORM = '';
    } else {
      delete material.defines.OIT_OUTPUT_TRANSFORM;
    }
    material.toneMapped = enabled;
    material.needsUpdate = true;
  }

  bind(renderer, output) {
    if (output) {
      _size.set(output.width, output.height);
    } else {
      renderer.getDrawingBufferSize(_size);
    }

    const width = Math.max(1, _size.x);
    const height = Math.max(1, _size.y);

    if (!this.target) {
      const antialias = renderer.getContext().getContextAttributes()?.antialias;

      this.target = new THREE.WebGLRenderTarget(width, height, {
        count: 2,
        type: THREE.HalfFloatType,
        format: THREE.RGBAFormat,
        minFilter: THREE.NearestFilter,
        magFilter: THREE.NearestFilter,
        depthBuffer: true,
        samples: antialias ? 4 : 0,
      });

      this.compositeMaterial.uniforms.tAccum.value = this.target.textures[0];
      this.compositeMaterial.uniforms.tRevealage.value = this.target.textures[1];
    } else if (this.target.width !== width || this.target.height !== height) {
      this.target.setSize(width, height);
    }

    renderer.getClearColor(_clearColor);
    const clearAlpha = renderer.getClearAlpha();

    renderer.setRenderTarget(this.target);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, true, false);

    renderer.setClearColor(_clearColor, clearAlpha);
  }

  composite(renderer, output) {
    renderer.setRenderTarget(output);
    this.quad.render(renderer);
  }

  dispose() {
    this.target?.dispose();
    this.target = null;
    this.compositeMaterial.dispose();
    this.quad.dispose();
  }
}

export class ViewportShading {
  constructor(editor, scene) {
    this.editor = editor;
    this.scene = scene;

    this.mode = 'material';
    this.xray = false;

    this._matcapTexture = new THREE.TextureLoader().load(MATCAP_URL);

    // { base, accum? } override materials for solid, normal and wireframe.
    this._materials = null;
    // Opaque depth for the WBOIT passes, shared by every mode.
    this._depthMaterial = this._createDepthMaterial();
    // 'opaque' | 'depth' | 'accum' while render() is drawing through WBOIT.
    this._pass = null;
    this._oit = new WeightedBlendedOIT();

    // Per-frame sort of the scene's materials for the WBOIT passes.
    this._draws = {
      untouched: new Set(),   // allowOverride === false (image refs): drawn as usual, outside OIT
      opaque: new Set(),      // material shading: opaque scene materials
      seeThrough: new Set(),  // material shading: see-through scene materials
      objects: [],            // material shading: objects using a see-through material
    };
    this._hidden = [];
    this._swapped = [];

    // Material shading: scene material -> { clone, version, frame } drawn in the accumulation pass.
    this._accumClones = new Map();
    this._frame = 0;

    this._setupListeners(editor.signals);
  }

  _setupListeners(signals) {
    signals.viewportShadingChanged.add((mode) => this.setMode(mode, this.xray));
    signals.viewportXRayChanged.add((xray) => this.setMode(this.mode, xray));

    signals.hdriEnvironmentLoaded.add((envMap) => {
      if (this.mode === 'material') {
        this.scene.environment = envMap;
      }
    });
  }

  setMode(mode, xray = this.xray) {
    this.mode = mode;
    this.xray = xray;

    if (mode === 'material') {
      this._updateEnvironment();
    }

    this._disposeMaterials();
    this._materials = this._createMaterials(mode);
    this.scene.overrideMaterial = this._materials?.base ?? null;
  }

  /**
   * Draws the scene. In material, solid and normal shading, see-through
   * surfaces are resolved with Weighted Blended OIT, so overlapping transparent
   * meshes blend the same whatever their draw order. Wireframe renders as usual.
   */
  render(renderer, camera) {
    this._frame++;

    const ownMaterials = this.mode === 'material';
    const usesOIT = ownMaterials || !!this._materials?.accum;

    if (!usesOIT || !this._collectDraws() || !this._oit.isSupported(renderer)) {
      renderer.render(this.scene, camera);
      this._pruneAccumClones();
      return;
    }

    const scene = this.scene;
    const draws = this._draws;
    const output = renderer.getRenderTarget();
    const background = scene.background;
    const overrideMaterial = scene.overrideMaterial;
    const shadowAutoUpdate = renderer.shadowMap.autoUpdate;

    try {
      // 1. Opaque surfaces into the output. See-through draws are culled by the
      //    override material, or hidden when objects draw their own materials.
      this._pass = 'opaque';
      if (ownMaterials) this._hide(draws.seeThrough);
      renderer.render(scene, camera);
      this._showHidden();

      // The next passes draw offscreen: a colour background would clear the
      // target, and shadow maps were already updated by the first pass.
      scene.background = null;
      renderer.shadowMap.autoUpdate = false;
      this._oit.bind(renderer, output);

      // 2. Opaque depth, so see-through fragments behind opaque ones are rejected.
      this._pass = 'depth';
      this._hide(draws.untouched);
      scene.overrideMaterial = this._depthMaterial;
      renderer.render(scene, camera);

      // 3. See-through surfaces accumulate in any order (no depth writes).
      this._pass = 'accum';
      if (ownMaterials) {
        this._hide(draws.opaque);
        this._swapToAccumClones();
        scene.overrideMaterial = null;
      } else {
        scene.overrideMaterial = this._materials.accum;
      }
      renderer.render(scene, camera);

      // 4. Resolve the weighted average over the opaque image.
      this._oit.composite(renderer, output);
    } finally {
      this._pass = null;
      this._restoreSwapped();
      this._showHidden();
      scene.overrideMaterial = overrideMaterial;
      scene.background = background;
      renderer.shadowMap.autoUpdate = shadowAutoUpdate;
      renderer.setRenderTarget(output);
    }

    this._pruneAccumClones();
  }

  dispose() {
    this._disposeMaterials();
    this._depthMaterial.dispose();
    for (const { clone } of this._accumClones.values()) clone.dispose();
    this._accumClones.clear();
    this._oit.dispose();
    this._matcapTexture.dispose();
  }

  _updateEnvironment() {
    const renderer = this.editor.renderer;

    if (!this.editor.config.get('hdri')) {
      this.scene.environment = null;
    } else if (renderer?.environment) {
      this.scene.environment = renderer.environment;
    } else {
      this.scene.environment = null;
      renderer?.loadHDRI();
    }
  }

  _createMaterials(mode) {
    switch (mode) {
      case 'material':
        this._oit.setOutputTransform(true);
        return null;

      case 'solid':
        this._oit.setOutputTransform(true);
        return this._createShadedMaterials(THREE.ShaderLib.matcap, 'ViewportSolid', (material) => {
          material.matcap = this._matcapTexture;
          material.uniforms.matcap.value = this._matcapTexture;
          material.uniforms.diffuse.value.set(MATCAP_COLOR);
        });

      case 'normal':
        this._oit.setOutputTransform(false);
        return this._createShadedMaterials(
          THREE.ShaderLib.normal,
          'ViewportNormal',
          null,
          injectAtEnd(THREE.ShaderLib.normal.fragmentShader, NORMAL_COLOR_FRAGMENT),
        );

      case 'wireframe':
        return { base: new THREE.MeshBasicMaterial({ color: 0x000000, wireframe: true }) };

      default:
        return null;
    }
  }

  _createShadedMaterials(shader, name, setup, fragmentShader = shader.fragmentShader) {
    const create = (parameters) => {
      const material = new THREE.ShaderMaterial({
        name,
        uniforms: THREE.UniformsUtils.clone(shader.uniforms),
        vertexShader: SKIP_VERTEX_PARS + injectAtEnd(shader.vertexShader, SKIP_VERTEX),
        fragmentShader,
        side: THREE.DoubleSide,
        transparent: true,
        clipping: true,
        ...parameters,
      });
      material.uniforms.oitSkip = { value: false };
      setup?.(material);
      return material;
    };

    const base = create();

    const accum = create({
      name: `${name}OITAccum`,
      fragmentShader: ACCUM_FRAGMENT_PARS + injectAtEnd(fragmentShader, ACCUM_FRAGMENT),
      depthWrite: false,
      forceSinglePass: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
    });

    // True once a two-pass draw has left the base program compiled as FrontSide.
    let sideDirty = false;

    base.onBeforeRender = (renderer, scene, camera, geometry, object, group) => {
      const source = this._getShadingSource(object, this._getDrawnMaterial(object, group));
      const opacity = this._getOpacity(source);
      const seeThrough = opacity < 1;

      setUniform(base, 'opacity', opacity);
      setUniform(base, 'oitSkip', this._pass === 'opaque' && seeThrough);

      // Outside render() (direct renderer.render calls, e.g. captures) there is
      // no OIT, so see-through surfaces fall back to plain sorted blending. They
      // must never write depth: three sorts transparent objects by origin, not
      // per pixel, so the part of one overlapping mesh behind another would fail
      // the depth test and disappear as the camera orbits.
      const blended = seeThrough && this._pass === null;

      base.depthTest = source?.depthTest ?? true;
      base.depthWrite = blended ? false : (source?.depthWrite ?? true);

      // Blended: let three draw back faces, then front faces. Otherwise one
      // double-sided pass.
      base.forceSinglePass = !blended;

      if (blended) {
        sideDirty = true;
      } else if (sideDirty) {
        base.needsUpdate = true; // recompile the DoubleSide program variant (cached)
        sideDirty = false;
      }
    };

    accum.onBeforeRender = (renderer, scene, camera, geometry, object, group) => {
      const source = this._getShadingSource(object, this._getDrawnMaterial(object, group));
      const opacity = this._getOpacity(source);

      setUniform(accum, 'opacity', opacity);
      setUniform(accum, 'oitSkip', opacity >= 1);
      accum.depthTest = source?.depthTest ?? true;
    };

    return { base, accum };
  }

  _createDepthMaterial() {
    const depth = new THREE.ShaderMaterial({
      name: 'ViewportOITDepth',
      uniforms: { oitSkip: { value: false } },
      vertexShader: DEPTH_VERTEX,
      fragmentShader: DEPTH_FRAGMENT,
      side: THREE.DoubleSide,
      colorWrite: false,
      clipping: true,
    });

    depth.onBeforeRender = (renderer, scene, camera, geometry, object, group) => {
      const material = this._getDrawnMaterial(object, group);
      const source = this.mode === 'material' ? material : this._getShadingSource(object, material);

      setUniform(depth, 'oitSkip', this._isSeeThrough(object, material));
      depth.depthTest = source?.depthTest ?? true;
      depth.depthWrite = source?.depthWrite ?? true;
    };

    return depth;
  }

  _disposeMaterials() {
    if (!this._materials) return;

    for (const material of Object.values(this._materials)) {
      material.dispose();
    }
    this._materials = null;
  }

  // Sorts this frame's scene materials for the passes; returns whether any
  // surface is see-through (otherwise a plain render is enough).
  _collectDraws() {
    const draws = this._draws;
    draws.untouched.clear();
    draws.opaque.clear();
    draws.seeThrough.clear();
    draws.objects.length = 0;

    const ownMaterials = this.mode === 'material';
    let found = false;

    this.scene.traverseVisible((object) => {
      const material = object.material;
      if (!material || !(object.isMesh || object.isLine || object.isPoints)) return;

      let objectSeeThrough = false;

      for (const slot of Array.isArray(material) ? material : [material]) {
        if (!slot) continue;

        if (slot.allowOverride === false) {
          draws.untouched.add(slot);
          continue;
        }

        const seeThrough = this._isSeeThrough(object, slot);
        if (seeThrough) found = objectSeeThrough = true;
        if (ownMaterials) (seeThrough ? draws.seeThrough : draws.opaque).add(slot);
      }

      if (ownMaterials && objectSeeThrough) draws.objects.push(object);
    });

    return found;
  }

  _hide(materials) {
    for (const material of materials) {
      if (!material.visible) continue;
      material.visible = false;
      this._hidden.push(material);
    }
  }

  _showHidden() {
    for (const material of this._hidden) material.visible = true;
    this._hidden.length = 0;
  }

  _swapToAccumClones() {
    const draws = this._draws;

    for (const object of draws.objects) {
      const material = object.material;
      this._swapped.push(object, material);

      object.material = Array.isArray(material)
        ? material.map((slot) => (draws.seeThrough.has(slot) ? this._getAccumClone(slot) : slot))
        : this._getAccumClone(material);
    }
  }

  _restoreSwapped() {
    const swapped = this._swapped;
    for (let i = 0; i < swapped.length; i += 2) {
      swapped[i].material = swapped[i + 1];
    }
    swapped.length = 0;
  }

  // A copy of a scene material that writes WBOIT output, kept in step with it
  // every frame (colour, opacity, maps...) and recompiled when it is.
  _getAccumClone(material) {
    let entry = this._accumClones.get(material);

    if (!entry) {
      const clone = material.clone();
      clone.onBeforeCompile = injectAccumOutput;
      entry = { clone, version: material.version, frame: -1 };
      this._accumClones.set(material, entry);
    } else if (entry.version !== material.version) {
      entry.clone.needsUpdate = true;
      entry.version = material.version;
    }

    if (entry.frame !== this._frame) {
      entry.clone.copy(material);
      applyAccumState(entry.clone);
      entry.frame = this._frame;
    }

    return entry.clone;
  }

  _pruneAccumClones() {
    for (const [material, entry] of this._accumClones) {
      if (entry.frame === this._frame) continue;
      entry.clone.dispose();
      this._accumClones.delete(material);
    }
  }

  // material: the scene material three draws for this slot.
  _isSeeThrough(object, material) {
    if (this.mode === 'material') {
      return material.transparent === true && material.opacity < 1;
    }
    return this._getOpacity(this._getShadingSource(object, material)) < 1;
  }

  _getOpacity(source) {
    const xrayOpacity = this.xray ? XRAY_OPACITY : 1;

    // Normal shading shows geometry only: material opacity is ignored, so
    // surfaces are see-through in X-ray alone.
    if (this.mode === 'normal') return xrayOpacity;

    return (source?.opacity ?? 1) * xrayOpacity;
  }

  _getDrawnMaterial(object, group) {
    const material = object.material;
    return Array.isArray(material) ? material[group?.materialIndex ?? 0] : material;
  }

  // The material whose settings drive the solid / normal override for a draw.
  _getShadingSource(object, material) {
    const texturePainter = this.editor.modeManager?.texturePainter;
    if (texturePainter?.isActive && texturePainter.object === object && texturePainter.originalMaterial) {
      return texturePainter.originalMaterial;
    }
    return material;
  }
}