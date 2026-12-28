// Builds procedural SmallMoon meshes off the main thread.
// Caches the welded unit icosphere once and uses dot-product culling before
// Math.acos() so each moon computes in a few milliseconds without ever stalling
// the animation loop.

import * as THREE from 'three';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';

const DEG = Math.PI / 180;

export interface SmallMoonJob {
  id: number;
  radii: [number, number, number];
  seed: number;
  bigCrater?: { lat: number; lon: number; radiusKm: number };
}

export interface SmallMoonResult {
  id: number;
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
}

let cachedUnit: { dirs: Float32Array; indices: Uint32Array } | null = null;

function unitIcosphere() {
  if (cachedUnit) return cachedUnit;
  const g = mergeVertices(new THREE.IcosahedronGeometry(1, 64).deleteAttribute('normal').deleteAttribute('uv'));
  const pos = g.attributes.position as THREE.BufferAttribute;
  const count = pos.count;
  const dirs = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const inv = 1 / Math.hypot(x, y, z);
    dirs[3 * i] = x * inv;
    dirs[3 * i + 1] = y * inv;
    dirs[3 * i + 2] = z * inv;
  }
  const idx = g.index!;
  const indices = new Uint32Array(idx.count);
  for (let i = 0; i < idx.count; i++) indices[i] = idx.getX(i);
  g.dispose();
  cachedUnit = { dirs, indices };
  return cachedUnit;
}

function buildMoon(job: SmallMoonJob): SmallMoonResult {
  const { dirs, indices: baseIndices } = unitIcosphere();
  const { radii, seed, bigCrater } = job;
  const count = dirs.length / 3;

  // deterministic craters: power-law sizes, many small, few large
  let state = Math.floor(seed * 1e6) || 1;
  const rand = () => ((state = (state * 16807) % 2147483647) - 1) / 2147483646;
  const nCraters = bigCrater ? 341 : 340;
  const cx = new Float32Array(nCraters);
  const cy = new Float32Array(nCraters);
  const cz = new Float32Array(nCraters);
  const cInvR = new Float32Array(nCraters);
  const cDepth = new Float32Array(nCraters);
  const cCosLim = new Float32Array(nCraters);

  const mean = (radii[0] + radii[1] + radii[2]) / 3;
  for (let i = 0; i < 340; i++) {
    const z = rand() * 2 - 1, t = rand() * Math.PI * 2, q = Math.sqrt(1 - z * z);
    const r = 0.045 + 0.3 * Math.pow(rand(), 5);
    cx[i] = q * Math.cos(t);
    cy[i] = q * Math.sin(t);
    cz[i] = z;
    cInvR[i] = 1 / r;
    cDepth[i] = r * 0.16;
    cCosLim[i] = Math.cos(Math.min(Math.PI, 1.8 * r));
  }
  if (bigCrater) {
    const la = bigCrater.lat * DEG, lo = bigCrater.lon * DEG;
    const r = bigCrater.radiusKm / mean;
    cx[340] = Math.cos(la) * Math.cos(lo);
    cy[340] = Math.cos(la) * Math.sin(lo);
    cz[340] = Math.sin(la);
    cInvR[340] = 1 / r;
    cDepth[340] = r * 0.28;
    cCosLim[340] = Math.cos(Math.min(Math.PI, 1.8 * r));
  }

  // broad lumps, then smaller ones
  const lx = new Float32Array(10), ly = new Float32Array(10), lz = new Float32Array(10);
  const lph = new Float32Array(10), la = new Float32Array(10);
  for (let i = 0; i < 10; i++) {
    const f = i < 4 ? 2.2 : i < 7 ? 4.5 : 9;
    let kx = rand() - 0.5, ky = rand() - 0.5, kz = rand() - 0.5;
    const kl = f / (Math.hypot(kx, ky, kz) || 1);
    lx[i] = kx * kl;
    ly[i] = ky * kl;
    lz[i] = kz * kl;
    lph[i] = rand() * 6.28;
    la[i] = (0.11 / f) * (0.6 + 0.8 * rand());
  }

  const positions = new Float32Array(count * 3);
  const rx = radii[0], ry = radii[1], rz = radii[2];
  for (let i = 0; i < count; i++) {
    const o = 3 * i;
    const dx = dirs[o], dy = dirs[o + 1], dz = dirs[o + 2];
    let h = 0;
    for (let l = 0; l < 10; l++) {
      h += la[l] * Math.sin(dx * lx[l] + dy * ly[l] + dz * lz[l] + lph[l]);
    }
    for (let c = 0; c < nCraters; c++) {
      const dot = dx * cx[c] + dy * cy[c] + dz * cz[c];
      if (dot < cCosLim[c]) continue;
      const x = Math.acos(dot > 1 ? 1 : dot) * cInvR[c];
      if (x > 1.8) continue;
      const d = cDepth[c];
      if (x < 1) {
        const t = 1 - x * x;
        h -= d * t * t;
      }
      const rim = (x - 1) / 0.28;
      h += d * 0.28 * Math.exp(-(rim * rim));
    }
    const s = 1 + h;
    positions[o] = dx * rx * s;
    positions[o + 1] = dy * ry * s;
    positions[o + 2] = dz * rz * s;
  }

  // compute smooth vertex normals directly (matches BufferGeometry.computeVertexNormals)
  const normals = new Float32Array(count * 3);
  const triCount = baseIndices.length;
  for (let i = 0; i < triCount; i += 3) {
    const ia = baseIndices[i] * 3, ib = baseIndices[i + 1] * 3, ic = baseIndices[i + 2] * 3;
    const ax = positions[ia], ay = positions[ia + 1], az = positions[ia + 2];
    const abx = positions[ib] - ax, aby = positions[ib + 1] - ay, abz = positions[ib + 2] - az;
    const acx = positions[ic] - ax, acy = positions[ic + 1] - ay, acz = positions[ic + 2] - az;
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    normals[ia] += nx; normals[ia + 1] += ny; normals[ia + 2] += nz;
    normals[ib] += nx; normals[ib + 1] += ny; normals[ib + 2] += nz;
    normals[ic] += nx; normals[ic + 1] += ny; normals[ic + 2] += nz;
  }
  for (let i = 0; i < count; i++) {
    const o = 3 * i;
    const inv = 1 / (Math.hypot(normals[o], normals[o + 1], normals[o + 2]) || 1);
    normals[o] *= inv;
    normals[o + 1] *= inv;
    normals[o + 2] *= inv;
  }

  const indices = new Uint32Array(baseIndices);
  return { id: job.id, positions, normals, indices };
}

self.onmessage = (e: MessageEvent<SmallMoonJob>) => {
  const res = buildMoon(e.data);
  self.postMessage(res, { transfer: [res.positions.buffer, res.normals.buffer, res.indices.buffer] });
};
