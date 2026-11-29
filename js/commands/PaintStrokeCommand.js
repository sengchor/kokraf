import { readTile, writeTile, TileRecorder } from '../texture/PaintTiles.js';

export class PaintStrokeCommand {
  static type = 'PaintStrokeCommand';

  static MAP_LABELS = {
    map: 'Base Color',
    metalnessMap: 'Metalness',
    roughnessMap: 'Roughness',
    normalMap: 'Normal',
  };

  /**
   * @param {Editor} editor
   * @param {THREE.Object3D} object
   * @param {string} paintMap
   * @param {Array<{x:number,y:number,w:number,h:number,before:Uint8ClampedArray,after:Uint8ClampedArray}>} tiles
   * @param {number} width
   * @param {number} height
   * @constructor
   */
  constructor(editor, object, paintMap, tiles, width, height) {
    this.editor = editor;
    this.objectUuid = object ? object.uuid : null;

    this.paintMap = paintMap || 'map';
    const label = PaintStrokeCommand.MAP_LABELS[this.paintMap] ?? this.paintMap;
    this.name = `Paint Stroke (${label})`;

    this.tiles = tiles || [];
    this.width = width ?? 0;
    this.height = height ?? 0;

    // Resolves once tiles loaded from JSON have been decoded.
    this.ready = Promise.resolve();

    // Cached result of toJSON().
    this._json = null;
  }

  execute() {
    this._apply('after');
  }

  undo() {
    this._apply('before');
  }

  _getMaterial(object) {
    if (!object) return null;

    const texturePainter = this.editor.modeManager?.texturePainter;
    if (texturePainter?.isActive && texturePainter.object === object && texturePainter.originalMaterial) {
      return texturePainter.originalMaterial;
    }

    return object.material;
  }

  _apply(which) {
    if (!this.tiles.length) return;

    const object = this.editor.objectByUuid(this.objectUuid);
    const texturePainter = this.editor.modeManager?.texturePainter;

    const material = this._getMaterial(object);
    const texture = material?.[this.paintMap];
    const canvas = texture?.image;

    if (!canvas || canvas.width !== this.width || canvas.height !== this.height) return;

    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    const painter = texturePainter?.object === object ? texturePainter.projectionPainter : null;
    const shared = painter?.canvas === canvas ? painter.imageData : null;

    for (const tile of this.tiles) {
      const pixels = tile[which];
      if (!pixels) continue;

      if (shared) writeTile(shared.data, shared.width, tile.x, tile.y, tile.w, tile.h, pixels);
      ctx.putImageData(new ImageData(pixels, tile.w, tile.h), tile.x, tile.y);
    }

    texture.needsUpdate = true;
    this.editor.signals.objectChanged.dispatch(object);
  }

  toJSON() {
    if (!this._json) this._json = this._serialize();
    return this._json;
  }

  _serialize() {
    const json = {
      type: PaintStrokeCommand.type,
      objectUuid: this.objectUuid,
      paintMap: this.paintMap,
      width: this.width,
      height: this.height,
      tiles: this.tiles.map(t => ({ x: t.x, y: t.y, w: t.w, h: t.h })),
      atlas: null,
      atlasCell: 0,
      atlasCols: 0,
    };

    if (!this.tiles.length) return json;

    const layout = PaintStrokeCommand._atlasLayout(this.tiles);
    const atlas = new ImageData(layout.width, layout.height);

    this.tiles.forEach((t, i) => {
      const { x, y, afterY } = PaintStrokeCommand._atlasSlot(layout, i);
      if (t.before) writeTile(atlas.data, layout.width, x, y, t.w, t.h, t.before);
      if (t.after) writeTile(atlas.data, layout.width, x, afterY, t.w, t.h, t.after);
    });

    const canvas = document.createElement('canvas');
    canvas.width = layout.width;
    canvas.height = layout.height;
    canvas.getContext('2d').putImageData(atlas, 0, 0);

    json.atlas = canvas.toDataURL();
    json.atlasCell = layout.cell;
    json.atlasCols = layout.cols;
    return json;
  }

  static _atlasLayout(tiles, cell = 0, cols = 0) {
    if (!cell) for (const t of tiles) cell = Math.max(cell, t.w, t.h);
    if (!cols) cols = Math.ceil(Math.sqrt(tiles.length));
    const rows = Math.ceil(tiles.length / cols);
    return { cell, cols, rows, width: cols * cell, height: rows * cell * 2 };
  }

  static _atlasSlot(layout, i) {
    const x = (i % layout.cols) * layout.cell;
    const y = Math.floor(i / layout.cols) * layout.cell;
    return { x, y, afterY: y + layout.rows * layout.cell };
  }

  static fromJSON(editor, json) {
    if (!json || json.type !== PaintStrokeCommand.type) return null;

    const command = new PaintStrokeCommand(editor, null, json.paintMap, [], json.width, json.height);
    command.objectUuid = json.objectUuid;

    if (json.atlas && Array.isArray(json.tiles)) {
      // Already in the current format: reuse it as-is when saving again.
      command._json = json;

      command.ready = PaintStrokeCommand._dataURLToImageData(json.atlas).then(atlas => {
        if (!atlas) return;
        const layout = PaintStrokeCommand._atlasLayout(json.tiles, json.atlasCell, json.atlasCols);
        command.tiles = json.tiles.map((t, i) => {
          const { x, y, afterY } = PaintStrokeCommand._atlasSlot(layout, i);
          return {
            x: t.x, y: t.y, w: t.w, h: t.h,
            before: readTile(atlas.data, atlas.width, x, y, t.w, t.h),
            after: readTile(atlas.data, atlas.width, x, afterY, t.w, t.h),
          };
        });
      });
    } else if (Array.isArray(json.tiles)) {
      // Per-tile data URLs (earlier tile format).
      command.ready = Promise.all(json.tiles.map(async t => ({
        x: t.x, y: t.y, w: t.w, h: t.h,
        before: (await PaintStrokeCommand._dataURLToImageData(t.before))?.data ?? null,
        after: (await PaintStrokeCommand._dataURLToImageData(t.after))?.data ?? null,
      }))).then(tiles => { command.tiles = tiles; });
    } else if (json.beforeImage || json.afterImage) {
      // Old format: full-canvas before/after → convert to tiles.
      command.ready = Promise.all([
        PaintStrokeCommand._dataURLToImageData(json.beforeImage),
        PaintStrokeCommand._dataURLToImageData(json.afterImage),
      ]).then(([before, after]) => {
        if (!before || !after) return;
        command.width = after.width;
        command.height = after.height;
        command.tiles = TileRecorder.diff(before, after);
      });
    }

    if (!command._json) {
      command._json = json;
      command.ready = command.ready.then(() => { command._json = null; }, () => {});
    }

    return command;
  }

  static _dataURLToImageData(dataURL) {
    if (!dataURL) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        resolve(ctx.getImageData(0, 0, img.width, img.height));
      };
      img.onerror = reject;
      img.src = dataURL;
    });
  }
}