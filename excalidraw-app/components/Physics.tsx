// Physics feature, React side: the controller that runs the World every
// animation frame, and the sidebar panel. The simulation itself lives in
// ../physics/ (world.ts = the World, bodies.ts = elements -> bodies,
// scene.ts = writes back, flags.ts = the solid/anchored/hollow flags).
//
// Gravity is local to this browser tab (settings are not synced). Only one
// collaborator should turn it on, otherwise two Worlds fight over the scene.

import { CaptureUpdateAction, useExcalidrawAPI } from "@excalidraw/excalidraw";
import { boltIcon } from "@excalidraw/excalidraw/components/icons";
import { useCallback, useEffect, useRef, useState } from "react";

import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

import { appJotaiStore, atom, useAtom, useAtomValue } from "../app-jotai";
import { buildBodies, heldElementIds } from "../physics/bodies";
import {
  canBeHollow,
  canBeSolid,
  customDataWith,
  isHollow,
  isSolid,
  isStaticMember,
} from "../physics/flags";
import {
  addGround,
  moveBodies,
  sceneSignature,
  setFlags,
  viewBounds,
} from "../physics/scene";
import { bringBackOffsets, classify, createWorld } from "../physics/world";

import "./Physics.scss";

// ---------------------------------------------------------------------------
// settings and the World's per-frame snapshot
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

/** published by the controller after every World step, read by the panel */
type PhysicsSnapshot = { lost: number; ground: number };
const physicsSnapshotAtom = atom<PhysicsSnapshot>({ lost: 0, ground: 0 });

const publishSnapshot = (next: PhysicsSnapshot) => {
  const prev = appJotaiStore.get(physicsSnapshotAtom);
  if (prev.lost !== next.lost || prev.ground !== next.ground) {
    appJotaiStore.set(physicsSnapshotAtom, next);
  }
};

// ---------------------------------------------------------------------------
// controller
// ---------------------------------------------------------------------------

/** Runs the World. Mount once, always. */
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
    const world = createWorld();
    let pointerDown = false;
    let raf = 0;
    let applying = false;
    let lastWritten = "";
    let lastFrame = 0;

    const tick = (now: number) => {
      raf = 0;
      const dt = lastFrame ? (now - lastFrame) / 1000 : 0;
      lastFrame = now;
      if (api.isDestroyed) {
        return;
      }
      const s = settingsRef.current;
      const elements = api.getSceneElements();
      if (!s.enabled) {
        world.reset();
        const { lost, groundCount } = classify(buildBodies(elements));
        publishSnapshot({ lost: lost.length, ground: groundCount });
        return;
      }
      const appState = api.getAppState();
      if (appState.viewModeEnabled) {
        schedule();
        return;
      }
      // anything changed that the World didn't write (user, collaborator)
      if (sceneSignature(elements) !== lastWritten || pointerDown) {
        world.wake();
      }
      const bodies = buildBodies(
        elements,
        heldElementIds(appState, pointerDown),
      );
      const { offsets, lost, groundCount } = world.step(bodies, dt, {
        gravity: s.gravity,
      });
      publishSnapshot({ lost: lost.length, ground: groundCount });

      const moved = offsets.size > 0;
      if (moved) {
        applying = true;
        try {
          // pushes during a user gesture are undone together with it;
          // gravity motion is not recorded in history
          const written = moveBodies(
            api,
            bodies,
            offsets,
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
      } else {
        lastWritten = sceneSignature(elements);
      }
      if (s.gravity || moved || pointerDown) {
        schedule();
      } else {
        lastFrame = 0; // the next tick starts a new run of frames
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
          customData: customDataWith(el, { solid: true }),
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

const bringBack = (api: ExcalidrawImperativeAPI) => {
  const bodies = buildBodies(api.getSceneElements());
  moveBodies(
    api,
    bodies,
    bringBackOffsets(bodies, viewBounds(api)),
    CaptureUpdateAction.IMMEDIATELY,
  );
};

type SelectionStats = {
  selected: number;
  selectedSolid: number;
  selectedAnchored: number;
  selectedHollowable: number;
  selectedHollow: number;
  solid: number;
};

export const PhysicsPanel = () => {
  const excalidrawAPI = useExcalidrawAPI();
  const [settings, setSettings] = useAtom(physicsSettingsAtom);
  const snapshot = useAtomValue(physicsSnapshotAtom);
  const [stats, setStats] = useState<SelectionStats>({
    selected: 0,
    selectedSolid: 0,
    selectedAnchored: 0,
    selectedHollowable: 0,
    selectedHollow: 0,
    solid: 0,
  });

  useEffect(() => {
    if (!excalidrawAPI) {
      return;
    }
    const update = () => {
      const appState = excalidrawAPI.getAppState();
      const next: SelectionStats = {
        selected: 0,
        selectedSolid: 0,
        selectedAnchored: 0,
        selectedHollowable: 0,
        selectedHollow: 0,
        solid: 0,
      };
      for (const el of excalidrawAPI.getSceneElements()) {
        if (!canBeSolid(el)) {
          continue;
        }
        const s = isSolid(el);
        next.solid += s ? 1 : 0;
        if (appState.selectedElementIds[el.id]) {
          next.selected++;
          next.selectedSolid += s ? 1 : 0;
          next.selectedAnchored += isStaticMember(el) ? 1 : 0;
          if (canBeHollow(el)) {
            next.selectedHollowable++;
            next.selectedHollow += s && isHollow(el) ? 1 : 0;
          }
        }
      }
      setStats((prev) =>
        (Object.keys(next) as (keyof SelectionStats)[]).every(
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
    if (!settings.gravity && snapshot.ground === 0) {
      addGround(excalidrawAPI);
    }
    setSettings((s) => ({ ...s, gravity: !s.gravity, enabled: true }));
  }, [excalidrawAPI, settings.gravity, snapshot.ground, setSettings]);

  const allSelectedSolid =
    stats.selected > 0 && stats.selectedSolid === stats.selected;
  const allSelectedAnchored =
    stats.selected > 0 && stats.selectedAnchored === stats.selected;
  const allSelectedHollow =
    stats.selectedHollowable > 0 &&
    stats.selectedHollow === stats.selectedHollowable;

  return (
    <div className="physics-panel">
      <button
        type="button"
        className="physics-panel__primary"
        disabled={!stats.selected}
        onClick={() =>
          excalidrawAPI &&
          setFlags(excalidrawAPI, selectedSolidable(excalidrawAPI), {
            solid: !allSelectedSolid,
          })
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
          setFlags(excalidrawAPI, selectedSolidable(excalidrawAPI), {
            anchored: !allSelectedAnchored,
          })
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
            { hollow: !allSelectedHollow },
          )
        }
      >
        {allSelectedHollow
          ? "Make selection filled"
          : "Make selection hollow (container)"}
      </button>
      {snapshot.lost > 0 && (
        <div className="physics-panel__lost">
          {snapshot.lost} shape{snapshot.lost > 1 ? "s" : ""} fell below the
          ground.
          <button
            type="button"
            className="physics-panel__secondary"
            onClick={() => excalidrawAPI && bringBack(excalidrawAPI)}
          >
            Bring {snapshot.lost > 1 ? "them" : "it"} back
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
      {settings.gravity && snapshot.ground === 0 && (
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
            { solid: false },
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
        solid inside, dents included. Groups move as one piece. With gravity on,
        shapes fall and stack; drag and release quickly to throw one. Shapes
        that fall far below the lowest ground stop and can be brought back.
        <br />
        <br />
        Gravity only runs in this browser: when collaborating, only one person
        should turn it on.
      </div>
    </div>
  );
};
