import { SwitchModeCommand } from '../commands/SwitchModeCommand.js';
import { SetEditSelectionCommand } from '../commands/SetEditSelectionCommand.js';
import { SequentialMultiCommand } from '../commands/SequentialMultiCommand.js';
import { SetUVsCommand } from '../commands/SetUVsCommand.js';
import { TexturePainter } from '../texture/TexturePainter.js';
 
export const MODES = {
  object: { label: 'Object Mode',   requiresMesh: false },
  edit:   { label: 'Edit Mode',     requiresMesh: true },
  uv:     { label: 'UV Mode',       requiresMesh: true },
  paint:  { label: 'Texture Paint', requiresMesh: true },
};

export default class ModeManager {
  constructor(editor) {
    this.editor = editor;
    this.signals = editor.signals;
    this.selection = editor.selection;
    this.editSelection = editor.editSelection;
    this.editHelpers = editor.editHelpers;
 
    this.currentMode = 'object';
    this.texturePainter = null;
    this.savedPaintMap = 'map';
 
    this._paintAttachToken = 0;

    // Async paint-mode preparation (UV unwrap) in flight
    this._switchToken = 0;
    this._pendingPaint = null;

    this.signals.emptyScene.add(() => this.reset());
  }

  _getPainter() {
    if (!this.texturePainter) {
      this.texturePainter = new TexturePainter(this.editor);
    }
    return this.texturePainter;
  }

  _cancelPendingSwitch() {
    this._switchToken++;
    if (this._pendingPaint) {
      this._pendingPaint = null;
      this.texturePainter?.clearPrepared();
    }
  }

  get paintMap() {
    return this.texturePainter?.paintMap || this.savedPaintMap;
  }

  setPaintMap(map) {
    this.savedPaintMap = map;
    if (this.texturePainter) {
      this.texturePainter.setPaintMap(map);
    }
  }

  isValidMesh(object) {
    return !!object?.isMesh && !object.userData?.isImageRef;
  }

  resolveTarget(newMode) {
    const def = MODES[newMode];

    if (this.currentMode === 'object' && def?.requiresMesh) {
      const selected = this.selection.selectedObjects;
      if (selected.length !== 1) {
        return { object: null, reason: `Please select one mesh to enter ${def.label}.` };
      }
      return { object: selected[0], reason: null };
    }

    return { object: this.editSelection.editedObject, reason: null };
  }

  canEnter(newMode) {
    const def = MODES[newMode];
    if (!def) {
      return { ok: false, object: null, reason: `Unknown mode: ${newMode}` };
    }

    const { object, reason } = this.resolveTarget(newMode);
    if (reason) {
      return { ok: false, object, reason };
    }

    if (def.requiresMesh && !this.isValidMesh(object)) {
      return { ok: false, object, reason: 'No mesh selected. Please select a mesh object.' };
    }

    return { ok: true, object, reason: null };
  }

  requestMode(newMode) {
    if (newMode === this.currentMode) {
      return { ok: true, object: this.editSelection.editedObject, reason: null };
    }

    // Already unwrapping for paint mode, ignore repeated requests
    if (newMode === 'paint' && this._pendingPaint) {
      return { ok: true, object: this._pendingPaint.object, reason: null };
    }

    const result = this.canEnter(newMode);
    if (!result.ok) {
      alert(result.reason);
      return result;
    }

    this._executeSwitch(result.object, newMode);

    return result;
  }

  async switchTo(newMode, object = null) {
    const def = MODES[newMode];
    if (!def) throw new Error(`Unknown mode: ${newMode}`);

    if (!def.requiresMesh) {
      if (this.currentMode === newMode) return false;
      return this._executeSwitch(this.editSelection.editedObject, newMode);
    }

    if (!this.isValidMesh(object)) {
      const label = object ? object.name || object.uuid : 'nothing';
      throw new Error(`${def.label} needs a mesh, got ${label}.`);
    }

    if (this.currentMode === newMode && this.editSelection.editedObject === object) {
      return false;
    }

    return this._executeSwitch(object, newMode);
  }

  _executeSwitch(object, newMode) {
    this._cancelPendingSwitch();
    const token = this._switchToken;

    if (newMode === 'paint') {
      return this._executePaintSwitch(object, token);
    }

    this._commitSwitch(object, newMode);
    return Promise.resolve(true);
  }

  async _executePaintSwitch(object, token) {
    const painter = this._getPainter();
    this._pendingPaint = { object, token };

    let prep;
    try {
      prep = await painter.preparePaint(object);
    } catch (err) {
      if (token === this._switchToken) {
        this._pendingPaint = null;
        alert(err.message);
      }
      return false;
    }

    // Another switch / reset / load happened, or the object was deleted while unwrapping
    if (token !== this._switchToken || !this.editor.objectByUuid(object.uuid)) {
      if (token === this._switchToken) this._pendingPaint = null;
      painter.clearPrepared();
      return false;
    }

    this._pendingPaint = null;

    const extra = [];

    if (prep.uvChange) {
      const { newUVs, oldUVs } = prep.uvChange;
      extra.push(() => new SetUVsCommand(this.editor, object, newUVs, oldUVs));
    }

    this._commitSwitch(object, 'paint', extra);
    return true;
  }

  _commitSwitch(object, newMode, extraFactories = []) {
    const previousMode = this.currentMode;
    const paintMap = this.paintMap;
    const makeSwitch = () =>
      new SwitchModeCommand(this.editor, object, newMode, previousMode, paintMap);

    const editedObject = this.editSelection.editedObject;
    const before = this.editSelection.getSnapshot();
    const hasSelection = !!editedObject && (
      before.vertexIds.length > 0 ||
      before.edgeIds.length > 0 ||
      before.faceIds.length > 0
    );

    const factories = [];

    if (hasSelection) {
      const empty = { vertexIds: [], edgeIds: [], faceIds: [] };
      factories.push(() => new SetEditSelectionCommand(this.editor, editedObject, empty, before));
    }

    factories.push(...extraFactories, makeSwitch);

    if (factories.length === 1) {
      this.editor.execute(makeSwitch());
      return;
    }

    const multi = new SequentialMultiCommand(this.editor, 'Switch Mode');
    for (const factory of factories) multi.add(factory);

    this.editor.execute(multi);
  }

  setMode(newMode, object = null, { paintMap = this.paintMap } = {}) {
    switch (newMode) {
      case 'edit':
        this._enterEdit(object);
        break;

      case 'uv':
        this._enterUV(object);
        break;

      case 'paint':
        this._enterPaint(object, paintMap);
        break;

      default:
        newMode = 'object';
        this._enterObject();
        break;
    }

    this.currentMode = newMode;
    this.signals.modeChanged.dispatch(newMode);
  }

  reset() {
    this._cancelPendingSwitch();

    this.editSelection.setSubSelectionMode('vertex');
    this.signals.subSelectionModeChanged.dispatch('vertex');

    this.setPaintMap('map');
    this.setMode('object');
  }

  _removeEditHelpers() {
    if (this.editHelpers) {
      this.editHelpers.removeVertexPoints();
      this.editHelpers.removeEdgeLines();
    }
  }

  _detachPainter() {
    this._paintAttachToken++;
    if (this.texturePainter) {
      this.texturePainter.detach();
    }
  }

  _enterObject() {
    this.selection.enable = true;
    this.editSelection.enable = false;

    this._removeEditHelpers();

    if (this.editSelection.editedObject) {
      this.editSelection.clearSelection();
      this.editSelection.editedObject = null;
    }

    this._detachPainter();

    this.selection.setHighlightVisible(true);
    this.signals.objectSelected.dispatch(this.selection.selectedObjects);
  }

  _enterEdit(object) {
    this._enterObjectEdit(object);
  }

  _enterUV(object) {
    this._enterObjectEdit(object);
  }

  _enterObjectEdit(object) {
    this.selection.enable = false;
    this.editSelection.enable = true;
    this.selection.setHighlightVisible(false);

    this.editSelection.editedObject = object;
    this.signals.editSelectionRefresh.dispatch();
    this.editSelection.clearSelection();

    this._detachPainter();

    this.signals.objectSelected.dispatch([object]);
    this.signals.setEditObjectPanel.dispatch(object);
  }

  _enterPaint(object, paintMap = 'map') {
    this.selection.enable = false;
    this.editSelection.enable = false;
    this.selection.setHighlightVisible(false);

    this._removeEditHelpers();

    this.editSelection.editedObject = object;
    this.editSelection.clearSelection();

    const token = ++this._paintAttachToken;
    const painter = this._getPainter();

    painter.attach(object)
      .then(() => {
        if (token !== this._paintAttachToken) {
          if (this.currentMode !== 'paint') painter.detach();
          return;
        }

        if (paintMap && paintMap !== painter.paintMap) {
          painter.setPaintMap(paintMap);
        }
      })
      .catch((err) => {
        if (token !== this._paintAttachToken) return;

        alert(err.message);
        this.setMode('object');
      });

    this.signals.objectSelected.dispatch([object]);
    this.signals.setPaintObjectPanel.dispatch(object);
  }

  toJSON() {
    return {
      mode: this.currentMode,
      editedObjectUuid: this.editSelection.editedObject?.uuid || null,
      subSelectionMode: this.editSelection.subSelectionMode || 'vertex',
      paintMap: this.paintMap,
    };
  }

  fromJSON(json) {
    this._cancelPendingSwitch();

    if (!json) {
      this.setMode('object');
      return;
    }

    const subMode = json.subSelectionMode || 'vertex';
    this.savedPaintMap = json.paintMap || 'map';

    this.editSelection.setSubSelectionMode(subMode);
    this.signals.subSelectionModeChanged.dispatch(subMode);

    const def = MODES[json.mode];
    const object = json.editedObjectUuid
      ? this.editor.objectByUuid(json.editedObjectUuid) : null;

    if (def?.requiresMesh && this.isValidMesh(object)) {
      if (this.selection.selectedObjects.length === 0) {
        this.selection.setSelection([object]);
      }
      this.setMode(json.mode, object, { paintMap: this.savedPaintMap });
    } else {
      this.setMode('object');
    }
  }
}