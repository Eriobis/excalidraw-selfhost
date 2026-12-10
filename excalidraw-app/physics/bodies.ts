// Excalidraw elements -> physics bodies. Reads the element schema (types,
// points, angle, groups, bound text, physics flags) so that the World never
// has to.

import {
  getElementAbsoluteCoords,
  isFrameLikeElement,
  isFreeDrawElement,
  isLinearElement,
} from "@excalidraw/element";

import type {
  ExcalidrawElement,
  NonDeletedExcalidrawElement,
} from "@excalidraw/element/types";

import type { AppState } from "@excalidraw/excalidraw/types";

import {
  convexDecompose,
  convexHull,
  polyBounds,
  simplify,
  strokeQuads,
} from "./geometry";
import {
  canBeHollow,
  canBeSolid,
  isHollow,
  isSolid,
  isStaticMember,
} from "./flags";

import type { AABB, Poly, Vec } from "./geometry";
import type { WorldBody } from "./world";

/** a World body plus the scene elements that move with it */
export type Body = WorldBody & {
  /** every element that moves with the body (incl. bound text) */
  members: NonDeletedExcalidrawElement[];
};

/**
 * Convex collision pieces of an element, in scene coordinates:
 * - open lines / pen strokes: thick quads along the stroke;
 * - closed lines / pen loops: convex decomposition of the filled outline;
 * - hollow rectangles / diamonds / ellipses: thick quads along the outline;
 * - everything else: its filled (convex) box, rhombus or ellipse.
 */
export const elementPolygons = (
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
    const gap =
      first && last ? Math.hypot(last[0] - first[0], last[1] - first[1]) : 0;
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

const bodyKey = (el: ExcalidrawElement) =>
  el.groupIds.length ? `g:${el.groupIds[el.groupIds.length - 1]}` : el.id;

/**
 * Elements the user is manipulating right now (dragging, resizing, rotating,
 * creating, editing text or a line): the World treats their bodies as held,
 * i.e. infinite mass, never moved by the simulation.
 */
export const heldElementIds = (
  appState: AppState,
  pointerDown: boolean,
): Set<string> => {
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

  return heldIds;
};

export const buildBodies = (
  elements: readonly NonDeletedExcalidrawElement[],
  heldIds: ReadonlySet<string> = new Set(),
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
      static: list.some(isStaticMember),
      held: members.some((el) => heldIds.has(el.id)),
      ref: [list[0].x, list[0].y],
    });
  }
  return bodies;
};
