import * as THREE from 'three';

export class ProjectionPainter {
  constructor() {
    this.meshData = null;
    this.canvas = null;
    this.ctx = null;
    this.imageData = null;
    this.object = null;
    // Scratch state reused by paintDab to avoid per-dab / per-texel allocations.
    this._vpTmp = new THREE.Matrix4();
    this._clipX = new Float64Array(3);
    this._clipY = new Float64Array(3);
    this._clipZ = new Float64Array(3);
    this._clipW = new Float64Array(3);
    this._viewZ = new Float64Array(3);
    this._uvBounds = { minU: 0, maxU: 0, minV: 0, maxV: 0 };
    this._texelInfo = { px: 0, py: 0, width: 0, height: 0 };
  }

  attach(object, canvas, bakeMesh) {
    const meshChanged = this.bakeMesh !== bakeMesh;
    const objectChanged = this.object !== object;

    this.object = object;
    this.bakeMesh = bakeMesh;

    this.setPaintCanvas(canvas);

    if (meshChanged || objectChanged) {
      this._buildTriangleCache();
    }
  }

  setPaintCanvas(canvas) {
    if (this.canvas === canvas) return;

    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { willReadFrequently: true });
    this.imageData = this.ctx.getImageData(0, 0, canvas.width, canvas.height);
  }

  _buildTriangleCache() {
    this.triangles = [];
    if (!this.bakeMesh) return;

    const mesh = this.bakeMesh;
    mesh.matrixWorld.copy(this.object.matrixWorld);
    const matrixWorld = mesh.matrixWorld;
    const normalMatrix = new THREE.Matrix3().getNormalMatrix(matrixWorld);

    const geom = mesh.geometry;
    const posAttr = geom.getAttribute('position');
    const uvAttr = geom.getAttribute('uv');
    const index = geom.getIndex();

    if (!posAttr || !uvAttr) {
      this._buildSpatialHash();
      return;
    }

    const idx = i => (index ? index.getX(i) : i);
    const triCount = (index ? index.count : posAttr.count) / 3;

    const localA = new THREE.Vector3();
    const localB = new THREE.Vector3();
    const localC = new THREE.Vector3();

    for (let t = 0; t < triCount; t++) {
      const ia = idx(t * 3);
      const ib = idx(t * 3 + 1);
      const ic = idx(t * 3 + 2);

      localA.fromBufferAttribute(posAttr, ia);
      localB.fromBufferAttribute(posAttr, ib);
      localC.fromBufferAttribute(posAttr, ic);

      const p0 = localA.clone().applyMatrix4(matrixWorld);
      const p1 = localB.clone().applyMatrix4(matrixWorld);
      const p2 = localC.clone().applyMatrix4(matrixWorld);

      const uv0 = { u: uvAttr.getX(ia), v: uvAttr.getY(ia) };
      const uv1 = { u: uvAttr.getX(ib), v: uvAttr.getY(ib) };
      const uv2 = { u: uvAttr.getX(ic), v: uvAttr.getY(ic) };

      const localNormal = new THREE.Triangle(localA, localB, localC).getNormal(new THREE.Vector3());
      const worldNormal = localNormal.applyMatrix3(normalMatrix).normalize();

      const center = new THREE.Vector3().add(p0).add(p1).add(p2).multiplyScalar(1 / 3);
      const radius = Math.max(center.distanceTo(p0), center.distanceTo(p1), center.distanceTo(p2));

      this.triangles.push({ p0, p1, p2, uv0, uv1, uv2, center, radius, normal: worldNormal, ia, ib, ic });
    }

    this._buildSpatialHash();
    this._buildIslands();
  }

  rebuild(bakeMesh) {
    if (bakeMesh) this.bakeMesh = bakeMesh;
    this._buildTriangleCache();
  }

  _buildSpatialHash(cellSize = 0.5) {
    this.cellSize = cellSize;
    this.grid = new Map();
    
    for (const tri of this.triangles) {
      // Calculate the bounding box of the triangle's sphere in grid space
      const minX = Math.floor((tri.center.x - tri.radius) / cellSize);
      const maxX = Math.floor((tri.center.x + tri.radius) / cellSize);
      const minY = Math.floor((tri.center.y - tri.radius) / cellSize);
      const maxY = Math.floor((tri.center.y + tri.radius) / cellSize);
      const minZ = Math.floor((tri.center.z - tri.radius) / cellSize);
      const maxZ = Math.floor((tri.center.z + tri.radius) / cellSize);

      // Register the triangle in every cell its volume touches
      for (let x = minX; x <= maxX; x++) {
        for (let y = minY; y <= maxY; y++) {
          for (let z = minZ; z <= maxZ; z++) {
            const key = `${x},${y},${z}`;
            if (!this.grid.has(key)) this.grid.set(key, []);
            this.grid.get(key).push(tri);
          }
        }
      }
    }
  }

  _cellKey(v) {
    return `${Math.floor(v.x / this.cellSize)},${Math.floor(v.y / this.cellSize)},${Math.floor(v.z / this.cellSize)}`;
  }

  _queryCandidates(center, radius) {
    const result = new Set();
    const r = Math.ceil(radius / this.cellSize) + 1;
    const [cx, cy, cz] = [center.x, center.y, center.z].map(c => Math.floor(c / this.cellSize));
    
    for (let x = -r; x <= r; x++) {
      for (let y = -r; y <= r; y++) {
        for (let z = -r; z <= r; z++) {
          const bucket = this.grid.get(`${cx + x},${cy + y},${cz + z}`);
          if (bucket) {
            for (const tri of bucket) {
              result.add(tri);
            }
          }
        }
      }
    }
    
    return result;
  }

  _getPaintParams(context) {
    const {
      stroke: { current, previous },
      brush: { radius, opacity, hardness },
      tool,
      projection: { camera, viewDir, depthReader, worldQueryRadius },
    } = context;

    return {
      camera, viewDir, depthReader, worldQueryRadius,
      radius, opacity, hardness,
      tool,
      rect: current.rect,
      screenPos: current.screen,
      prevScreenPos: previous?.screen ?? null,
      worldCenter: current.point,
      prevWorldCenter: previous?.point ?? null,
    };
  }

  paintDab(context) {
    const p = this._getPaintParams(context);
    const recorder = context.recorder ?? null;
    context.tool.onDabStart?.(context);

    const sweep = p.prevWorldCenter ? p.prevWorldCenter.distanceTo(p.worldCenter) : 0;
    const candidates = this._queryCandidates(p.worldCenter, (p.worldQueryRadius + sweep) * 1.5);

    const { width, height } = this.canvas;
    const data = this.imageData.data;

    const camera = p.camera;
    const depthReader = p.depthReader;
    const tool = p.tool;
    const opacity = p.opacity;
    const hardness = p.hardness;
    const radius = p.radius;
    const radiusSq = radius * radius;
    const rectW = p.rect.width;
    const rectH = p.rect.height;

    // Brush footprint in screen space: a capsule from the previous to the current dab.
    const bx = p.screenPos.x, by = p.screenPos.y;
    const ax = p.prevScreenPos ? p.prevScreenPos.x : bx;
    const ay = p.prevScreenPos ? p.prevScreenPos.y : by;
    const abx = bx - ax, aby = by - ay;
    const abLenSq = abx * abx + aby * aby;
    const invAbLenSq = abLenSq < 1e-8 ? 0 : 1 / abLenSq;

    const rectX0 = Math.min(ax, bx) - radius, rectX1 = Math.max(ax, bx) + radius;
    const rectY0 = Math.min(ay, by) - radius, rectY1 = Math.max(ay, by) + radius;

    // World -> clip and world -> view, as flat column-major arrays.
    const vp = this._vpTmp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements;
    const view = camera.matrixWorldInverse.elements;

    // Per-vertex clip-space values. Everything below is linear in clip space, so per-texel
    // values come from barycentric interpolation of these instead of a matrix multiply per texel.
    const cX = this._clipX, cY = this._clipY, cZ = this._clipZ, cW = this._clipW, vZ = this._viewZ;
    const texelInfo = this._texelInfo;
    texelInfo.width = width;
    texelInfo.height = height;

    let touched = false;
    let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;

    for (const tri of candidates) {
      if (p.viewDir && tri.normal.dot(p.viewDir) > -0.05) continue;

      const u0 = tri.uv0.u, v0 = tri.uv0.v;
      const e1u = tri.uv1.u - u0, e1v = tri.uv1.v - v0;
      const e2u = tri.uv2.u - u0, e2v = tri.uv2.v - v0;
      const den = e1u * e2v - e2u * e1v;
      if (Math.abs(den) < 1e-12) continue;
      const invDen = 1 / den;

      let allInFront = true;
      let sMinX = Infinity, sMaxX = -Infinity, sMinY = Infinity, sMaxY = -Infinity;

      for (let k = 0; k < 3; k++) {
        const pt = k === 0 ? tri.p0 : k === 1 ? tri.p1 : tri.p2;
        const x = pt.x, y = pt.y, z = pt.z;
        const w = vp[3] * x + vp[7] * y + vp[11] * z + vp[15];
        const cx = vp[0] * x + vp[4] * y + vp[8] * z + vp[12];
        const cy = vp[1] * x + vp[5] * y + vp[9] * z + vp[13];
        cX[k] = cx; cY[k] = cy; cW[k] = w;
        cZ[k] = vp[2] * x + vp[6] * y + vp[10] * z + vp[14];
        vZ[k] = view[2] * x + view[6] * y + view[10] * z + view[14];

        if (w > 0 && vZ[k] <= 0) {
          const sx = (cx / w * 0.5 + 0.5) * rectW;
          const sy = (-cy / w * 0.5 + 0.5) * rectH;
          if (sx < sMinX) sMinX = sx; if (sx > sMaxX) sMaxX = sx;
          if (sy < sMinY) sMinY = sy; if (sy > sMaxY) sMaxY = sy;
        } else {
          allInFront = false;
        }
      }

      // Triangle fully in front of the camera: its screen bounds are exact, so cull it early.
      if (allInFront && (sMaxX < rectX0 || sMinX > rectX1 || sMaxY < rectY0 || sMinY > rectY1)) continue;

      const minU = Math.min(u0, tri.uv1.u, tri.uv2.u);
      const maxU = Math.max(u0, tri.uv1.u, tri.uv2.u);
      const minV = Math.min(v0, tri.uv1.v, tri.uv2.v);
      const maxV = Math.max(v0, tri.uv1.v, tri.uv2.v);

      let px0 = Math.max(0, Math.floor(minU * width));
      let px1 = Math.min(width - 1, Math.ceil(maxU * width));
      let py0 = Math.max(0, Math.floor((1 - maxV) * height));
      let py1 = Math.min(height - 1, Math.ceil((1 - minV) * height));

      // Narrow the texel range to the part of the triangle under the brush rectangle.
      const sub = this._brushUVBounds(tri, rectW, rectH, rectX0, rectY0, rectX1, rectY1);
      if (sub) {
        px0 = Math.max(px0, Math.floor(sub.minU * width - 0.5) - 1);
        px1 = Math.min(px1, Math.ceil(sub.maxU * width - 0.5) + 1);
        py0 = Math.max(py0, Math.floor((1 - sub.maxV) * height - 0.5) - 1);
        py1 = Math.min(py1, Math.ceil((1 - sub.minV) * height - 0.5) + 1);
      }

      for (let py = py0; py <= py1; py++) {
        const dv = 1 - (py + 0.5) / height - v0;
        for (let px = px0; px <= px1; px++) {
          const du = (px + 0.5) / width - u0;

          const b1 = (du * e2v - e2u * dv) * invDen;
          const b2 = (e1u * dv - du * e1v) * invDen;
          const b0 = 1 - b1 - b2;
          if (b0 < -1e-4 || b1 < -1e-4 || b2 < -1e-4) continue;

          const viewZ = b0 * vZ[0] + b1 * vZ[1] + b2 * vZ[2];
          if (viewZ > 0) continue;

          const w = b0 * cW[0] + b1 * cW[1] + b2 * cW[2];
          if (!(w > 0)) continue;
          const ndcX = (b0 * cX[0] + b1 * cX[1] + b2 * cX[2]) / w;
          const ndcY = (b0 * cY[0] + b1 * cY[1] + b2 * cY[2]) / w;
          const sx = (ndcX * 0.5 + 0.5) * rectW;
          const sy = (-ndcY * 0.5 + 0.5) * rectH;

          // Distance to the stroke segment.
          let t = ((sx - ax) * abx + (sy - ay) * aby) * invAbLenSq;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const dx = sx - (ax + abx * t);
          const dy = sy - (ay + aby * t);
          const dSq = dx * dx + dy * dy;
          if (dSq > radiusSq) continue;

          if (depthReader) {
            const ndcZ = (b0 * cZ[0] + b1 * cZ[1] + b2 * cZ[2]) / w;
            if (!depthReader.isVisibleNDC(ndcX, ndcY, ndcZ, -viewZ, camera)) continue;
          }

          const a = this._falloff(Math.sqrt(dSq) / radius, hardness) * opacity;
          if (a <= 0) continue;

          const idx = (py * width + px) * 4;
          recorder?.touch(data, px, py);
          texelInfo.px = px;
          texelInfo.py = py;
          tool.applyTexel(data, idx, a, texelInfo);
          touched = true;

          if (px < minX) minX = px; if (px > maxX) maxX = px;
          if (py < minY) minY = py; if (py > maxY) maxY = py;
        }
      }
    }

    if (touched) {
      this.ctx.putImageData(this.imageData, 0, 0, minX, minY, maxX - minX + 1, maxY - minY + 1);
    }
    return touched;
  }

  _brushUVBounds(tri, rectW, rectH, x0, y0, x1, y1) {
    const cX = this._clipX, cY = this._clipY, cW = this._clipW;
    const hw = 0.5 * rectW, hh = 0.5 * rectH;

    // Columns are the vertices' homogeneous screen coords (sx·w, sy·w, w).
    const a = hw * (cX[0] + cW[0]), b = hw * (cX[1] + cW[1]), c = hw * (cX[2] + cW[2]);
    const d = hh * (cW[0] - cY[0]), e = hh * (cW[1] - cY[1]), f = hh * (cW[2] - cY[2]);
    const g = cW[0], h = cW[1], i = cW[2];

    const A = e * i - f * h, B = f * g - d * i, C = d * h - e * g;
    const det = a * A + b * B + c * C;
    const n0 = Math.hypot(a, d, g), n1 = Math.hypot(b, e, h), n2 = Math.hypot(c, f, i);
    if (!(Math.abs(det) > 1e-9 * n0 * n1 * n2)) return null;

    const inv = 1 / det;
    // Inverse matrix rows (maps (sx, sy, 1) to unnormalized barycentrics).
    const r00 = A * inv, r01 = (c * h - b * i) * inv, r02 = (b * f - c * e) * inv;
    const r10 = B * inv, r11 = (a * i - c * g) * inv, r12 = (c * d - a * f) * inv;
    const r20 = C * inv, r21 = (b * g - a * h) * inv, r22 = (a * e - b * d) * inv;

    const u0 = tri.uv0.u, u1 = tri.uv1.u, u2 = tri.uv2.u;
    const v0 = tri.uv0.v, v1 = tri.uv1.v, v2 = tri.uv2.v;

    const out = this._uvBounds;
    out.minU = Infinity; out.maxU = -Infinity; out.minV = Infinity; out.maxV = -Infinity;

    for (let k = 0; k < 4; k++) {
      const sx = (k & 1) ? x1 : x0;
      const sy = (k & 2) ? y1 : y0;
      const q0 = r00 * sx + r01 * sy + r02;
      const q1 = r10 * sx + r11 * sy + r12;
      const q2 = r20 * sx + r21 * sy + r22;
      const s = q0 + q1 + q2; // = 1 / w at the preimage point
      if (!(s > 0) || !Number.isFinite(s)) return null;

      const u = (q0 * u0 + q1 * u1 + q2 * u2) / s;
      const v = (q0 * v0 + q1 * v1 + q2 * v2) / s;
      if (u < out.minU) out.minU = u; if (u > out.maxU) out.maxU = u;
      if (v < out.minV) out.minV = v; if (v > out.maxV) out.maxV = v;
    }

    return out;
  }

  _falloff(t, hardness) {
    if (t >= 1) return 0;
    if (t <= hardness) return 1;
    const s = (t - hardness) / (1 - hardness);
    return 1 - s * s * (3 - 2 * s);
  }

  hitToCanvasCoord(worldPoint) {
    if (!this.triangles?.length) return null;

    const bary = new THREE.Vector3();
    let best = null;
    let bestDist = Infinity;

    for (const tri of this._queryCandidates(worldPoint, 0.01)) {
      if (!this._barycentric3D(worldPoint, tri, bary)) continue;
      if (bary.x < -1e-3 || bary.y < -1e-3 || bary.z < -1e-3) continue;

      const dist = Math.abs(this._pointToPlaneDistance(worldPoint, tri));
      if (dist < bestDist) {
        bestDist = dist;
        best = { tri, bary: bary.clone() };
      }
    }

    if (!best) {
      for (const tri of this._queryCandidates(worldPoint, 0.2)) {
        if (!this._barycentric3D(worldPoint, tri, bary, true)) continue;
        const dist = Math.abs(this._pointToPlaneDistance(worldPoint, tri));
        if (dist < bestDist) {
          bestDist = dist;
          best = { tri, bary: bary.clone() };
        }
      }
    }

    if (!best) return null;

    const { tri, bary: b } = best;
    const u = tri.uv0.u * b.x + tri.uv1.u * b.y + tri.uv2.u * b.z;
    const v = tri.uv0.v * b.x + tri.uv1.v * b.y + tri.uv2.v * b.z;

    const { width, height } = this.canvas;
    return {
      x: THREE.MathUtils.clamp(Math.floor(u * width), 0, width - 1),
      y: THREE.MathUtils.clamp(Math.floor((1 - v) * height), 0, height - 1),
      islandId: tri.islandId
    };
  }

  _pointToPlaneDistance(point, tri) {
    const ab = new THREE.Vector3().subVectors(tri.p1, tri.p0);
    const ac = new THREE.Vector3().subVectors(tri.p2, tri.p0);
    const n = new THREE.Vector3().crossVectors(ab, ac).normalize();
    return new THREE.Vector3().subVectors(point, tri.p0).dot(n);
  }

  _barycentric3D(point, tri, out, clamp = false) {
    const v0 = new THREE.Vector3().subVectors(tri.p1, tri.p0);
    const v1 = new THREE.Vector3().subVectors(tri.p2, tri.p0);
    const v2 = new THREE.Vector3().subVectors(point, tri.p0);

    const d00 = v0.dot(v0), d01 = v0.dot(v1), d11 = v1.dot(v1);
    const d20 = v2.dot(v0), d21 = v2.dot(v1);
    const denom = d00 * d11 - d01 * d01;
    if (Math.abs(denom) < 1e-12) return false;

    const b = (d11 * d20 - d01 * d21) / denom;
    const c = (d00 * d21 - d01 * d20) / denom;
    const a = 1 - b - c;

    if (!clamp) {
      out.set(a, b, c);
      return true;
    }

    out.set(
      THREE.MathUtils.clamp(a, 0, 1),
      THREE.MathUtils.clamp(b, 0, 1),
      THREE.MathUtils.clamp(c, 0, 1)
    );
    const sum = out.x + out.y + out.z;
    out.divideScalar(sum || 1);
    return true;
  }

  _buildIslands() {
    const parent = {};
    
    const find = (i) => {
      if (parent[i] === undefined) parent[i] = i;
      if (parent[i] !== i) parent[i] = find(parent[i]);
      return parent[i];
    };
    
    const union = (i, j) => {
      const rootI = find(i);
      const rootJ = find(j);
      if (rootI !== rootJ) parent[rootI] = rootJ;
    };

    // Connect triangles that share vertices
    for (const tri of this.triangles) {
      union(tri.ia, tri.ib);
      union(tri.ib, tri.ic);
    }

    // Assign a universal islandId to each triangle
    for (const tri of this.triangles) {
      tri.islandId = find(tri.ia);
    }
  }

  generateIslandMask(islandId, width, height) {
    const maskCanvas = document.createElement('canvas');
    maskCanvas.width = width;
    maskCanvas.height = height;
    const maskCtx = maskCanvas.getContext('2d', { willReadFrequently: true });

    maskCtx.fillStyle = '#000000';
    maskCtx.fillRect(0, 0, width, height);

    if (!this.triangles) return maskCtx.getImageData(0, 0, width, height).data;

    maskCtx.fillStyle = '#ffffff';
    maskCtx.strokeStyle = '#ffffff';
    maskCtx.lineWidth = 1; 

    for (const tri of this.triangles) {
      if (tri.islandId !== islandId) continue; 

      maskCtx.beginPath();
      maskCtx.moveTo(tri.uv0.u * width, (1 - tri.uv0.v) * height);
      maskCtx.lineTo(tri.uv1.u * width, (1 - tri.uv1.v) * height);
      maskCtx.lineTo(tri.uv2.u * width, (1 - tri.uv2.v) * height);
      maskCtx.closePath();
      maskCtx.fill();
      maskCtx.stroke(); 
    }

    return maskCtx.getImageData(0, 0, width, height).data;
  }
}