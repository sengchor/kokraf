import * as THREE from 'three';
import { GPUDepthReader } from '../utils/GPUDepthReader.js';

export default class EditPicker {
  constructor(editor) {
    this.sceneManager = editor.sceneManager;
    this.vertexEditor = editor.vertexEditor;
    this.selectionBox = editor.selectionBox;
    this.renderer = editor.renderer;

    this.raycaster = new THREE.Raycaster();
    this.mouse = new THREE.Vector2();

    this.vertexPickRadiusPx = 60;
    this.edgePickRadiusPx = 40;

    this._mvp = new THREE.Matrix4();
    this._mv = new THREE.Matrix4();
    this._p = new THREE.Vector3();
    this._a = new THREE.Vector3();
    this._b = new THREE.Vector3();

    this.depthReader = new GPUDepthReader(
      this.renderer.renderer,
      window.innerWidth,
      window.innerHeight
    );
  }

  get xrayMode() {
    return this.renderer.viewportShading.xray;
  }

  getHelper(name) {
    return this.sceneManager.sceneHelpers.getObjectByName(name);
  }

  updateMouse(event) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    this.mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    return rect;
  }

  // -------------------- Click picking --------------------
  pickNearestVertexOnMouse(event, camera, radiusPx = this.vertexPickRadiusPx) {
    const rect = this.updateMouse(event);

    const vertexPoints = this.getHelper('__VertexPoints');
    if (!vertexPoints) return null;

    this.raycaster.setFromCamera(this.mouse, camera);

    const vertexHits = this.getVertexHitsNearCursor(vertexPoints, camera, rect, radiusPx);
    if (vertexHits.length === 0) return null;
 
    const vertexCandidates = this.buildVertexCandidates(vertexHits, vertexPoints);
    const visibleVertices = this.xrayMode ? vertexCandidates : this.filterVisibleVertices(vertexCandidates, camera);
    if (visibleVertices.length === 0) return null;
 
    return this.pickNearestVertex(visibleVertices, camera, rect, radiusPx);
  }
 
  pickNearestEdgeOnMouse(event, camera, radiusPx = this.edgePickRadiusPx) {
    const rect = this.updateMouse(event);

    const thinLine = this.getHelper('__EdgeLines');
    if (!thinLine) return null;

    this.raycaster.setFromCamera(this.mouse, camera);

    const edgeHits = this.getEdgeHitsNearCursor(thinLine, camera, rect, radiusPx);
    if (edgeHits.length === 0) return null;
 
    const edgeCandidates = this.buildEdgeCandidates(edgeHits, thinLine);
    const visibleEdges = this.xrayMode
      ? edgeCandidates 
      : this.filterVisibleEdgesAtCursor(edgeCandidates, camera);
    if (visibleEdges.length === 0) return null;
 
    return this.pickNearestEdge(visibleEdges, radiusPx);
  }
 
  pickNearestFaceOnMouse(event, camera) {
    this.updateMouse(event);
 
    const faceMesh = this.getHelper('__FacePolygons');
    if (!faceMesh) return null;
 
    this.raycaster.setFromCamera(this.mouse, camera);
 
    const faceHits = this.raycaster.intersectObject(faceMesh);
    if (faceHits.length === 0) return null;
 
    const faceCandidates = this.buildFaceCandidates([faceHits[0]], faceMesh);
    const visibleFaces = this.xrayMode ? faceCandidates : this.filterVisibleFaces(faceCandidates, camera);
    if (visibleFaces.length === 0) return null;
 
    return visibleFaces[0].faceId;
  }

  // -------------------- Box picking --------------------
  getBoxSelectedVertexIds(camera) {
    const frustum = this.selectionBox.computeFrustumFromSelection();
    if (!frustum) return null;
 
    const vertexPoints = this.getHelper('__VertexPoints');
    if (!vertexPoints) return null;
 
    const vertexHits = this.selectionBox.getVerticesInFrustum(vertexPoints, frustum);
    if (vertexHits.length === 0) return null;
 
    const visibleVertices = this.xrayMode ? vertexHits : this.filterVisibleVertices(vertexHits, camera);
    if (visibleVertices.length === 0) return null;
 
    return visibleVertices.map(v => v.vertexId);
  }
 
  getBoxSelectedEdgeIds(camera) {
    const frustum = this.selectionBox.computeFrustumFromSelection();
    if (!frustum) return null;
 
    const thinLine = this.getHelper('__EdgeLines');
    if (!thinLine) return null;
 
    const edgeHits = this.selectionBox.getEdgesInFrustum(thinLine, frustum);
    if (edgeHits.length === 0) return null;
 
    const visibleEdges = this.xrayMode ? edgeHits : this.filterVisibleEdges(edgeHits, camera);
    if (visibleEdges.length === 0) return null;
 
    const insideHits = visibleEdges.filter(e => e.type === "endpoint");
    const clipHits = visibleEdges.filter(e => e.type === "clipping");
 
    // Prefer inside hits; if none exist, use clipping hits.
    const selectedEdges = insideHits.length > 0 ? insideHits : clipHits;
 
    return selectedEdges.map(e => e.edgeId);
  }
 
  getBoxSelectedFaceIds(camera) {
    const frustum = this.selectionBox.computeFrustumFromSelection();
    if (!frustum) return null;
 
    const faceMesh = this.getHelper('__FacePolygons');
    if (!faceMesh) return null;
 
    const faceHits = this.selectionBox.getFacesInFrustum(faceMesh, frustum);
    if (faceHits.length === 0) return null;
 
    const visibleFaces = this.xrayMode ? faceHits : this.filterVisibleFaces(faceHits, camera);
    if (visibleFaces.length === 0) return null;
 
    return visibleFaces.map(f => f.faceId);
  }

  // -------------------- Screen-space candidate gathering --------------------
  getMousePx(rect) {
    return {
      x: (this.mouse.x * 0.5 + 0.5) * rect.width,
      y: (-this.mouse.y * 0.5 + 0.5) * rect.height,
    };
  }

  getVertexHitsNearCursor(vertexPoints, camera, rect, radiusPx) {
    const pos = vertexPoints.geometry.getAttribute('position');
    const mvp = this._mvp
      .multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
      .multiply(vertexPoints.matrixWorld);

    const mouse = this.getMousePx(rect);
    const r2 = radiusPx * radiusPx;
    const p = this._p;
    const hits = [];

    for (let i = 0; i < pos.count; i++) {
      p.fromBufferAttribute(pos, i).applyMatrix4(mvp);
      if (p.z < -1 || p.z > 1) continue; // behind camera or clipped

      const dx = (p.x * 0.5 + 0.5) * rect.width - mouse.x;
      const dy = (-p.y * 0.5 + 0.5) * rect.height - mouse.y;
      if (dx * dx + dy * dy <= r2) hits.push({ index: i });
    }

    return hits;
  }

  getEdgeHitsNearCursor(thinLine, camera, rect, radiusPx) {
    const pos = thinLine.geometry.getAttribute('position');
    const mv = this._mv.multiplyMatrices(camera.matrixWorldInverse, thinLine.matrixWorld);
    const proj = camera.projectionMatrix;
    const nearZ = -camera.near;

    const mouse = this.getMousePx(rect);
    const r2 = radiusPx * radiusPx;
    const a = this._a;
    const b = this._b;
    const hits = [];

    for (let i = 0; i + 1 < pos.count; i += 2) {
      a.fromBufferAttribute(pos, i).applyMatrix4(mv);
      b.fromBufferAttribute(pos, i + 1).applyMatrix4(mv);

      // Clip the segment against the near plane (view space looks down -Z)
      const aIn = a.z <= nearZ;
      const bIn = b.z <= nearZ;
      if (!aIn && !bIn) continue;
      if (!aIn) a.lerp(b, (nearZ - a.z) / (b.z - a.z));
      else if (!bIn) b.lerp(a, (nearZ - b.z) / (a.z - b.z));

      a.applyMatrix4(proj);
      b.applyMatrix4(proj);

      const distPxSq = this.distSqToScreenSegment(
        mouse.x, mouse.y,
        (a.x * 0.5 + 0.5) * rect.width, (-a.y * 0.5 + 0.5) * rect.height,
        (b.x * 0.5 + 0.5) * rect.width, (-b.y * 0.5 + 0.5) * rect.height
      );

      if (distPxSq <= r2) hits.push({ index: i, distPxSq });
    }

    return hits;
  }

  distSqToScreenSegment(px, py, x1, y1, x2, y2) {
    const abx = x2 - x1;
    const aby = y2 - y1;
    const abLenSq = abx * abx + aby * aby;

    let t = abLenSq > 0 ? ((px - x1) * abx + (py - y1) * aby) / abLenSq : 0;
    t = Math.max(0, Math.min(1, t));

    const dx = x1 + abx * t - px;
    const dy = y1 + aby * t - py;
    return dx * dx + dy * dy;
  }

  // -------------------- Occlusion filtering --------------------
  filterVisibleVertices(vertexHits, camera) {
    if (!vertexHits || vertexHits.length === 0) return [];
 
    this.depthReader.updateDepthBuffer(this.sceneManager.mainScene, camera);
 
    const visibleVertices = [];
 
    for (const hit of vertexHits) {
      if (!hit.point) continue;
 
      if (this.depthReader.isPointVisible(hit.point, camera)) {
        visibleVertices.push(hit);
      }
    }
 
    return visibleVertices;
  }
 
  filterVisibleEdges(edgeHits, camera) {
    if (!edgeHits || edgeHits.length === 0) return [];
 
    this.depthReader.updateDepthBuffer(this.sceneManager.mainScene, camera);
 
    const visibleEdges = [];
    const BIAS = 0.1;
 
    for (const hit of edgeHits) {
      const midpoint = new THREE.Vector3()
        .addVectors(hit.vA, hit.vB)
        .multiplyScalar(0.5);
 
      const biasedA = hit.vA.clone().lerp(midpoint, BIAS);
      const biasedB = hit.vB.clone().lerp(midpoint, BIAS);
      const testPoints = [midpoint, biasedA, biasedB];
 
      for (const testPoint of testPoints) {
        if (this.depthReader.isPointVisible(testPoint, camera)) {
          visibleEdges.push(hit);
          break;
        }
      }
    }
 
    return visibleEdges;
  }

  filterVisibleEdgesAtCursor(edgeHits, camera) {
    if (!edgeHits?.length) return [];
    this.depthReader.updateDepthBuffer(this.sceneManager.mainScene, camera);

    const ray = this.raycaster.ray;
    const onEdge = new THREE.Vector3();

    return edgeHits.filter(hit => {
      ray.distanceSqToSegment(hit.vA, hit.vB, null, onEdge);
      return this.depthReader.isPointVisible(onEdge, camera);
    });
  }
 
  filterVisibleFaces(faceHits, camera) {
    if (!faceHits || faceHits.length === 0) return [];
 
    this.depthReader.updateDepthBuffer(this.sceneManager.mainScene, camera);
 
    const visibleFaces = [];
    const tempCentroid = new THREE.Vector3();
    const BIAS = 0.1;
 
    for (const hit of faceHits) {
      tempCentroid.set(0, 0, 0);
      for (const vertex of hit.vertices) {
        tempCentroid.add(vertex);
      }
      if (hit.vertices.length > 0) {
        tempCentroid.divideScalar(hit.vertices.length);
      }
 
      const isCentroidVisible = this.depthReader.isPointVisible(tempCentroid, camera);
 
      let isVertexVisible = false;
      for (const vertex of hit.vertices) {
        const biased = vertex.clone().lerp(tempCentroid, BIAS);
        if (this.depthReader.isPointVisible(biased, camera)) {
          isVertexVisible = true;
          break;
        }
      }
 
      if (isVertexVisible || isCentroidVisible) {
        visibleFaces.push(hit);
      }
    }
 
    return visibleFaces;
  }

  // -------------------- Candidate buildings --------------------
  buildVertexCandidates(vertexHits, vertexPoints) {
    const vertexIdAttr = vertexPoints.geometry.getAttribute('vertexId');
 
    return vertexHits.map(hit => {
      const vertexId = vertexIdAttr.getX(hit.index);
      const position = this.vertexEditor.transform.getVertexPosition(vertexId);
 
      return {
        ...hit,
        vertexId,
        point: position,
      };
    });
  }
 
  buildEdgeCandidates(edgeHits, thinLine) {
    const edges = [];
    const pos = thinLine.geometry.getAttribute('position');
    const { edgeIdList } = thinLine.userData;
 
    for (const hit of edgeHits) {
      const edgeIndex = Math.floor(hit.index / 2);
      const edgeId = edgeIdList[edgeIndex];
      if (edgeId === undefined) continue;
 
      const baseIndex = edgeIndex * 2;
 
      const vA = new THREE.Vector3(
        pos.getX(baseIndex),
        pos.getY(baseIndex),
        pos.getZ(baseIndex)
      ).applyMatrix4(thinLine.matrixWorld);
 
      const vB = new THREE.Vector3(
        pos.getX(baseIndex + 1),
        pos.getY(baseIndex + 1),
        pos.getZ(baseIndex + 1)
      ).applyMatrix4(thinLine.matrixWorld);
 
      edges.push({
        ...hit,
        edgeId,
        vA,
        vB
      });
    }
 
    return edges;
  }
 
  buildFaceCandidates(faceHits, faceMesh) {
    if (!faceHits || faceHits.length === 0) return [];
 
    const geom = faceMesh.geometry;
    const pos = geom.attributes.position.array;
    const matrixWorld = faceMesh.matrixWorld;
    const faceIdToRange = faceMesh.userData.faceIdToRange;
 
    const faces = [];
 
    for (const hit of faceHits) {
      const range = this.findRangeFromTriIndex(hit.faceIndex, faceIdToRange);
      const worldPoints = [];
      let faceId = null;
 
      if (range) {
        faceId = range.faceId;
        const startIndex = range.start * 3;
        const endIndex = (range.start + range.count) * 3;
 
        for (let i = startIndex; i < endIndex; i += 3) {
          const v = new THREE.Vector3().fromArray(pos, i).applyMatrix4(matrixWorld);
          worldPoints.push(v);
        }
      }
 
      faces.push({
        ...hit,
        faceId,
        vertices: worldPoints,
      });
    }
 
    return faces;
  }
 
  findRangeFromTriIndex(triIndex, faceIdToRange) {
    for (const fr of faceIdToRange.values()) {
      if (triIndex >= fr.triStart && triIndex < fr.triStart + fr.triCount) {
        return fr;
      }
    }
    return null;
  }

  // -------------------- Nearest-element resolution (screen space) --------------------
  pickNearestVertex(vertexHits, camera, rect, maxDistPx = Infinity) {
    let nearestVertexId = null;
    let minScreenDistSq = maxDistPx * maxDistPx;
 
    const clickX = (this.mouse.x * 0.5 + 0.5) * rect.width;
    const clickY = (-this.mouse.y * 0.5 + 0.5) * rect.height;
 
    const screenPos = new THREE.Vector3();
    vertexHits.forEach(hit => {
      screenPos.copy(hit.point).project(camera);
      const sx = (screenPos.x * 0.5 + 0.5) * rect.width;
      const sy = (-screenPos.y * 0.5 + 0.5) * rect.height;
 
      const dx = sx - clickX;
      const dy = sy - clickY;
      const distPxSq = dx * dx + dy * dy;
 
      if (distPxSq < minScreenDistSq) {
        minScreenDistSq = distPxSq;
        nearestVertexId = hit.vertexId;
      }
    });
 
    return nearestVertexId;
  }
 
  pickNearestEdge(edgeHits, maxDistPx = Infinity) {
    if (!edgeHits || edgeHits.length === 0) return null;
 
    let nearestEdgeId = null;
    let minDistSq = maxDistPx * maxDistPx;
 
    // distPxSq is computed against the near-plane-clipped segment in getEdgeHitsNearCursor
    for (const edgeHit of edgeHits) {
      if (edgeHit.distPxSq < minDistSq) {
        minDistSq = edgeHit.distPxSq;
        nearestEdgeId = edgeHit.edgeId;
      }
    }
 
    return nearestEdgeId;
  }
}