// Shared layout of the UHD texture tiles: a 4x4 grid over a plate-carrée map
// (16384x8192 as 4096x2048 tiles; 90° x 45° each). Column 0 is the map's left
// edge, row 0 its bottom edge, matching the files scripts/*.mjs write.

import * as THREE from 'three/webgpu';
import { uniform, uv, vec2 } from 'three/tsl';

export const GRID = { cols: 4, rows: 4 } as const;

/** Every (column, row) of the grid. */
export const ALL_TILES: [number, number][] = Array.from({ length: GRID.cols * GRID.rows }, (_, k) => [k % GRID.cols, Math.floor(k / GRID.cols)]);

/**
 * UVs for one patch of geometry. Local UVs run 0..1 across the patch; this maps
 * them into whichever texture the patch currently holds: the whole map (lower
 * tiers) or the patch's own tile (UHD), so tiers swap without new geometry.
 */
export class PatchUv {
  private readonly scale = uniform(new THREE.Vector2());
  private readonly offset = uniform(new THREE.Vector2());
  private readonly globalOffset = uniform(new THREE.Vector2());
  /** texture coordinates for the current source */
  readonly node = uv().mul(this.scale).add(this.offset);
  /** coordinates over the whole map, for textures that always span it */
  readonly global = uv().div(vec2(GRID.cols, GRID.rows)).add(this.globalOffset);

  constructor(
    readonly c: number,
    readonly r: number,
  ) {
    // Keep patch coordinates in a uniform (not a shader literal) so all 16 patches share one pipeline.
    this.globalOffset.value.set(c / GRID.cols, r / GRID.rows);
    this.useFullMap();
  }

  useFullMap() {
    this.scale.value.set(1 / GRID.cols, 1 / GRID.rows);
    this.offset.value.set(this.c / GRID.cols, this.r / GRID.rows);
  }

  useTile() {
    this.scale.value.set(1, 1);
    this.offset.value.set(0, 0);
  }
}

/**
 * Loads an image texture and decodes its pixels off the main thread (`img.decode()`)
 * before returning the Texture, avoiding synchronous JPEG decoding stalls on first GPU upload.
 */
export async function loadImageTexture(url: string, opts: { srgb?: boolean; anisotropy?: number } = {}): Promise<THREE.Texture> {
  const img = new Image();
  img.decoding = 'async';
  img.crossOrigin = 'anonymous';
  const loaded = new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error(`Failed to load image: ${url}`));
  });
  img.src = url;
  await loaded;
  if (typeof img.decode === 'function') await img.decode().catch(() => {});
  const tex = new THREE.Texture(img);
  tex.colorSpace = opts.srgb === false ? THREE.NoColorSpace : THREE.SRGBColorSpace;
  tex.anisotropy = opts.anisotropy ?? 8;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Serializes GPU-heavy commits (texture swaps, UHD tiles) to at most one per
 * animation frame so multiple assets finishing simultaneously never burst uploads
 * in a single frame.
 */
export class FramePacer {
  private tail = Promise.resolve();

  schedule(fn: () => void): Promise<void> {
    const next = this.tail.then(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            try {
              fn();
            } finally {
              resolve();
            }
          });
        }),
    );
    this.tail = next.catch(() => {});
    return next;
  }
}

/**
 * Runs `load` over tiles in priority order, a few at a time. A tile that fails
 * keeps its lower-resolution texture; the rest still load. Resolves to the
 * number of failures.
 */
export async function loadInOrder<T>(tiles: [number, number][], load: (c: number, r: number) => Promise<T>, concurrency = 4): Promise<number> {
  let next = 0;
  let failed = 0;
  const worker = async () => {
    while (next < tiles.length) {
      const [c, r] = tiles[next++];
      await load(c, r).catch(() => failed++);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return failed;
}
