// Self-hosted physics: "solid" elements push each other instead of
// overlapping, and optional gravity makes them fall and stack.
//
// - An element is solid when `customData.solid === true` (synced with the
//   scene, so collaborators see the same flag).
// - A group (outermost group id) moves as one rigid body; a container's bound
//   text moves with it; arrows bound to a moved shape are re-routed.
// - Anchored (`customData.anchored`) or locked solid elements are static: they
//   push but are never pushed (ground, walls, ramps). Anchored ones stay
//   editable: select, move, resize, delete them as usual.
// - Gravity needs at least one static body. A body that falls more than
//   LOST_MARGIN below the lowest static body is "lost": it is no longer
//   simulated (nothing falls forever) until "Bring them back" drops it into
//   view again.
// - Elements the user is dragging / resizing / creating / editing are "held":
//   they push with infinite mass and are never moved by the simulation.
// - Gravity is local to this browser tab (not synced). Only one collaborator
//   should have it on, otherwise two simulations fight over the same scene.
//
// Collision shapes are convex: rectangles/text/images = rotated box, diamond =
// rhombus, ellipse = 20-gon, lines/freedraw = convex hull of their points.
// Bodies translate only (no rotation). Separation is SAT + position-based
// dynamics (velocity = displacement / dt), which is stable for stacks.

import {
  CaptureUpdateAction,
  convertToExcalidrawElements,
  useExcalidrawAPI,
} from "@excalidraw/excalidraw";
import { boltIcon } from "@excalidraw/excalidraw/components/icons";
import {
  getElementAbsoluteCoords,
  isArrowElement,
  isBindableElement,
  isFrameLikeElement,
  isFreeDrawElement,
  isLinearElement,
  Scene,
  updateBoundElements,
} from "@excalidraw/element";
import { useCallback, useEffect, useRef, useState } from "react";

import { atom, useAtom } from "../app-jotai";

import type {
  ExcalidrawElement,
  NonDeletedExcalidrawElement,
} from "@excalidraw/element/types";
import type {
  AppState,
  ExcalidrawImperativeAPI,
} from "@excalidraw/excalidraw/types";

import "./Physics.scss";

// ---------------------------------------------------------------------------
// settings
// ---------------------------------------------------------------------------

type PhysicsSettings = {
  /** solids push each other (master switch) */
  enabled: boolean;
  gravity: boolean;
  /** newly drawn shapes get the solid flag */
  newShapesSolid: boolean;
};

const SETTINGS_KEY = "excalidraw-physics";

const loadSettings = (): PhysicsSettings => {
  const defaults: PhysicsSettings = {
    enabled: true,
    gravity: false,
    newShapesSolid: false,
  };
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
    // gravity is never restored on load: a falling scene on page open would
    // surprise collaborators
    return { ...defaults, ...saved, gravity: false };
  } catch {
    return defaults;
  }
};

const physicsSettingsAtom = atom<PhysicsSettings>(loadSettings());

const GRAVITY = 2400; // scene px / s²
const MAX_SPEED = 3000; // scene px / s
const SUBSTEP_MOVE = 5; // px; max move per substep (walls are >= 6 px thick)
const MAX_SUBSTEPS = 10;
const DT = 1 / 60;
const ITERATIONS = 6;
const EPSILON = 0.02; // px; smaller net moves are not written
const AIR_DAMPING = 0.995;
// Coulomb friction, applied to positions (XPBD style): a contact sticks while
// the tangential slip this frame is below MU_STATIC × penetration, so a shape
// rests on slopes up to atan(MU_STATIC) ≈ 27°; sliding loses MU_KINETIC ×
// penetration per frame (deceleration ≈ MU_KINETIC × g on flat ground).
const MU_STATIC = 0.5;
const MU_KINETIC = 0.4;
// sleep: a body that moved less than SLEEP_EPS px for SLEEP_FRAMES frames
// stops being simulated until the scene changes or something hits it hard
const SLEEP_EPS = 0.15;
const SLEEP_FRAMES = 30;
const WAKE_DEPTH = 1.5; // px of penetration from an awake body wakes a sleeper
const LOST_MARGIN = 2000; // px below the lowest static body

// ---------------------------------------------------------------------------
// geometry
// ---------------------------------------------------------------------------

type Vec = [number, number];
type Poly = Vec[];

const isSolid = (el: ExcalidrawElement) =>
  (el.customData as { solid?: boolean } | undefined)?.solid === true;

const isAnchored = (el: ExcalidrawElement) =>
  (el.customData as { anchored?: boolean } | undefined)?.anchored === true;

/** elements that can carry the solid flag */
export const canBeSolid = (el: ExcalidrawElement) =>
  !el.isDeleted &&
  !isFrameLikeElement(el) &&
  !isArrowElement(el) &&
  !(el.type === "text" && el.containerId);

const convexHull = (pts: Vec[]): Vec[] => {
  if (pts.length < 3) {
    return pts;
  }
  const p = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: Vec, a: Vec, b: Vec) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: Vec[] = [];
  for (const q of p) {
    while (
      lower.length >= 2 &&
      cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0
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
      cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0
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
const simplify = (pts: Vec[], eps: number): Vec[] => {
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

const isConvex = (poly: Vec[]) => {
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
const convexDecompose = (input: Vec[]): Vec[][] | null => {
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
        cross3(pts[(i - 1 + pts.length) % pts.length], p, pts[(i + 1) % pts.length]),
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
          const j = Q.findIndex((q, k) => q === v && Q[(k + 1) % Q.length] === u);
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
const strokeQuads = (pts: Vec[], closed: boolean, thickness: number) => {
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

/** hollow = only the outline is solid (containers); rect/diamond/ellipse */
const isHollow = (el: ExcalidrawElement) =>
  (el.customData as { hollow?: boolean } | undefined)?.hollow === true;

export const canBeHollow = (el: ExcalidrawElement) =>
  el.type === "rectangle" || el.type === "diamond" || el.type === "ellipse";

/**
 * Convex collision pieces of an element, in scene coordinates:
 * - open lines / pen strokes: thick quads along the stroke;
 * - closed lines / pen loops: convex decomposition of the filled outline;
 * - hollow rectangles / diamonds / ellipses: thick quads along the outline;
 * - everything else: its filled (convex) box, rhombus or ellipse.
 */
const elementPolygons = (
  el: ExcalidrawElement,
  elementsMap: Map<string, ExcalidrawElement>,
): Poly[] => {
  const [, , , , cx, cy] = getElementAbsoluteCoords(el, elementsMap as any);
  const { x, y, width: w, height: h } = el;
  const thickness = Math.max(6, el.strokeWidth * 2 + 2);
  let pts: Vec[];
  let closed = true;
  let freeform = false;
  if (isLinearElement(el) || isFreeDrawElement(el)) {
    freeform = true;
    pts = (el.points as readonly (readonly [number, number])[]).map(
      ([px, py]) => [x + px, y + py] as Vec,
    );
    const first = pts[0];
    const last = pts[pts.length - 1];
    const gap = first && last ? Math.hypot(last[0] - first[0], last[1] - first[1]) : 0;
    closed =
      pts.length >= 3 &&
      ((el.type === "line" && (el as { polygon?: boolean }).polygon) ||
        gap <= Math.max(12, 0.12 * Math.min(w, h)));
    if (closed && gap <= 1e-6) {
      pts = pts.slice(0, -1);
    }
  } else if (el.type === "diamond") {
    pts = [
      [x + w / 2, y],
      [x + w, y + h / 2],
      [x + w / 2, y + h],
      [x, y + h / 2],
    ];
  } else if (el.type === "ellipse") {
    const N = 24;
    pts = [];
    for (let i = 0; i < N; i++) {
      const a = (i / N) * Math.PI * 2;
      pts.push([
        x + w / 2 + (Math.cos(a) * w) / 2,
        y + h / 2 + (Math.sin(a) * h) / 2,
      ]);
    }
  } else {
    pts = [
      [x, y],
      [x + w, y],
      [x + w, y + h],
      [x, y + h],
    ];
  }
  if (el.angle) {
    const cos = Math.cos(el.angle);
    const sin = Math.sin(el.angle);
    pts = pts.map(([px, py]) => {
      const dx = px - cx;
      const dy = py - cy;
      return [cx + dx * cos - dy * sin, cy + dx * sin + dy * cos] as Vec;
    });
  }
  if (!pts.length) {
    return [];
  }
  if (freeform) {
    // pen strokes have hundreds of points: simplify (more if still large)
    let eps = 2;
    let simple = simplify(closed ? [...pts, pts[0]] : pts, eps);
    while (simple.length > 64 && eps < 64) {
      eps *= 2;
      simple = simplify(closed ? [...pts, pts[0]] : pts, eps);
    }
    if (closed) {
      simple = simple.slice(0, -1);
    }
    if (!closed || simple.length < 3) {
      return strokeQuads(simple.length > 1 ? simple : pts, false, thickness);
    }
    return convexDecompose(simple) ?? [convexHull(simple)];
  }
  if (canBeHollow(el) && isHollow(el)) {
    return strokeQuads(pts, true, thickness);
  }
  return [pts];
};

type AABB = [number, number, number, number];

const polyBounds = (p: Poly): AABB => {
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
const sat = (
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

// ---------------------------------------------------------------------------
// bodies
// ---------------------------------------------------------------------------

type Body = {
  key: string;
  /** every element that moves with the body (incl. bound text) */
  members: NonDeletedExcalidrawElement[];
  polys: Poly[];
  /** per-poly bounds (at offset 0), for the narrow-phase pre-check */
  pbounds: AABB[];
  bounds: AABB; // at offset 0
  static: boolean;
  held: boolean;
  /** accumulated displacement this step */
  off: Vec;
  /** reference position, for measuring the held body's velocity */
  ref: Vec;
};

const bodyKey = (el: ExcalidrawElement) =>
  el.groupIds.length ? `g:${el.groupIds[el.groupIds.length - 1]}` : el.id;

const buildBodies = (
  elements: readonly NonDeletedExcalidrawElement[],
  appState: AppState,
  pointerDown: boolean,
): Body[] => {
  const elementsMap = new Map<string, ExcalidrawElement>();
  for (const el of elements) {
    elementsMap.set(el.id, el);
  }
  const groups = new Map<string, NonDeletedExcalidrawElement[]>();
  const boundTexts = new Map<string, NonDeletedExcalidrawElement[]>();
  for (const el of elements) {
    if (el.type === "text" && el.containerId) {
      const list = boundTexts.get(el.containerId) ?? [];
      list.push(el);
      boundTexts.set(el.containerId, list);
      continue;
    }
    if (isFrameLikeElement(el)) {
      continue;
    }
    const key = bodyKey(el);
    const list = groups.get(key) ?? [];
    list.push(el);
    groups.set(key, list);
  }

  const busy =
    pointerDown ||
    appState.selectedElementsAreBeingDragged ||
    appState.isResizing ||
    appState.isRotating;
  const heldIds = new Set<string>();
  if (busy) {
    for (const id of Object.keys(appState.selectedElementIds)) {
      if (appState.selectedElementIds[id]) {
        heldIds.add(id);
      }
    }
  }
  if (appState.newElement) {
    heldIds.add(appState.newElement.id);
  }
  if (appState.editingTextElement) {
    heldIds.add(appState.editingTextElement.id);
    if (appState.editingTextElement.containerId) {
      heldIds.add(appState.editingTextElement.containerId);
    }
  }
  if (appState.selectedLinearElement?.isEditing) {
    heldIds.add(appState.selectedLinearElement.elementId);
  }

  const bodies: Body[] = [];
  for (const [key, list] of groups) {
    const solids = list.filter((el) => isSolid(el) && canBeSolid(el));
    if (!solids.length) {
      continue;
    }
    const polys: Poly[] = [];
    for (const el of solids) {
      polys.push(...elementPolygons(el, elementsMap));
    }
    if (!polys.length) {
      continue;
    }
    const members = [...list];
    for (const el of list) {
      const texts = boundTexts.get(el.id);
      if (texts) {
        members.push(...texts);
      }
    }
    let bounds: AABB = [Infinity, Infinity, -Infinity, -Infinity];
    const pbounds = polys.map(polyBounds);
    for (const b of pbounds) {
      bounds = [
        Math.min(bounds[0], b[0]),
        Math.min(bounds[1], b[1]),
        Math.max(bounds[2], b[2]),
        Math.max(bounds[3], b[3]),
      ];
    }
    bodies.push({
      key,
      members,
      polys,
      pbounds,
      bounds,
      static: list.some((el) => el.locked || isAnchored(el)),
      held: members.some((el) => heldIds.has(el.id)),
      off: [0, 0],
      ref: [list[0].x, list[0].y],
    });
  }
  return bodies;
};

/**
 * Splits bodies into simulated ones and lost ones (fell far below every
 * static body). `hasGround` is false when there is no static body at all.
 */
const classify = (bodies: Body[]) => {
  let groundY = -Infinity;
  for (const b of bodies) {
    if (b.static) {
      groundY = Math.max(groundY, b.bounds[3]);
    }
  }
  const hasGround = groundY > -Infinity;
  const active: Body[] = [];
  const lost: Body[] = [];
  for (const b of bodies) {
    if (
      hasGround &&
      !b.static &&
      !b.held &&
      b.bounds[1] > groundY + LOST_MARGIN
    ) {
      lost.push(b);
    } else {
      active.push(b);
    }
  }
  return { active, lost, hasGround };
};

type Velocity = { vx: number; vy: number };

const boundsOverlap = (a: AABB, oa: Vec, b: AABB, ob: Vec) =>
  a[0] + oa[0] < b[2] + ob[0] &&
  b[0] + ob[0] < a[2] + oa[0] &&
  a[1] + oa[1] < b[3] + ob[1] &&
  b[1] + ob[1] < a[3] + oa[1];

/**
 * One simulation step. Mutates `body.off` and `velocities`. Returns true if
 * any body moved by more than EPSILON.
 */
type SleepState = { asleep: Set<string>; still: Map<string, number> };

const step = (
  bodies: Body[],
  velocities: Map<string, Velocity>,
  gravity: boolean,
  sleep: SleepState,
): boolean => {
  const sleeping = (b: Body) => gravity && sleep.asleep.has(b.key);
  const dynamic = (b: Body) => !b.static && !b.held && !sleeping(b);

  // substeps: thin walls (outlines, hollow shapes) must not be tunnelled
  // through, so no body moves more than SUBSTEP_MOVE px per substep
  let substeps = 1;
  if (gravity) {
    for (const b of bodies) {
      if (!dynamic(b)) {
        continue;
      }
      const v = velocities.get(b.key) ?? { vx: 0, vy: 0 };
      v.vx *= AIR_DAMPING;
      v.vy *= AIR_DAMPING;
      const sp = Math.hypot(v.vx, v.vy);
      if (sp > MAX_SPEED) {
        v.vx = (v.vx / sp) * MAX_SPEED;
        v.vy = (v.vy / sp) * MAX_SPEED;
      }
      velocities.set(b.key, v);
      const move = (Math.min(sp, MAX_SPEED) + GRAVITY * DT) * DT;
      substeps = Math.max(substeps, Math.ceil(move / SUBSTEP_MOVE));
    }
    substeps = Math.min(substeps, MAX_SUBSTEPS);
  }
  const h = DT / substeps;

  for (let sub = 0; sub < substeps; sub++) {
    // integrate
    const before = new Map<string, Vec>();
    if (gravity) {
      for (const b of bodies) {
        if (!dynamic(b)) {
          continue;
        }
        const v = velocities.get(b.key)!;
        v.vy += GRAVITY * h;
        before.set(b.key, b.off);
        b.off = [b.off[0] + v.vx * h, b.off[1] + v.vy * h];
      }
    }

    // resolve overlaps
    for (let iter = 0; iter < ITERATIONS; iter++) {
      let any = false;
      for (let i = 0; i < bodies.length; i++) {
        const A = bodies[i];
        for (let j = i + 1; j < bodies.length; j++) {
          const B = bodies[j];
          const invA = dynamic(A) ? 1 : 0;
          const invB = dynamic(B) ? 1 : 0;
          if (invA + invB === 0) {
            continue;
          }
          if (!boundsOverlap(A.bounds, A.off, B.bounds, B.off)) {
            continue;
          }
          for (let a = 0; a < A.polys.length; a++) {
            for (let c = 0; c < B.polys.length; c++) {
              if (!boundsOverlap(A.pbounds[a], A.off, B.pbounds[c], B.off)) {
                continue;
              }
              const hit = sat(A.polys[a], A.off, B.polys[c], B.off);
              if (!hit || hit.depth < 1e-3) {
                continue;
              }
              any = true;
              const total = invA + invB;
              const ka = (hit.depth * invA) / total;
              const kb = (hit.depth * invB) / total;
              A.off = [A.off[0] - hit.nx * ka, A.off[1] - hit.ny * ka];
              B.off = [B.off[0] + hit.nx * kb, B.off[1] + hit.ny * kb];
              if (!gravity) {
                continue;
              }
              // a hard hit wakes a sleeping body for the next frame
              if (hit.depth > WAKE_DEPTH) {
                if (sleeping(A)) {
                  sleep.asleep.delete(A.key);
                }
                if (sleeping(B)) {
                  sleep.asleep.delete(B.key);
                }
              }
              // friction: remove (all / part of) the relative tangential
              // displacement of this substep
              const pa = before.get(A.key) ?? A.off;
              const pb = before.get(B.key) ?? B.off;
              const tx = -hit.ny;
              const ty = hit.nx;
              const slip =
                (A.off[0] - pa[0] - (B.off[0] - pb[0])) * tx +
                (A.off[1] - pa[1] - (B.off[1] - pb[1])) * ty;
              const corr =
                Math.abs(slip) < MU_STATIC * hit.depth
                  ? slip
                  : Math.sign(slip) * MU_KINETIC * hit.depth;
              const fa = (corr * invA) / total;
              const fb = (corr * invB) / total;
              A.off = [A.off[0] - tx * fa, A.off[1] - ty * fa];
              B.off = [B.off[0] + tx * fb, B.off[1] + ty * fb];
            }
          }
        }
      }
      if (!any) {
        break;
      }
    }

    // velocities from this substep's displacement (position-based dynamics)
    if (gravity) {
      for (const [key, prev] of before) {
        const b = bodies.find((x) => x.key === key)!;
        velocities.set(key, {
          vx: (b.off[0] - prev[0]) / h,
          vy: (b.off[1] - prev[1]) / h,
        });
      }
    }
  }

  let moved = false;
  for (const b of bodies) {
    if (!dynamic(b)) {
      continue;
    }
    const len = Math.hypot(b.off[0], b.off[1]);
    if (gravity) {
      const n = len < SLEEP_EPS ? (sleep.still.get(b.key) ?? 0) + 1 : 0;
      sleep.still.set(b.key, n);
      if (n >= SLEEP_FRAMES) {
        sleep.asleep.add(b.key);
        b.off = [0, 0];
        velocities.set(b.key, { vx: 0, vy: 0 });
        continue;
      }
    }
    if (len < EPSILON) {
      b.off = [0, 0];
      if (gravity) {
        velocities.set(b.key, { vx: 0, vy: 0 });
      }
      continue;
    }
    moved = true;
  }
  return moved;
};

/** Writes the bodies' displacements into the scene, re-routing bound arrows. */
const applyOffsets = (
  api: ExcalidrawImperativeAPI,
  bodies: Body[],
  captureUpdate: (typeof CaptureUpdateAction)[keyof typeof CaptureUpdateAction],
) => {
  const moves = new Map<string, Vec>();
  for (const b of bodies) {
    if (b.static || b.held || (b.off[0] === 0 && b.off[1] === 0)) {
      continue;
    }
    for (const m of b.members) {
      moves.set(m.id, b.off);
    }
  }
  if (!moves.size) {
    return null;
  }
  const all = api.getSceneElementsIncludingDeleted();
  const byId = new Map(all.map((e) => [e.id, e]));
  // clone the moved elements, the arrows bound to them and those arrows'
  // labels: Scene mutates in place and the live elements must stay untouched
  const cloneIds = new Set(moves.keys());
  for (const id of moves.keys()) {
    for (const be of byId.get(id)?.boundElements ?? []) {
      if (be.type === "arrow") {
        cloneIds.add(be.id);
        for (const lbl of byId.get(be.id)?.boundElements ?? []) {
          cloneIds.add(lbl.id);
        }
      }
    }
  }
  const next = all.map((e) => (cloneIds.has(e.id) ? { ...e } : e));
  const scene = new Scene(next);
  const movedClones: NonDeletedExcalidrawElement[] = [];
  for (const el of next) {
    const off = moves.get(el.id);
    if (off && !el.isDeleted) {
      scene.mutateElement(
        el as any,
        { x: el.x + off[0], y: el.y + off[1] },
        { informMutation: false, isDragging: false },
      );
      movedClones.push(el as NonDeletedExcalidrawElement);
    }
  }
  for (const el of movedClones) {
    if (isBindableElement(el)) {
      updateBoundElements(el, scene, { simultaneouslyUpdated: movedClones });
    }
  }
  const written = scene.getElementsIncludingDeleted();
  api.updateScene({ elements: written, captureUpdate });
  return written;
};

/** changes whenever any non-deleted element changes, appears or disappears */
const sceneSignature = (elements: readonly ExcalidrawElement[]) => {
  let sum = 0;
  let count = 0;
  for (const el of elements) {
    if (!el.isDeleted) {
      sum += el.version;
      count++;
    }
  }
  return `${count}:${sum}`;
};

// ---------------------------------------------------------------------------
// controller
// ---------------------------------------------------------------------------

/** Runs the simulation. Mount once, always. */
export const PhysicsController = () => {
  const excalidrawAPI = useExcalidrawAPI();
  const [settings] = useAtom(physicsSettingsAtom);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const kickRef = useRef<() => void>(() => {});

  useEffect(() => {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {
      // ignore
    }
  }, [settings]);

  useEffect(() => {
    if (!excalidrawAPI) {
      return;
    }
    const api = excalidrawAPI;
    let pointerDown = false;
    let raf = 0;
    let applying = false;
    let lastHeld = new Map<string, Vec>();
    const velocities = new Map<string, Velocity>();
    const sleep: SleepState = { asleep: new Set(), still: new Map() };
    let lastWritten = "";

    const tick = () => {
      raf = 0;
      const s = settingsRef.current;
      if (!s.enabled || api.isDestroyed) {
        velocities.clear();
        return;
      }
      const appState = api.getAppState();
      if (appState.viewModeEnabled) {
        schedule();
        return;
      }
      const elements = api.getSceneElements();
      // anything changed that we didn't write (user, collaborator): wake all
      if (sceneSignature(elements) !== lastWritten || pointerDown) {
        sleep.asleep.clear();
        sleep.still.clear();
      }
      const { active: bodies, lost, hasGround } = classify(
        buildBodies(elements, appState, pointerDown),
      );
      for (const b of lost) {
        velocities.delete(b.key);
      }

      // track the velocity of held bodies so a release throws them
      const held = new Map<string, Vec>();
      for (const b of bodies) {
        if (b.held) {
          held.set(b.key, b.ref);
          const prev = lastHeld.get(b.key);
          if (prev) {
            const v = velocities.get(b.key) ?? { vx: 0, vy: 0 };
            // smooth over a few frames
            v.vx = v.vx * 0.5 + ((b.ref[0] - prev[0]) / DT) * 0.5;
            v.vy = v.vy * 0.5 + ((b.ref[1] - prev[1]) / DT) * 0.5;
            velocities.set(b.key, v);
          }
        }
      }
      lastHeld = held;
      if (!s.gravity) {
        velocities.clear();
        sleep.asleep.clear();
        sleep.still.clear();
      }

      // no ground at all: nothing to land on, so gravity pauses
      const moved = step(bodies, velocities, s.gravity && hasGround, sleep);
      if (moved) {
        applying = true;
        try {
          // pushes during a user gesture are undone together with it;
          // gravity motion is not recorded in history
          const written = applyOffsets(
            api,
            bodies,
            s.gravity
              ? CaptureUpdateAction.NEVER
              : CaptureUpdateAction.EVENTUALLY,
          );
          if (written) {
            lastWritten = sceneSignature(written);
          }
        } finally {
          applying = false;
        }
      }
      if (!moved) {
        lastWritten = sceneSignature(elements);
      }
      if (s.gravity || moved || pointerDown) {
        schedule();
      }
    };

    const schedule = () => {
      if (!raf) {
        raf = requestAnimationFrame(tick);
      }
    };

    kickRef.current = schedule;
    const unsubChange = api.onChange(() => {
      if (!applying) {
        schedule();
      }
    });
    const unsubDown = api.onPointerDown(() => {
      pointerDown = true;
      schedule();
    });
    const unsubUp = api.onPointerUp(() => {
      pointerDown = false;
      // mark a shape being created as solid before the editor finalizes it,
      // so it lands in the same undo step as its creation
      const s = settingsRef.current;
      const el = api.getAppState().newElement;
      if (s.enabled && s.newShapesSolid && el && canBeSolid(el)) {
        api.mutateElement(el as any, {
          customData: { ...el.customData, solid: true },
        });
      }
      schedule();
    });
    schedule();

    return () => {
      unsubChange();
      unsubDown();
      unsubUp();
      kickRef.current = () => {};
      if (raf) {
        cancelAnimationFrame(raf);
      }
    };
  }, [excalidrawAPI]);

  // restart the loop when a setting changes
  useEffect(() => {
    kickRef.current();
  }, [settings]);

  return null;
};

// ---------------------------------------------------------------------------
// sidebar panel
// ---------------------------------------------------------------------------

const selectedSolidable = (api: ExcalidrawImperativeAPI) => {
  const appState = api.getAppState();
  return api
    .getSceneElements()
    .filter((el) => appState.selectedElementIds[el.id] && canBeSolid(el));
};

const setFlags = (
  api: ExcalidrawImperativeAPI,
  targets: readonly ExcalidrawElement[],
  flags: { solid?: boolean; anchored?: boolean; hollow?: boolean },
) => {
  const ids = new Set(targets.map((t) => t.id));
  if (!ids.size) {
    return;
  }
  api.updateScene({
    elements: api.getSceneElementsIncludingDeleted().map((el) => {
      if (!ids.has(el.id)) {
        return el;
      }
      const customData: Record<string, unknown> = { ...el.customData };
      for (const [key, on] of Object.entries(flags)) {
        if (on) {
          customData[key] = true;
        } else if (on === false) {
          delete customData[key];
        }
      }
      return {
        ...el,
        customData,
        version: el.version + 1,
        versionNonce: Math.floor(Math.random() * 2 ** 31),
        updated: Date.now(),
      };
    }),
    captureUpdate: CaptureUpdateAction.IMMEDIATELY,
  });
};

const addGround = (api: ExcalidrawImperativeAPI) => {
  const { scrollX, scrollY, zoom, width, height } = api.getAppState();
  const viewW = width / zoom.value;
  const viewH = height / zoom.value;
  const groundH = 24;
  const [ground] = convertToExcalidrawElements([
    {
      type: "rectangle",
      x: -scrollX - viewW * 0.25,
      y: -scrollY + viewH - groundH - 80 / zoom.value,
      width: viewW * 1.5,
      height: groundH,
      backgroundColor: "#ced4da",
      strokeColor: "#868e96",
      fillStyle: "solid",
      customData: { solid: true, anchored: true },
    },
  ]);
  api.updateScene({
    elements: [...api.getSceneElementsIncludingDeleted(), ground],
    captureUpdate: CaptureUpdateAction.IMMEDIATELY,
  });
};

/**
 * Drops lost bodies back just above a ground: the static body that overlaps
 * the current view the most (else the one closest to its centre), side by
 * side, centred on the visible part of that ground.
 */
const bringBack = (api: ExcalidrawImperativeAPI) => {
  const bodies = buildBodies(api.getSceneElements(), api.getAppState(), false);
  const { lost } = classify(bodies);
  const grounds = bodies.filter((b) => b.static);
  if (!lost.length || !grounds.length) {
    return;
  }
  const { scrollX, scrollY, zoom, width, height } = api.getAppState();
  const vx1 = -scrollX;
  const vx2 = vx1 + width / zoom.value;
  const vcx = (vx1 + vx2) / 2;
  const vcy = -scrollY + height / zoom.value / 2;
  const overlap = (g: Body) =>
    Math.max(0, Math.min(g.bounds[2], vx2) - Math.max(g.bounds[0], vx1));
  const dist = (g: Body) =>
    Math.hypot(
      (g.bounds[0] + g.bounds[2]) / 2 - vcx,
      (g.bounds[1] + g.bounds[3]) / 2 - vcy,
    );
  const ground = grounds.reduce((best, g) =>
    overlap(g) > overlap(best) ||
    (overlap(g) === overlap(best) && dist(g) < dist(best))
      ? g
      : best,
  );
  const cx =
    overlap(ground) > 0
      ? (Math.max(ground.bounds[0], vx1) + Math.min(ground.bounds[2], vx2)) / 2
      : (ground.bounds[0] + ground.bounds[2]) / 2;
  const gap = 20;
  const total =
    lost.reduce((sum, b) => sum + (b.bounds[2] - b.bounds[0]), 0) +
    gap * (lost.length - 1);
  let x = cx - total / 2;
  for (const b of lost) {
    const h = b.bounds[3] - b.bounds[1];
    // bottoms aligned 40 px above the ground
    const y = ground.bounds[1] - 40 - h;
    b.off = [x - b.bounds[0], y - b.bounds[1]];
    x += b.bounds[2] - b.bounds[0] + gap;
  }
  applyOffsets(api, lost, CaptureUpdateAction.IMMEDIATELY);
};

export const PhysicsPanel = () => {
  const excalidrawAPI = useExcalidrawAPI();
  const [settings, setSettings] = useAtom(physicsSettingsAtom);
  const [stats, setStats] = useState({
    selected: 0,
    selectedSolid: 0,
    selectedAnchored: 0,
    selectedHollowable: 0,
    selectedHollow: 0,
    solid: 0,
    ground: 0,
    lost: 0,
  });

  useEffect(() => {
    if (!excalidrawAPI) {
      return;
    }
    const update = () => {
      const elements = excalidrawAPI.getSceneElements();
      const appState = excalidrawAPI.getAppState();
      let selected = 0;
      let selectedSolid = 0;
      let solid = 0;
      let ground = 0;
      let selectedAnchored = 0;
      let selectedHollowable = 0;
      let selectedHollow = 0;
      for (const el of elements) {
        if (!canBeSolid(el)) {
          continue;
        }
        const s = isSolid(el);
        const fixed = s && (el.locked || isAnchored(el));
        solid += s ? 1 : 0;
        ground += fixed ? 1 : 0;
        if (appState.selectedElementIds[el.id]) {
          selected++;
          selectedSolid += s ? 1 : 0;
          selectedAnchored += fixed ? 1 : 0;
          if (canBeHollow(el)) {
            selectedHollowable++;
            selectedHollow += s && isHollow(el) ? 1 : 0;
          }
        }
      }
      const lost = solid
        ? classify(buildBodies(elements, appState, false)).lost.length
        : 0;
      const next = {
        selected,
        selectedSolid,
        selectedAnchored,
        selectedHollowable,
        selectedHollow,
        solid,
        ground,
        lost,
      };
      setStats((prev) =>
        (Object.keys(next) as (keyof typeof next)[]).every(
          (k) => prev[k] === next[k],
        )
          ? prev
          : next,
      );
    };
    update();
    return excalidrawAPI.onChange(update);
  }, [excalidrawAPI]);

  const toggleGravity = useCallback(() => {
    if (!excalidrawAPI) {
      return;
    }
    if (!settings.gravity && stats.ground === 0) {
      addGround(excalidrawAPI);
    }
    setSettings((s) => ({ ...s, gravity: !s.gravity, enabled: true }));
  }, [excalidrawAPI, settings.gravity, stats.ground, setSettings]);

  const allSelectedSolid =
    stats.selected > 0 && stats.selectedSolid === stats.selected;
  const allSelectedAnchored =
    stats.selected > 0 && stats.selectedAnchored === stats.selected;

  return (
    <div className="physics-panel">
      <button
        type="button"
        className="physics-panel__primary"
        disabled={!stats.selected}
        onClick={() =>
          excalidrawAPI &&
          setFlags(
            excalidrawAPI,
            selectedSolidable(excalidrawAPI),
            allSelectedSolid
              ? { solid: false, anchored: false, hollow: false }
              : { solid: true },
          )
        }
      >
        {boltIcon}{" "}
        {allSelectedSolid ? "Make selection not solid" : "Make selection solid"}
      </button>
      <div className="physics-panel__hint">
        {stats.selected
          ? `${stats.selectedSolid} of ${stats.selected} selected element(s) solid.`
          : "Select elements to make them solid."}{" "}
        {stats.solid} solid in this board.
      </div>
      <button
        type="button"
        className="physics-panel__secondary"
        disabled={!stats.selected}
        title="Anchored shapes are solid but never pushed or pulled by gravity. They stay editable."
        onClick={() =>
          excalidrawAPI &&
          setFlags(
            excalidrawAPI,
            selectedSolidable(excalidrawAPI),
            allSelectedAnchored
              ? { anchored: false }
              : { solid: true, anchored: true },
          )
        }
      >
        {allSelectedAnchored ? "Unanchor selection" : "Anchor selection"}
      </button>
      <button
        type="button"
        className="physics-panel__secondary"
        disabled={!stats.selectedHollowable}
        title="Hollow boxes, diamonds and ellipses are solid only along their outline, so other shapes fit inside them. Lines and pen strokes are always solid along the stroke."
        onClick={() =>
          excalidrawAPI &&
          setFlags(
            excalidrawAPI,
            selectedSolidable(excalidrawAPI).filter(canBeHollow),
            stats.selectedHollow === stats.selectedHollowable
              ? { hollow: false }
              : { solid: true, hollow: true },
          )
        }
      >
        {stats.selectedHollowable > 0 &&
        stats.selectedHollow === stats.selectedHollowable
          ? "Make selection filled"
          : "Make selection hollow (container)"}
      </button>
      {stats.lost > 0 && (
        <div className="physics-panel__lost">
          {stats.lost} shape{stats.lost > 1 ? "s" : ""} fell below the ground.
          <button
            type="button"
            className="physics-panel__secondary"
            onClick={() => excalidrawAPI && bringBack(excalidrawAPI)}
          >
            Bring {stats.lost > 1 ? "them" : "it"} back
          </button>
        </div>
      )}

      <label className="physics-panel__row">
        <input
          type="checkbox"
          checked={settings.enabled}
          onChange={(e) =>
            setSettings((s) => ({
              ...s,
              enabled: e.target.checked,
              gravity: e.target.checked ? s.gravity : false,
            }))
          }
        />
        Solids push each other
      </label>
      <label className="physics-panel__row">
        <input
          type="checkbox"
          checked={settings.newShapesSolid}
          onChange={(e) =>
            setSettings((s) => ({ ...s, newShapesSolid: e.target.checked }))
          }
        />
        New shapes are solid
      </label>
      <label className="physics-panel__row">
        <input
          type="checkbox"
          checked={settings.gravity}
          onChange={toggleGravity}
        />
        Gravity
      </label>
      {settings.gravity && stats.ground === 0 && (
        <div className="physics-panel__hint">
          No ground in this board: gravity is paused. Add ground or anchor a
          shape.
        </div>
      )}

      <button
        type="button"
        className="physics-panel__secondary"
        onClick={() => excalidrawAPI && addGround(excalidrawAPI)}
      >
        Add ground here
      </button>
      <button
        type="button"
        className="physics-panel__secondary"
        disabled={!stats.solid}
        onClick={() =>
          excalidrawAPI &&
          setFlags(
            excalidrawAPI,
            excalidrawAPI.getSceneElements().filter(isSolid),
            { solid: false, anchored: false, hollow: false },
          )
        }
      >
        Make everything not solid
      </button>

      <div className="physics-panel__hint">
        Solid shapes push each other out of the way while you drag them.
        <b> Anchored</b> (or locked) solid shapes never move by themselves: use
        them as ground, walls and ramps. You can still select, move and resize
        them. <b>Hollow</b> boxes, diamonds and ellipses are solid only along
        their outline: drop shapes inside them. Lines and pen strokes are solid
        along the stroke (an L or a cup holds things); closed pen loops are
        solid inside, dents included. Groups move as one piece. With gravity on, shapes fall and stack;
        drag and release quickly to throw one. Shapes that fall far below the
        lowest ground stop and can be brought back.
        <br />
        <br />
        Gravity only runs in this browser: when collaborating, only one person
        should turn it on.
      </div>
    </div>
  );
};
