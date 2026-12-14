import { matchesShortcut } from '../utils/FormatLabel.js';

export class KeyHandler {
  constructor(editor) {
    this.editor = editor;
    this.signals = editor.signals;
    this.config = editor.config;
    this.shortcuts = null;
    this.currentMode = 'object';
    this.previousMode = null;
    this.hoverEl = null;

    this.keysPressed = {};
    this.lastKey = null;
    this.lastKeyTime = 0;
    this.doubleTapThreshold = 300;
    this.isTransformDragging = false;
    this.disabled = false;

    this.activeInteraction = null;
    
    this.init();
    this.setupListeners();
  }

  async init() {
    await this.config.loadSettings();
    this.shortcuts = this.config.get('shortcuts');

    window.addEventListener('keydown', (e) => this.onKeyDown(e));
    window.addEventListener('keyup', (e) => this.onKeyUp(e));
    window.addEventListener('blur', () => {
      this.signals.multiSelectChanged.dispatch(false);
    });
    window.addEventListener('pointermove', (e) => {
      this.hoverEl = e.target;
    }, { passive: true, capture: true });
    document.addEventListener('pointerleave', () => {
      this.hoverEl = null;
    });
  }

  setupListeners() {
    this.signals.modeChanged.add((newMode) => {
      this.currentMode = newMode;
    });

    this.signals.transformDragStarted.add(() => {
      this.isTransformDragging = true;
    });

    this.signals.transformDragEnded.add(() => {
      this.isTransformDragging = false;
    });

    this.signals.disableKeyHandler.add((disabled) => {
      this.disabled = disabled;
    })
  }

  onKeyDown(event) {
    if (this.disabled) return;

    if (event.target.tagName === 'INPUT' || event.target.tagName === 'TEXTAREA') {
      return;
    }
    const key = event.key.toLowerCase();
    if (this.isTransformDragging && key !== this.lastKey) return;

    // Prevent the active element from consuming keyboard shortcuts
    if (document.activeElement) {
      document.activeElement.blur();
    }

    if (event.repeat) return;

    let handled = false;

    /* ---------- Global shortcuts ---------- */
    if (matchesShortcut(event, 'ctrl+s')) {
      event.preventDefault();
      this.signals.cloudSaveRequested.dispatch();
      return;
    } else if (event.key === 'Shift') {
      this.signals.multiSelectChanged.dispatch(true);
      handled = true;
    } else if (matchesShortcut(event, this.shortcuts['undo'])) {
      this.editor.undo();
      handled = true;
    } else if (matchesShortcut(event, this.shortcuts['redo'])) {
      this.editor.redo();
      handled = true;
    } else if (matchesShortcut(event, this.shortcuts['select'])) {
      this.editor.toolbar.setActiveTool('select');
      handled = true;
    } else if (matchesShortcut(event, this.shortcuts['translate']) && this.currentMode !== 'paint') {
      const now = performance.now();
      const isDoubleTap = this.isDoubleTap(this.shortcuts['translate'], now);
      
      if (this.currentMode === 'edit' && isDoubleTap) {
        this.signals.editCancelTransform.dispatch();
        this.editor.toolbar.setActiveTool('edge-slide');
        this.signals.editEdgeSlideStart.dispatch();
      } else {
        this.editor.toolbar.setActiveTool('move');
        this.currentMode === 'object'
          ? this.signals.objectTransformStart.dispatch('translate')
          : this.signals.editTransformStart.dispatch('translate');
      }

      this.lastKey = this.shortcuts['translate'];
      this.lastKeyTime = now;

      handled = true;
    } else if (matchesShortcut(event, this.shortcuts['rotate']) && this.currentMode !== 'paint') {
      this.editor.toolbar.setActiveTool('rotate');
      this.currentMode === 'object'
        ? this.signals.objectTransformStart.dispatch('rotate')
        : this.signals.editTransformStart.dispatch('rotate');
      handled = true;
    } else if (matchesShortcut(event, this.shortcuts['scale']) && this.currentMode !== 'paint') {
      this.editor.toolbar.setActiveTool('scale');
      this.currentMode === 'object'
        ? this.signals.objectTransformStart.dispatch('scale')
        : this.signals.editTransformStart.dispatch('scale');
      handled = true;
    } else if (matchesShortcut(event, this.shortcuts['focusOrigin'])) {
      this.signals.originFocused.dispatch(true);
      handled = true;
    }

    /* ---------- Object mode ---------- */
    if (this.currentMode === 'object') {
      if (event.key === 'Tab') {
        event.preventDefault();
        if (document.activeElement && document.activeElement.blur) {
          document.activeElement.blur();
        }
        this.signals.switchMode.dispatch('edit');
        this.previousMode = 'object';
        return;
      } else if (matchesShortcut(event, 'ctrl+c')) {
        this.signals.objectsCopied.dispatch();
        handled = true;
      } else if (matchesShortcut(event, 'ctrl+v')) {
        this.signals.objectsPasted.dispatch();
        handled = true;
      } else if (event.key === 'Delete') {
        this.signals.objectDeleted.dispatch();
        handled = true;
      } else if (matchesShortcut(event, this.shortcuts['focusSelected'])) {
        this.signals.objectFocused.dispatch();
        handled = true;
      } else if (matchesShortcut(event, this.shortcuts['duplicate'])) {
        this.signals.objectDuplicated.dispatch();
        handled = true;
      } else if (matchesShortcut(event, this.shortcuts['join'])) {
        event.preventDefault();
        this.signals.objectJoined.dispatch();
        handled = true;
      } else if (matchesShortcut(event, this.shortcuts['selectAll'])) {
        this.signals.objectSelectAll.dispatch();
        handled = true;
      } else if (matchesShortcut(event, this.shortcuts['hideSelected'])) {
        this.signals.hideSelected.dispatch();
        handled = true;
      } else if (matchesShortcut(event, this.shortcuts['hideUnselected'])) {
        this.signals.hideUnselected.dispatch();
        handled = true;
      } else if (matchesShortcut(event, this.shortcuts['unhideAll'])) {
        this.signals.unhideAll.dispatch();
        handled = true;
      }
    }

    /* ---------- Edit mode ---------- */
    if (this.currentMode === 'edit') {
      if (event.key === 'Tab') {
        event.preventDefault();
        if (document.activeElement && document.activeElement.blur) {
          document.activeElement.blur();
        }
        this.signals.switchMode.dispatch(this.previousMode || 'object');
        return;
      } else if (matchesShortcut(event, this.shortcuts['select'])) {
        this.editor.toolbar.setActiveTool('select');
        handled = true;
      } else if (matchesShortcut(event, this.shortcuts['createFace'])) {
        this.signals.createElementFromVertices.dispatch();
        handled = true;
      } else if (matchesShortcut(event, this.shortcuts['separate'])) {
        this.signals.separateSelection.dispatch();
        handled = true;
      } else if (matchesShortcut(event, this.shortcuts['extrude'])) {
        this.editor.toolbar.setActiveTool('extrude');
        this.signals.editExtrudeStart.dispatch();
        handled = true;
      } else if (matchesShortcut(event, this.shortcuts['loopcut'])) {
        this.editor.toolbar.setActiveTool('loopcut');
        handled = true;
      } else if (matchesShortcut(event, this.shortcuts['knife'])) {
        this.editor.toolbar.setActiveTool('knife');
        handled = true;
      } else if (matchesShortcut(event, this.shortcuts['duplicate'])) {
        this.editor.toolbar.setActiveTool('select');
        this.signals.duplicateSelection.dispatch();
        handled = true;
      } else if (matchesShortcut(event, this.shortcuts['split'])) {
        this.signals.splitSelection.dispatch();
        handled = true;
      } else if (matchesShortcut(event, this.shortcuts['selectAll'])) {
        this.signals.editSelectAll.dispatch();
        handled = true;
      } else if (matchesShortcut(event, this.shortcuts['focusSelected'])) {
        this.signals.vertexFocused.dispatch();
        handled = true;
      } else if (matchesShortcut(event, this.shortcuts['bevel'])) {
        this.editor.toolbar.setActiveTool('bevel');
        this.signals.editBevelStart.dispatch();
        handled = true;
      } else if (matchesShortcut(event, this.shortcuts['inset'])) {
        this.editor.toolbar.setActiveTool('inset');
        this.signals.editInsetStart.dispatch();
        handled = true;
      } else if (matchesShortcut(event, this.shortcuts['selectLinked'])) {
        this.signals.mouseSelectLinked.dispatch();
        handled = true;
      }
    }

    /* ---------- UV mode ---------- */
    if (this.currentMode === 'uv') {
      if (event.key === 'Tab') {
        event.preventDefault();
        if (document.activeElement && document.activeElement.blur) {
          document.activeElement.blur();
        }
        this.signals.switchMode.dispatch('edit');
        this.previousMode = 'uv';
        } else if (matchesShortcut(event, this.shortcuts['markSeam'])) {
          this.signals.setSeam.dispatch(true);
          handled = true;
        } else if (matchesShortcut(event, this.shortcuts['selectAll'])) {
          this.signals.editSelectAll.dispatch();
          handled = true;
        } else if (matchesShortcut(event, this.shortcuts['focusSelected'])) {
          if (this.getHoverContext() === 'viewport') {
            this.signals.vertexFocused.dispatch();
          } else {
            this.signals.uvFocused.dispatch();
          }
          handled = true;
        } else if (matchesShortcut(event, this.shortcuts['selectLinked'])) {
          const context = this.getHoverContext();

          if (context === 'uv') {
            this.signals.mouseUVSelectLinked.dispatch();
            handled = true;
          } else if (context === 'viewport') {
            this.signals.mouseSelectLinked.dispatch();
            handled = true;
          }
        }
    }

    /* ---------- Texture Paint ---------- */
    if (this.currentMode === 'paint') {
      if (event.key === 'Tab') {
        event.preventDefault();
        if (document.activeElement && document.activeElement.blur) {
          document.activeElement.blur();
        }
        this.signals.switchMode.dispatch('edit');
        this.previousMode = 'paint';
      }
    }

    if (handled) {
      event.preventDefault();

      // Blur only when we actually used the shortcut
      if (document.activeElement && document.activeElement !== document.body) {
        document.activeElement.blur();
      }
    }
  }

  onKeyUp(event) {
    if (!event.key) return;

    const key = event.key.toLowerCase();
    delete this.keysPressed[key];

    if (event.key === 'Shift') {
      this.signals.multiSelectChanged.dispatch(false);
    }
  }

  dispose() {
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
  }

  startInteraction(type) {
    if (this.activeInteraction) return false;

    this.activeInteraction = type;
    return true;
  }

  endInteraction(type) {
    if (this.activeInteraction !== type) return;
    this.activeInteraction = null;
  }

  isDoubleTap(key, now) {
    return this.lastKey === key && (now - this.lastKeyTime) < this.doubleTapThreshold;
  }

  getHoverContext() {
    const el = this.hoverEl;
    if (!el?.closest) return null;
    if (el.closest('#uv-canvas')) return 'uv';
    if (el.closest('#three-canvas')) return 'viewport';
    return null;
  }
}