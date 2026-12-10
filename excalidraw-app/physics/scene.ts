// Writing physics results back into the Excalidraw scene. Every scene write
// the physics feature makes goes through here, so the rules live in one
// place: live elements are never mutated (clone, then mutate the clones),
// arrows bound to moved shapes are re-routed, versions are bumped, and each
// write states its undo policy.

import {
  CaptureUpdateAction,
  convertToExcalidrawElements,
} from "@excalidraw/excalidraw";
import {
  isBindableElement,
  Scene,
  updateBoundElements,
} from "@excalidraw/element";

import type {
  ExcalidrawElement,
  NonDeletedExcalidrawElement,
} from "@excalidraw/element/types";

import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

import { withFlags } from "./flags";

import type { Body } from "./bodies";
import type { PhysicsFlags } from "./flags";
import type { AABB, Vec } from "./geometry";

type CaptureUpdate =
  typeof CaptureUpdateAction[keyof typeof CaptureUpdateAction];

/**
 * Moves each body in `offsets` (by key) with all its members, re-routing the
 * arrows bound to them. Returns the written elements, or null if nothing
 * moved.
 */
export const moveBodies = (
  api: ExcalidrawImperativeAPI,
  bodies: readonly Body[],
  offsets: ReadonlyMap<string, Vec>,
  captureUpdate: CaptureUpdate,
) => {
  const moves = new Map<string, Vec>();
  for (const b of bodies) {
    const off = offsets.get(b.key);
    if (off) {
      for (const m of b.members) {
        moves.set(m.id, off);
      }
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
export const sceneSignature = (elements: readonly ExcalidrawElement[]) => {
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

/** patches the physics flags of `targets` as one undoable step */
export const setFlags = (
  api: ExcalidrawImperativeAPI,
  targets: readonly ExcalidrawElement[],
  patch: Partial<PhysicsFlags>,
) => {
  const ids = new Set(targets.map((t) => t.id));
  if (!ids.size) {
    return;
  }
  api.updateScene({
    elements: api
      .getSceneElementsIncludingDeleted()
      .map((el) => (ids.has(el.id) ? withFlags(el, patch) : el)),
    captureUpdate: CaptureUpdateAction.IMMEDIATELY,
  });
};

/** the visible part of the scene, [minX, minY, maxX, maxY] */
export const viewBounds = (api: ExcalidrawImperativeAPI): AABB => {
  const { scrollX, scrollY, zoom, width, height } = api.getAppState();
  return [
    -scrollX,
    -scrollY,
    -scrollX + width / zoom.value,
    -scrollY + height / zoom.value,
  ];
};

/** adds an anchored (editable) ground bar near the bottom of the view */
export const addGround = (api: ExcalidrawImperativeAPI) => {
  const [x1, , x2, y2] = viewBounds(api);
  const zoom = api.getAppState().zoom.value;
  const w = x2 - x1;
  const groundH = 24;
  const [ground] = convertToExcalidrawElements([
    {
      type: "rectangle",
      x: x1 - w * 0.25,
      y: y2 - groundH - 80 / zoom,
      width: w * 1.5,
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
