// Pure 2-D collision geometry for the physics World: convex polygons,
// outline simplification, convex decomposition, stroke quads and the
// separating axis test. No Excalidraw, no DOM.

export type Vec = [number, number];
export type Poly = Vec[];
/** [minX, minY, maxX, maxY] */
export type AABB = [number, number, number, number];

export const convexHull = (pts: Vec[]): Vec[] => {
  if (pts.length < 3) {
    return pts;
  }
  const p = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const lower: Vec[] = [];
  for (const q of p) {
    while (
      lower.length >= 2 &&
      cross3(lower[lower.length - 2], lower[lower.length - 1], q) <= 0
    ) {
      lower.pop();
    }
    lower.push(q);
  }
  const upper: Vec[] = [];
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i];
    while (
      upper.length >= 2 &&
      cross3(upper[upper.length - 2], upper[upper.length - 1], q) <= 0
    ) {
      upper.pop();
    }
    upper.push(q);
  }
  upper.pop();
  lower.pop();
  return lower.concat(upper);
};

const cross3 = (o: Vec, a: Vec, b: Vec) =>
  (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

/** Ramer–Douglas–Peucker polyline simplification */
export const simplify = (pts: Vec[], eps: number): Vec[] => {
  if (pts.length < 3) {
    return pts;
  }
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [i0, i1] = stack.pop()!;
    const [ax, ay] = pts[i0];
    const [bx, by] = pts[i1];
    const len = Math.hypot(bx - ax, by - ay) || 1e-9;
    let best = -1;
    let bestD = eps;
    for (let i = i0 + 1; i < i1; i++) {
      const d =
        Math.abs((bx - ax) * (ay - pts[i][1]) - (ax - pts[i][0]) * (by - ay)) /
        len;
      if (d > bestD) {
        bestD = d;
        best = i;
      }
    }
    if (best >= 0) {
      keep[best] = 1;
      stack.push([i0, best], [best, i1]);
    }
  }
  return pts.filter((_, i) => keep[i]);
};

export const isConvex = (poly: Vec[]) => {
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const c = poly[(i + 2) % poly.length];
    if (cross3(a, b, c) < -1e-6) {
      return false;
    }
  }
  return true;
};

/**
 * Splits a simple (possibly concave) polygon into convex pieces: ear-clipping
 * triangulation, then Hertel–Mehlhorn merging of adjacent pieces while the
 * result stays convex. Returns null for self-intersecting input.
 */
export const convexDecompose = (input: Vec[]): Vec[][] | null => {
  // drop duplicate / collinear points, orient counter-clockwise (cross > 0)
  let pts = input.filter(
    (p, i) =>
      Math.hypot(
        p[0] - input[(i + 1) % input.length][0],
        p[1] - input[(i + 1) % input.length][1],
      ) > 1e-6,
  );
  pts = pts.filter(
    (p, i) =>
      Math.abs(
        cross3(
          pts[(i - 1 + pts.length) % pts.length],
          p,
          pts[(i + 1) % pts.length],
        ),
      ) > 1e-6,
  );
  if (pts.length < 3) {
    return null;
  }
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % pts.length];
    area += x1 * y2 - x2 * y1;
  }
  if (area < 0) {
    pts = pts.reverse();
  }
  if (isConvex(pts)) {
    return [pts];
  }
  // ear clipping on indices
  const idx = pts.map((_, i) => i);
  const tris: number[][] = [];
  let guard = 0;
  while (idx.length > 3 && guard++ < 10000) {
    let clipped = false;
    for (let k = 0; k < idx.length; k++) {
      const i0 = idx[(k - 1 + idx.length) % idx.length];
      const i1 = idx[k];
      const i2 = idx[(k + 1) % idx.length];
      const [a, b, c] = [pts[i0], pts[i1], pts[i2]];
      if (cross3(a, b, c) <= 1e-9) {
        continue; // reflex
      }
      const inside = idx.some(
        (j) =>
          j !== i0 &&
          j !== i1 &&
          j !== i2 &&
          cross3(a, b, pts[j]) >= 0 &&
          cross3(b, c, pts[j]) >= 0 &&
          cross3(c, a, pts[j]) >= 0,
      );
      if (inside) {
        continue;
      }
      tris.push([i0, i1, i2]);
      idx.splice(k, 1);
      clipped = true;
      break;
    }
    if (!clipped) {
      return null; // self-intersecting
    }
  }
  tris.push([...idx]);
  // Hertel–Mehlhorn: merge pieces across shared edges while convex
  const pieces = tris;
  let merged = true;
  while (merged) {
    merged = false;
    outer: for (let a = 0; a < pieces.length; a++) {
      for (let b = a + 1; b < pieces.length; b++) {
        const P = pieces[a];
        const Q = pieces[b];
        for (let i = 0; i < P.length; i++) {
          const u = P[i];
          const v = P[(i + 1) % P.length];
          const j = Q.findIndex(
            (q, k) => q === v && Q[(k + 1) % Q.length] === u,
          );
          if (j < 0) {
            continue;
          }
          // P rotated to start at v and end at u; Q's vertices strictly
          // between u and v
          const pr = [...P.slice(i + 1), ...P.slice(0, i + 1)];
          const qr = [...Q.slice(j + 1), ...Q.slice(0, j + 1)];
          const cand = [...pr, ...qr.slice(1, -1)];
          if (isConvex(cand.map((n) => pts[n]))) {
            pieces[a] = cand;
            pieces.splice(b, 1);
            merged = true;
            break outer;
          }
        }
      }
    }
  }
  return pieces.map((piece) => piece.map((n) => pts[n]));
};

/** thick quads along a polyline: the collision shape of an outline */
export const strokeQuads = (pts: Vec[], closed: boolean, thickness: number) => {
  const h = thickness / 2;
  const quads: Poly[] = [];
  const n = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < n; i++) {
    const [px, py] = pts[i];
    const [qx, qy] = pts[(i + 1) % pts.length];
    const len = Math.hypot(qx - px, qy - py);
    if (len < 1e-6) {
      continue;
    }
    const dx = ((qx - px) / len) * h;
    const dy = ((qy - py) / len) * h;
    // extended by h at both ends so consecutive segments overlap at joints
    quads.push([
      [px - dx - dy, py - dy + dx],
      [qx + dx - dy, qy + dy + dx],
      [qx + dx + dy, qy + dy - dx],
      [px - dx + dy, py - dy - dx],
    ]);
  }
  return quads;
};

export const polyBounds = (p: Poly): AABB => {
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const [x, y] of p) {
    x1 = Math.min(x1, x);
    y1 = Math.min(y1, y);
    x2 = Math.max(x2, x);
    y2 = Math.max(y2, y);
  }
  return [x1, y1, x2, y2];
};

const project = (p: Poly, ax: number, ay: number, ox: number, oy: number) => {
  let min = Infinity;
  let max = -Infinity;
  for (const [x, y] of p) {
    const d = (x + ox) * ax + (y + oy) * ay;
    min = Math.min(min, d);
    max = Math.max(max, d);
  }
  return [min, max];
};

const axesOf = (p: Poly, out: Vec[]) => {
  for (let i = 0; i < p.length; i++) {
    const [x1, y1] = p[i];
    const [x2, y2] = p[(i + 1) % p.length];
    const ex = x2 - x1;
    const ey = y2 - y1;
    const len = Math.hypot(ex, ey);
    if (len > 1e-9) {
      out.push([-ey / len, ex / len]);
    }
    if (p.length === 2) {
      break;
    }
  }
};

/**
 * Separating axis test between convex polygons A (offset oa) and B (offset
 * ob). Returns the minimum translation (normal pointing from A to B, depth)
 * or null when they don't overlap.
 */
export const sat = (
  a: Poly,
  oa: Vec,
  b: Poly,
  ob: Vec,
): { nx: number; ny: number; depth: number } | null => {
  const axes: Vec[] = [];
  axesOf(a, axes);
  axesOf(b, axes);
  let best = Infinity;
  let bx = 0;
  let by = 0;
  for (const [ax, ay] of axes) {
    const [amin, amax] = project(a, ax, ay, oa[0], oa[1]);
    const [bmin, bmax] = project(b, ax, ay, ob[0], ob[1]);
    const overlap = Math.min(amax, bmax) - Math.max(amin, bmin);
    if (overlap <= 0) {
      return null;
    }
    if (overlap < best) {
      best = overlap;
      bx = ax;
      by = ay;
    }
  }
  if (!isFinite(best)) {
    return null;
  }
  // orient A → B using centroids
  const centroid = (p: Poly, o: Vec) => {
    let sx = 0;
    let sy = 0;
    for (const [x, y] of p) {
      sx += x;
      sy += y;
    }
    return [sx / p.length + o[0], sy / p.length + o[1]];
  };
  const [cax, cay] = centroid(a, oa);
  const [cbx, cby] = centroid(b, ob);
  if ((cbx - cax) * bx + (cby - cay) * by < 0) {
    bx = -bx;
    by = -by;
  }
  return { nx: bx, ny: by, depth: best };
};

export const boundsOverlap = (a: AABB, oa: Vec, b: AABB, ob: Vec) =>
  a[0] + oa[0] < b[2] + ob[0] &&
  b[0] + ob[0] < a[2] + oa[0] &&
  a[1] + oa[1] < b[3] + ob[1] &&
  b[1] + ob[1] < a[3] + oa[1];
