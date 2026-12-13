import * as THREE from 'three';
import { computeFacesAverageNormal } from '../utils/AlignedNormalUtils.js';
import { ExtrudeCommand } from '../commands/ExtrudeCommand.js';
import { MeshDataRegion } from '../core/MeshDataRegion.js';

const UP = new THREE.Vector3(0, 1, 0);
const EXTRUDE_MODES = new Set(['vertex', 'edge', 'face']);

export class ExtrudeOps {
  constructor(editor, transformControls) {
    this.editor = editor;
    this.signals = editor.signals;
    this.transformControls = transformControls;
    this.vertexEditor = editor.vertexEditor;
    this.editSelection = editor.editSelection;
    this.snapManager = editor.snapManager;
    this.mirrorManager = editor.mirrorManager;

    this.session = null;
  }

  get axis() { return this.transformControls.axis; }
  get space() { return this.transformControls.space; }

  // Session
  beginSession(object, handle) {
    if (!object || !handle) return null;
    if (!ExtrudeOps.hasExtrudableSelection(this.editSelection)) return null;

    const selection = ExtrudeOps.readSelection(this.editSelection);
    this.vertexEditor.setObject(object);

    this.session = {
      object,
      mode: this.editSelection.subSelectionMode,
      selection,
      pivotPosition: handle.getWorldPosition(new THREE.Vector3()),
      pivotQuaternion: handle.getWorldQuaternion(new THREE.Quaternion()),
      pivotScale: handle.getWorldScale(new THREE.Vector3()),
      oldPositions: this.vertexEditor.transform.getVertexPositions(selection.vertexIds),
      extrusion: null,
      clip: null,
    };

    return this.session;
  }

  hasSession() {
    return this.session !== null;
  }

  isExtruded() {
    return !!this.session?.extrusion;
  }

  endSession() {
    this.session = null;
  }

  // Re-bases numeric/axis input when the user switches axis constraint mid-session.
  setPivotQuaternion(quaternion) {
    if (this.session) this.session.pivotQuaternion = quaternion;
  }

  // Builds the extruded topology once per session. Returns the extrusion or null.
  extrude() {
    const s = this.session;
    if (!s) return null;
    if (s.extrusion) return s.extrusion;

    this.vertexEditor.setObject(s.object);
    const extrusion = ExtrudeOps.buildExtrusion(
      this.vertexEditor,
      s.object.userData.meshData,
      s.mode,
      s.selection
    );
    if (!extrusion) return null;

    s.extrusion = extrusion;
    s.clip = this.mirrorManager?.createClip(s.object, extrusion.newVertexIds) ?? null;
    ExtrudeOps.selectExtruded(this.editSelection, s.mode, extrusion);
    this.signals.editSelectionRefresh.dispatch();

    return extrusion;
  }

  apply(handle, event, numericActive) {
    const s = this.session;
    if (!s?.extrusion || !handle) return;

    const { object, extrusion } = s;
    this.vertexEditor.setObject(object);

    let offset = handle.getWorldPosition(new THREE.Vector3()).sub(s.pivotPosition);

    const snapTarget = this.snapManager.snapEditPosition(event, extrusion.newVertexIds, object);
    if (snapTarget && !numericActive) {
      const nearestWorldPos = this.snapManager.getNearestPositionToPoint(s.oldPositions, snapTarget);

      if (nearestWorldPos) {
        offset.subVectors(snapTarget, nearestWorldPos);
        offset = this.snapManager.constrainTranslationOffset(offset, this.axis, this.space, s.pivotQuaternion);

        handle.position.copy(s.pivotPosition).add(offset);
        this.transformControls.update();
      }
    }

    const newPositions = extrusion.initialPositions.map(pos => pos.clone().add(offset));
    s.clip?.(newPositions);
    this.vertexEditor.transform.setVertexPositions(extrusion.newVertexIds, newPositions);
  }

  // Records the (already applied) extrusion on the history stack. Returns true if a command was added.
  commit() {
    const s = this.session;
    if (!s) return false;

    // Session started but nothing was extruded (e.g. gizmo click without drag).
    if (!s.extrusion) {
      this.endSession();
      return false;
    }

    const { object, mode, extrusion, selection } = s;
    this.vertexEditor.setObject(object);

    // Select the result first so the command can record it as the "after" state.
    ExtrudeOps.selectExtruded(this.editSelection, mode, extrusion);

    const command = ExtrudeOps.createCommand(this.editor, object, extrusion)
      .setSelectionStates(selection, this.editSelection.getSnapshot());
    this.editor.add(command);

    this.signals.editSelectionRefresh.dispatch();
    object.geometry.computeBoundingBox();
    object.geometry.computeBoundingSphere();

    this.endSession();
    return true;
  }

  // Moves the new geometry back to zero offset. Topology stays; call commit() afterwards to record it.
  cancel(handle) {
    const s = this.session;
    if (!s?.extrusion) return;

    this.vertexEditor.setObject(s.object);
    this.vertexEditor.transform.setVertexPositions(s.extrusion.newVertexIds, s.extrusion.initialPositions);

    if (handle) {
      handle.position.copy(s.pivotPosition);
      handle.quaternion.copy(s.pivotQuaternion);
      handle.scale.copy(s.pivotScale);
      handle.updateMatrixWorld(true);
    }
  }

  // Numeric input (updates the handle only; caller re-applies the session).
  // Pass a normal to extrude along it; otherwise the gizmo axis/space is used.
  numericTranslate(value, handle, normal = null) {
    const s = this.session;
    if (!s || !handle) return false;

    const offset = new THREE.Vector3();

    if (normal) {
      offset.copy(normal).multiplyScalar(value);
    } else {
      const axis = this.axis;
      if (axis === 'XYZ') offset.set(value, value, value);
      else if (axis === 'X') offset.x = value;
      else if (axis === 'Y') offset.y = value;
      else if (axis === 'Z') offset.z = value;
      else return false;

      if (this.space === 'local') offset.applyQuaternion(s.pivotQuaternion);
    }

    handle.position.copy(s.pivotPosition).add(offset);
    return true;
  }

  // Non-interactive API (no gizmo, no session).

  static readSelection(editSelection) {
    return {
      vertexIds: Array.from(editSelection.selectedVertexIds),
      edgeIds: Array.from(editSelection.selectedEdgeIds),
      faceIds: Array.from(editSelection.selectedFaceIds),
    };
  }

  /**
   * Duplicate the selection, build side faces, and delete the originals.
   * ids should be a consistent selection (faces + their edges + vertices), as editSelection holds.
   * vertexEditor must already be set to the object owning meshData.
   * Returns the extrusion record consumed by createCommand, or null for an unknown mode.
   */
  static buildExtrusion(vertexEditor, meshData, mode, { vertexIds, edgeIds, faceIds }) {
    if (!EXTRUDE_MODES.has(mode)) return null;

    const ids = mode === 'vertex' ? vertexIds : mode === 'edge' ? edgeIds : faceIds;
    if (!ids || ids.length === 0) return null;

    const regionIds = MeshDataRegion.expand(meshData, { vertexIds, edgeIds, faceIds }, 2);
    const beforeSnapshot = MeshDataRegion.snapshot(meshData, regionIds);

    const startElements = {
      startVertexId: meshData.nextVertexId,
      startEdgeId: meshData.nextEdgeId,
      startFaceId: meshData.nextFaceId,
    };

    const duplicate = vertexEditor.duplicate;
    const { mappedVertexIds, newVertexIds, newEdgeIds, newFaceIds } =
      mode === 'vertex' ? duplicate.duplicateSelectionVertices(vertexIds)
      : mode === 'edge' ? duplicate.duplicateSelectionEdges(edgeIds)
      : duplicate.duplicateSelectionFaces(faceIds);

    const initialPositions = vertexEditor.transform.getVertexPositions(newVertexIds);
    const boundaryEdges = vertexEditor.selection.getBoundaryEdges(vertexIds, edgeIds, faceIds);

    const deletedFaceIds = mode === 'face' ? new Set(faceIds) : null;

    const hasCapFace = ExtrudeOps.createSideFaces(vertexEditor, meshData, boundaryEdges, mappedVertexIds, deletedFaceIds);
    ExtrudeOps.connectIsolatedVertices(vertexEditor, meshData, vertexIds, edgeIds, mappedVertexIds);
    ExtrudeOps.deleteOriginal(vertexEditor, mode, { vertexIds, edgeIds, faceIds });

    return {
      mode,
      beforeSnapshot,
      startElements,
      mappedVertexIds,
      newVertexIds,
      newEdgeIds,
      newFaceIds,
      initialPositions,
      hasCapFace, // cap exists → numeric input extrudes along the face normal
    };
  }

  static faceTraverses(face, a, b) {
    const ids = face.vertexIds;
    const i = ids.indexOf(a);
    return i !== -1 && ids[(i + 1) % ids.length] === b;
  }

  static firstFace(meshData, edge, excluded) {
    if (!edge) return null;
    for (const fId of edge.faceIds) {
      if (excluded?.has(fId)) continue;
      const face = meshData.faces.get(fId);
      if (face) return face;
    }
    return null;
  }

  static createSideFaces(vertexEditor, meshData, boundaryEdges, mappedVertexIds, deletedFaceIds = null) {
    let hasCapFace = false;

    for (const edge of boundaryEdges) {
      const a = edge.v1Id, b = edge.v2Id;
      const na = mappedVertexIds.get(a), nb = mappedVertexIds.get(b);

      const quad = [a, b, nb, na];

      const cap = ExtrudeOps.firstFace(meshData, meshData.getEdge(na, nb), null);
      if (cap) {
        hasCapFace = true;
        if (!ExtrudeOps.faceTraverses(cap, na, nb)) quad.reverse();
      } else {
        const neighbor = ExtrudeOps.firstFace(meshData, meshData.getEdge(a, b), deletedFaceIds);
        if (neighbor && !ExtrudeOps.faceTraverses(neighbor, b, a)) quad.reverse();
      }

      vertexEditor.fill.createFaceFromVertices(quad);
    }

    return hasCapFace;
  }

  // Selected vertices not touched by a selected edge get an edge to their duplicate.
  static connectIsolatedVertices(vertexEditor, meshData, vertexIds, edgeIds, mappedVertexIds) {
    const connected = new Set();
    for (const edgeId of edgeIds) {
      const edge = meshData.edges.get(edgeId);
      if (!edge) continue;
      connected.add(edge.v1Id);
      connected.add(edge.v2Id);
    }

    for (const vId of vertexIds) {
      if (connected.has(vId)) continue;

      const vertexA = meshData.getVertex(vId);
      const vertexB = meshData.getVertex(mappedVertexIds.get(vId));
      if (vertexA && vertexB) vertexEditor.addEdge(vertexA, vertexB);
    }
  }

  static deleteOriginal(vertexEditor, mode, { vertexIds, edgeIds, faceIds }) {
    const del = vertexEditor.delete;
    if (mode === 'vertex') del.deleteSelectionVertices(vertexIds);
    else if (mode === 'edge') del.deleteSelectionEdges(edgeIds);
    else if (mode === 'face') del.deleteSelectionFaces(faceIds);
  }

  static selectExtruded(editSelection, mode, extrusion) {
    if (mode === 'vertex') editSelection.selectVertices(extrusion.newVertexIds);
    else if (mode === 'edge') editSelection.selectEdges(extrusion.newEdgeIds);
    else if (mode === 'face') editSelection.selectFaces(extrusion.newFaceIds);
  }

  /**
   * Build the undo command for an extrusion that is already applied to meshData.
   * Mutates extrusion.beforeSnapshot (captures new element ids), so call it once per extrusion.
   */
  static createCommand(editor, object, extrusion) {
    const meshData = object.userData.meshData;

    MeshDataRegion.captureNewElements(meshData, extrusion.startElements, extrusion.beforeSnapshot);
    const afterRegionIds = MeshDataRegion.idsOf(extrusion.beforeSnapshot);
    const afterSnapshot = MeshDataRegion.snapshot(meshData, afterRegionIds);

    return new ExtrudeCommand(editor, object, extrusion.beforeSnapshot, afterSnapshot);
  }

  // World-space average normal of the faces and a pivot orientation whose +Y follows it.
  static computeFaceNormalOrientation(object, faceIds) {
    const meshData = object?.userData?.meshData;
    if (!meshData) return null;

    const faceNormal = computeFacesAverageNormal(meshData, faceIds);
    if (!faceNormal) return null;

    const objectQuaternion = object.getWorldQuaternion(new THREE.Quaternion());
    const worldNormal = faceNormal.clone().applyQuaternion(objectQuaternion).normalize();
    const quaternion = new THREE.Quaternion().setFromUnitVectors(UP, worldNormal);

    return { worldNormal, quaternion };
  }

  static hasExtrudableSelection(editSelection) {
    const mode = editSelection.subSelectionMode;
    if (mode === 'vertex') return editSelection.selectedVertexIds.size > 0;
    if (mode === 'edge')   return editSelection.selectedEdgeIds.size > 0;
    if (mode === 'face')   return editSelection.selectedFaceIds.size > 0;
    return false;
  }
}