// Self-hosted presentation mode: every frame on the canvas is a slide.
// Slides are ordered in reading order (rows top to bottom, then left to right).
// While presenting: view + zen mode, frame names/outlines hidden, full screen,
// arrows / space / PageUp/PageDown / tap left-right halves to navigate, Esc to
// stop. Collaborators who "follow" the presenter see the same slides.

import { useExcalidrawAPI } from "@excalidraw/excalidraw";
import {
  CloseIcon,
  chevronLeftIcon,
  chevronRight,
  playerPlayIcon,
} from "@excalidraw/excalidraw/components/icons";
import { isFrameLikeElement } from "@excalidraw/element";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { atom, useAtom } from "../app-jotai";

import type { ExcalidrawFrameLikeElement } from "@excalidraw/element/types";
import type { AppState } from "@excalidraw/excalidraw/types";

import "./Presentation.scss";

type PresentationState = {
  frameIds: string[];
  index: number;
  saved: Pick<
    AppState,
    "viewModeEnabled" | "zenModeEnabled" | "frameRendering" | "gridModeEnabled"
  >;
} | null;

const presentationAtom = atom<PresentationState>(null);

export const getSlides = (
  elements: readonly { type: string; isDeleted?: boolean }[],
): ExcalidrawFrameLikeElement[] => {
  const frames = elements.filter(
    (e) => !e.isDeleted && isFrameLikeElement(e as any),
  ) as ExcalidrawFrameLikeElement[];
  // reading order: a frame starts a new row when its top is below the
  // middle of the previous row's first frame
  const byY = [...frames].sort((a, b) => a.y - b.y);
  const rows: ExcalidrawFrameLikeElement[][] = [];
  for (const f of byY) {
    const row = rows[rows.length - 1];
    if (row && f.y < row[0].y + row[0].height / 2) {
      row.push(f);
    } else {
      rows.push([f]);
    }
  }
  return rows.flatMap((row) => row.sort((a, b) => a.x - b.x));
};

const slideName = (f: ExcalidrawFrameLikeElement, i: number) =>
  f.name || `Slide ${i + 1}`;

const usePresentation = () => {
  const excalidrawAPI = useExcalidrawAPI();
  const [state, setState] = useAtom(presentationAtom);

  const goTo = useCallback(
    (frameIds: string[], index: number) => {
      if (!excalidrawAPI) {
        return;
      }
      const frame = excalidrawAPI
        .getSceneElements()
        .find((e) => e.id === frameIds[index]);
      if (frame) {
        excalidrawAPI.setViewport({
          target: frame,
          fit: "contain",
          animation: true,
          offsets: { top: 16, bottom: 64, left: 16, right: 16 },
        });
      }
    },
    [excalidrawAPI],
  );

  const start = useCallback(
    async (startIndex = 0) => {
      if (!excalidrawAPI) {
        return;
      }
      const slides = getSlides(excalidrawAPI.getSceneElements());
      if (!slides.length) {
        return;
      }
      const appState = excalidrawAPI.getAppState();
      const frameIds = slides.map((s) => s.id);
      setState({
        frameIds,
        index: startIndex,
        saved: {
          viewModeEnabled: appState.viewModeEnabled,
          zenModeEnabled: appState.zenModeEnabled,
          frameRendering: appState.frameRendering,
          gridModeEnabled: appState.gridModeEnabled,
        },
      });
      excalidrawAPI.updateScene({
        appState: {
          viewModeEnabled: true,
          zenModeEnabled: true,
          gridModeEnabled: false,
          openSidebar: null,
          selectedElementIds: {},
          frameRendering: {
            ...appState.frameRendering,
            enabled: true,
            clip: true,
            name: false,
            outline: false,
          },
        },
      });
      try {
        if (!document.fullscreenElement) {
          await document.documentElement.requestFullscreen?.();
        }
      } catch {
        // not allowed (e.g. iPhone Safari): present in the window
      }
      // let the layout settle after fullscreen before fitting
      setTimeout(() => goTo(frameIds, startIndex), 250);
    },
    [excalidrawAPI, goTo, setState],
  );

  return { state, setState, start, goTo, excalidrawAPI };
};

/** Overlay + keyboard handling while presenting. Mount once, always. */
export const PresentationController = () => {
  const { state, setState, goTo, excalidrawAPI } = usePresentation();
  const stateRef = useRef(state);
  stateRef.current = state;

  const stop = useCallback(() => {
    const s = stateRef.current;
    if (!s) {
      return;
    }
    setState(null);
    excalidrawAPI?.updateScene({ appState: s.saved });
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
    }
  }, [excalidrawAPI, setState]);

  const step = useCallback(
    (delta: number) => {
      const s = stateRef.current;
      if (!s) {
        return;
      }
      const index = Math.min(
        s.frameIds.length - 1,
        Math.max(0, s.index + delta),
      );
      if (index !== s.index) {
        setState({ ...s, index });
        goTo(s.frameIds, index);
      }
    },
    [goTo, setState],
  );

  useEffect(() => {
    if (!state) {
      return;
    }
    const onKey = (event: KeyboardEvent) => {
      const next = ["ArrowRight", "ArrowDown", "PageDown", " ", "Enter"];
      const prev = ["ArrowLeft", "ArrowUp", "PageUp", "Backspace"];
      if (next.includes(event.key)) {
        step(1);
      } else if (prev.includes(event.key)) {
        step(-1);
      } else if (event.key === "Home") {
        step(-Infinity);
      } else if (event.key === "End") {
        step(Infinity);
      } else if (event.key === "Escape") {
        stop();
      } else {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
    };
    const onFullscreen = () => {
      // leaving fullscreen with the browser's own controls ends the show
      if (!document.fullscreenElement) {
        stop();
      }
    };
    const onResize = () => {
      const s = stateRef.current;
      s && goTo(s.frameIds, s.index);
    };
    document.body.classList.add("excalidraw-presenting");
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("fullscreenchange", onFullscreen);
    window.addEventListener("resize", onResize);
    return () => {
      document.body.classList.remove("excalidraw-presenting");
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("fullscreenchange", onFullscreen);
      window.removeEventListener("resize", onResize);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!state, step, stop, goTo]);

  if (!state) {
    return null;
  }

  return createPortal(
    <div className="presentation-overlay">
      <button
        type="button"
        className="presentation-overlay__half presentation-overlay__half--prev"
        aria-label="Previous slide"
        onClick={() => step(-1)}
      />
      <button
        type="button"
        className="presentation-overlay__half presentation-overlay__half--next"
        aria-label="Next slide"
        onClick={() => step(1)}
      />
      <div className="presentation-overlay__bar">
        <button type="button" onClick={() => step(-1)} aria-label="Previous">
          {chevronLeftIcon}
        </button>
        <span>
          {state.index + 1} / {state.frameIds.length}
        </span>
        <button type="button" onClick={() => step(1)} aria-label="Next">
          {chevronRight}
        </button>
        <button type="button" onClick={stop} aria-label="Stop presenting">
          {CloseIcon}
        </button>
      </div>
    </div>,
    document.body,
  );
};

export const PresentationPanel = () => {
  const { start, excalidrawAPI } = usePresentation();
  const [slides, setSlides] = useState<ExcalidrawFrameLikeElement[]>([]);

  useEffect(() => {
    if (!excalidrawAPI) {
      return;
    }
    const update = () => {
      const next = getSlides(excalidrawAPI.getSceneElements());
      setSlides((prev) =>
        prev.length === next.length &&
        prev.every((p, i) => p === next[i])
          ? prev
          : next,
      );
    };
    update();
    return excalidrawAPI.onChange(update);
  }, [excalidrawAPI]);

  return (
    <div className="presentation-panel">
      <button
        type="button"
        className="presentation-panel__play"
        disabled={!slides.length}
        onClick={() => start(0)}
      >
        {playerPlayIcon} Present
      </button>
      {!slides.length && (
        <div className="presentation-panel__hint">
          Each <b>frame</b> is a slide. Draw frames with the frame tool (
          <kbd>F</kbd>), then press Present. Slides play left to right, top to
          bottom. Name a frame to give its slide a title.
          <br />
          <br />
          On another device, click the presenter's avatar to follow along.
        </div>
      )}
      <ol className="presentation-panel__list">
        {slides.map((f, i) => (
          <li key={f.id}>
            <button
              type="button"
              onClick={() =>
                excalidrawAPI?.setViewport({
                  target: f,
                  fit: "contain",
                  animation: true,
                })
              }
              title="Show this slide"
            >
              <span className="presentation-panel__num">{i + 1}</span>
              <span className="presentation-panel__name">
                {slideName(f, i)}
              </span>
            </button>
            <button
              type="button"
              className="presentation-panel__from"
              onClick={() => start(i)}
              title="Present from this slide"
            >
              {playerPlayIcon}
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
};
