import * as THREE from 'three';
import { VIEW_DEPTH_BIAS } from './chunks/ViewDepthBias.js';

export class VertexPointMaterial extends THREE.PointsMaterial {
  constructor(parameters = {}) {
    const {
      depthBias = 0.002,
      selectedDepthBias = 0.0005,
      selectedSizeScale = 1.25,
      ...rest
    } = parameters;

    super({
      size: 4.0,
      sizeAttenuation: false,
      vertexColors: true,
      ...rest,
    });

    this.isVertexPointMaterial = true;
    this.depthBias = { value: depthBias };
    this.selectedDepthBias = { value: selectedDepthBias };
    this.selectedSizeScale = { value: selectedSizeScale };

    this.onBeforeCompile = (shader) => {
      shader.uniforms.depthBiasBase = this.depthBias;
      shader.uniforms.selectedDepthBias = this.selectedDepthBias;
      shader.uniforms.selectedSizeScale = this.selectedSizeScale;

      shader.vertexShader = shader.vertexShader
        .replace(
          'void main() {',
          `uniform float depthBiasBase;
          uniform float selectedDepthBias;
          uniform float selectedSizeScale;
          attribute float state; // 0 = unselected, 1 = selected
          void main() {`
        )
        .replace(
          '#include <project_vertex>',
          `#include <project_vertex>
          vec4 biasSrc = mvPosition;
          float depthBias = depthBiasBase + state * selectedDepthBias;
          ${VIEW_DEPTH_BIAS}`
        )
        .replace(
          'gl_PointSize = size;',
          'gl_PointSize = size * mix(1.0, selectedSizeScale, state);'
        );
    };
  }
}