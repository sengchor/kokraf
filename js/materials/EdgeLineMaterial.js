import { LineMaterial } from 'jsm/lines/LineMaterial.js';
import { VIEW_DEPTH_BIAS } from './chunks/ViewDepthBias.js';

export class EdgeLineMaterial extends LineMaterial {
  constructor(parameters = {}) {
    const {
      depthBias = 0.002,
      selectedDepthBias = 0.0005,
      ...rest
    } = parameters;

    super({
      color: 0xffffff,
      linewidth: 0.9,
      vertexColors: true,
      dashed: false,
      depthTest: true,
      depthWrite: true,
      polygonOffset: false,
      ...rest,
    });
 
    this.isEdgeLineMaterial = true;
    this.uniforms.depthBiasBase = { value: depthBias };
    this.uniforms.selectedDepthBias = { value: selectedDepthBias };
    this._patchShader();
  }

  get depthBias() { return this.uniforms.depthBiasBase.value; }
  set depthBias(v) { this.uniforms.depthBiasBase.value = v; }

  get selectedDepthBias() { return this.uniforms.selectedDepthBias.value; }
  set selectedDepthBias(v) { this.uniforms.selectedDepthBias.value = v; }
 
  _patchShader() {
    let vs = this.vertexShader;
    const widthTarget = 'offset *= linewidth;';
    const biasTarget = '#include <logdepthbuf_vertex>';

    if (!vs.includes(widthTarget) || !vs.includes(biasTarget)) {
      console.warn('EdgeLineMaterial: LineMaterial shader changed, patch skipped.');
      this.perEdgeWidth = false;
      return;
    }

    vs = vs
      .replace(
        'uniform float linewidth;',
        `uniform float linewidth;
        uniform float depthBiasBase;
        uniform float selectedDepthBias;
        attribute float instanceWidth;
        attribute float instanceState;`
      )
      .replace(widthTarget, 'offset *= linewidth * instanceWidth;')
      .replace(
        biasTarget,
        `vec4 biasSrc = (position.y < 0.5) ? start : end;
        float depthBias = depthBiasBase + instanceState * selectedDepthBias;
        ${VIEW_DEPTH_BIAS}
        ${biasTarget}`
      );

    this.vertexShader = vs;
    this.perEdgeWidth = true;
    this.needsUpdate = true;
  }
}