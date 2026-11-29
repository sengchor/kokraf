export const TILE_SIZE = 64;

export function readTile(data, imgWidth, x, y, w, h, out = new Uint8ClampedArray(w * h * 4)) {
  const rowBytes = w * 4;
  for (let r = 0; r < h; r++) {
    const src = ((y + r) * imgWidth + x) * 4;
    out.set(data.subarray(src, src + rowBytes), r * rowBytes);
  }
  return out;
}

export function writeTile(data, imgWidth, x, y, w, h, pixels) {
  const rowBytes = w * 4;
  for (let r = 0; r < h; r++) {
    const dst = ((y + r) * imgWidth + x) * 4;
    data.set(pixels.subarray(r * rowBytes, (r + 1) * rowBytes), dst);
  }
}

function arraysEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function regionEqual(a, b, imgWidth, x, y, w, h) {
  for (let r = 0; r < h; r++) {
    let i = ((y + r) * imgWidth + x) * 4;
    const end = i + w * 4;
    for (; i < end; i++) if (a[i] !== b[i]) return false;
  }
  return true;
}

export class TileRecorder {
  constructor(width, height, tileSize = TILE_SIZE) {
    if ((tileSize & (tileSize - 1)) !== 0) {
      throw new Error('TileRecorder: tileSize must be a power of two');
    }
    this.width = width;
    this.height = height;
    this.tileSize = tileSize;
    this.shift = Math.log2(tileSize);
    this.cols = Math.ceil(width / tileSize);
    this.rows = Math.ceil(height / tileSize);

    this._flags = new Uint8Array(this.cols * this.rows);
    this._before = new Map();
  }

  get isEmpty() {
    return this._before.size === 0;
  }

  touch(data, px, py) {
    const i = (py >> this.shift) * this.cols + (px >> this.shift);
    if (this._flags[i] === 1) return;
    this._flags[i] = 1;

    const { x, y, w, h } = this._rect(i);
    this._before.set(i, readTile(data, this.width, x, y, w, h));
  }

  _rect(i) {
    const tx = i % this.cols;
    const ty = (i / this.cols) | 0;
    const x = tx * this.tileSize;
    const y = ty * this.tileSize;
    return {
      x, y,
      w: Math.min(this.tileSize, this.width - x),
      h: Math.min(this.tileSize, this.height - y),
    };
  }

  finish(data) {
    const tiles = [];
    for (const [i, before] of this._before) {
      const { x, y, w, h } = this._rect(i);
      const after = readTile(data, this.width, x, y, w, h);
      if (!arraysEqual(before, after)) tiles.push({ x, y, w, h, before, after });
    }
    this._reset();
    return tiles;
  }

  revert(data) {
    for (const [i, before] of this._before) {
      const { x, y, w, h } = this._rect(i);
      writeTile(data, this.width, x, y, w, h, before);
    }
    this._reset();
  }

  _reset() {
    this._before.clear();
    this._flags.fill(0);
  }

  static diff(before, after, tileSize = TILE_SIZE) {
    const { width, height } = after;
    const tiles = [];

    for (let y = 0; y < height; y += tileSize) {
      const h = Math.min(tileSize, height - y);
      for (let x = 0; x < width; x += tileSize) {
        const w = Math.min(tileSize, width - x);
        if (regionEqual(before.data, after.data, width, x, y, w, h)) continue;
        tiles.push({
          x, y, w, h,
          before: readTile(before.data, width, x, y, w, h),
          after: readTile(after.data, width, x, y, w, h),
        });
      }
    }
    return tiles;
  }
}