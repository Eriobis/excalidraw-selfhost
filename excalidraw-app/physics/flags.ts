// Physics flags stored in element.customData (synced with the scene, so
// collaborators see them). The one place that defines what they mean and how
// they combine:
//
// - solid:    the element collides.
// - anchored: solid, and never moved by the simulation (ground, walls); the
//             element stays editable. Locked solid elements count as anchored.
// - hollow:   solid only along its outline (containers). Rectangles, diamonds
//             and ellipses only.
//
// Invariants kept by `customDataWith`: anchored or hollow imply solid;
// clearing solid clears the other two; hollow is dropped on shapes that can't
// be hollow.

import { isArrowElement, isFrameLikeElement } from "@excalidraw/element";
import { newElementWith } from "@excalidraw/excalidraw";

import type { ExcalidrawElement } from "@excalidraw/element/types";

export type PhysicsFlags = {
  solid: boolean;
  anchored: boolean;
  hollow: boolean;
};

const flag = (el: ExcalidrawElement, key: keyof PhysicsFlags) =>
  (el.customData as Record<string, unknown> | undefined)?.[key] === true;

export const isSolid = (el: ExcalidrawElement) => flag(el, "solid");
export const isHollow = (el: ExcalidrawElement) => flag(el, "hollow");

/** elements that can carry the solid flag */
export const canBeSolid = (el: ExcalidrawElement) =>
  !el.isDeleted &&
  !isFrameLikeElement(el) &&
  !isArrowElement(el) &&
  !(el.type === "text" && el.containerId);

export const canBeHollow = (el: ExcalidrawElement) =>
  el.type === "rectangle" || el.type === "diamond" || el.type === "ellipse";

/**
 * A solid element the simulation never moves: anchored, or locked. A body is
 * static when any of its members is (see bodies.ts). Non-solid members don't
 * count, so locking a label in a group doesn't pin the group.
 */
export const isStaticMember = (el: ExcalidrawElement) =>
  isSolid(el) && (el.locked || flag(el, "anchored"));

/** customData with `patch` applied and the flag invariants enforced */
export const customDataWith = (
  el: ExcalidrawElement,
  patch: Partial<PhysicsFlags>,
): Record<string, unknown> => {
  const next: PhysicsFlags = {
    solid: patch.solid ?? isSolid(el),
    anchored: patch.anchored ?? flag(el, "anchored"),
    hollow: patch.hollow ?? isHollow(el),
  };
  if (patch.anchored || patch.hollow) {
    next.solid = true;
  }
  if (!next.solid) {
    next.anchored = false;
    next.hollow = false;
  }
  if (!canBeHollow(el)) {
    next.hollow = false;
  }
  const customData: Record<string, unknown> = { ...el.customData };
  for (const key of Object.keys(next) as (keyof PhysicsFlags)[]) {
    if (next[key]) {
      customData[key] = true;
    } else {
      delete customData[key];
    }
  }
  return customData;
};

/** a new version of `el` with the flags patched (version bumped) */
export const withFlags = <T extends ExcalidrawElement>(
  el: T,
  patch: Partial<PhysicsFlags>,
): T => newElementWith(el, { customData: customDataWith(el, patch) } as any);
