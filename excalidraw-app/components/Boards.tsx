// Self-hosted "saved boards": named collaboration rooms listed on the server.
//
// Storage (nginx WebDAV under /storage/boards/, JSON autoindex):
//   <roomId>.json  { name, roomId, roomKey, created }
//   <roomId>.jpg   thumbnail, refreshed while the board is open
// The room key is stored in the board file so any device on the LAN/tailnet
// can open the board: boards trade end-to-end secrecy for convenience.

import { exportScene, useExcalidrawAPI } from "@excalidraw/excalidraw";
import {
  PlusIcon,
  TrashIcon,
  pencilIcon,
} from "@excalidraw/excalidraw/components/icons";
import { getNonDeletedElements, getSceneVersion } from "@excalidraw/element";
import { useCallback, useEffect, useRef, useState } from "react";

import { useAtomValue } from "../app-jotai";
import {
  activeRoomLinkAtom,
  collabAPIAtom,
  isCollaboratingAtom,
} from "../collab/Collab";
import {
  generateCollaborationLinkData,
  getCollaborationLink,
  getCollaborationLinkData,
} from "../data";

import "./Boards.scss";

const BOARDS_URL = "/storage/boards/";
const THUMB_INTERVAL_MS = 15000;

export type Board = {
  name: string;
  roomId: string;
  roomKey: string;
  created: number;
  updated: number;
  thumb: string | null;
};

type AutoindexEntry = { name: string; type: string; mtime: string };

const putJSON = async (url: string, data: unknown) => {
  const res = await fetch(url, { method: "PUT", body: JSON.stringify(data) });
  if (!res.ok) {
    throw new Error(`PUT ${url}: ${res.status}`);
  }
};

export const listBoards = async (): Promise<Board[]> => {
  const res = await fetch(BOARDS_URL, { cache: "no-store" });
  if (!res.ok) {
    return [];
  }
  const entries = (await res.json()) as AutoindexEntry[];
  const mtimes = new Map(
    entries.map((e) => [e.name, new Date(e.mtime).getTime()]),
  );
  const files = entries.filter(
    (e) => e.type === "file" && e.name.endsWith(".json"),
  );
  const boards = await Promise.all(
    files.map(async (e): Promise<Board | null> => {
      try {
        const r = await fetch(BOARDS_URL + e.name, { cache: "no-store" });
        const b = await r.json();
        const thumbName = `${b.roomId}.jpg`;
        const thumbTime = mtimes.get(thumbName);
        return {
          name: b.name || "Untitled",
          roomId: b.roomId,
          roomKey: b.roomKey,
          created: b.created || 0,
          updated: Math.max(mtimes.get(e.name) || 0, thumbTime || 0),
          thumb: thumbTime ? `${BOARDS_URL}${thumbName}?t=${thumbTime}` : null,
        };
      } catch {
        return null;
      }
    }),
  );
  return boards
    .filter((b): b is Board => !!b)
    .sort((a, b) => b.updated - a.updated);
};

const saveBoard = (b: Pick<Board, "name" | "roomId" | "roomKey" | "created">) =>
  putJSON(`${BOARDS_URL}${b.roomId}.json`, {
    name: b.name,
    roomId: b.roomId,
    roomKey: b.roomKey,
    created: b.created,
  });

const deleteBoard = async (roomId: string) => {
  await fetch(`${BOARDS_URL}${roomId}.json`, { method: "DELETE" });
  await fetch(`${BOARDS_URL}${roomId}.jpg`, { method: "DELETE" });
};

const openRoom = (roomId: string, roomKey: string) => {
  // full reload: switching rooms in place would merge the two scenes
  window.location.href = getCollaborationLink({ roomId, roomKey });
  window.location.reload();
};

const currentRoomId = (activeRoomLink: string | null) =>
  activeRoomLink ? getCollaborationLinkData(activeRoomLink)?.roomId : null;

const timeAgo = (ms: number) => {
  if (!ms) {
    return "";
  }
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) {
    return "just now";
  }
  if (s < 3600) {
    return `${Math.round(s / 60)} min ago`;
  }
  if (s < 86400) {
    return `${Math.round(s / 3600)} h ago`;
  }
  return new Date(ms).toLocaleDateString();
};

/** Keeps the open board's thumbnail fresh. Mount once, always. */
export const BoardThumbnailSync = () => {
  const excalidrawAPI = useExcalidrawAPI();
  const activeRoomLink = useAtomValue(activeRoomLinkAtom);
  const roomId = currentRoomId(activeRoomLink);
  const lastVersion = useRef<number>(-1);

  useEffect(() => {
    lastVersion.current = -1;
    if (!excalidrawAPI || !roomId) {
      return;
    }
    let cancelled = false;
    let isBoard: boolean | null = null;

    const tick = async () => {
      if (isBoard === null || !isBoard) {
        // re-check: the board may have been saved after the room opened
        const r = await fetch(`${BOARDS_URL}${roomId}.json`, {
          method: "HEAD",
          cache: "no-store",
        }).catch(() => null);
        isBoard = !!r?.ok;
      }
      if (!isBoard || cancelled) {
        return;
      }
      const elements = getNonDeletedElements(excalidrawAPI.getSceneElements());
      const version = getSceneVersion(elements);
      if (version === lastVersion.current) {
        return;
      }
      lastVersion.current = version;
      const appState = excalidrawAPI.getAppState();
      try {
        const blob = (await exportScene({
          type: "jpeg",
          data: {
            elements,
            appState: { ...appState, exportBackground: true },
            files: excalidrawAPI.getFiles(),
          },
          config: { maxWidthOrHeight: 400 },
        } as any)) as unknown as Blob;
        await fetch(`${BOARDS_URL}${roomId}.jpg`, {
          method: "PUT",
          body: blob,
        });
      } catch (error) {
        console.warn("board thumbnail failed", error);
      }
    };

    const first = setTimeout(tick, 3000);
    const interval = setInterval(tick, THUMB_INTERVAL_MS);
    const onHide = () => document.hidden && tick();
    document.addEventListener("visibilitychange", onHide);
    return () => {
      cancelled = true;
      clearTimeout(first);
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onHide);
    };
  }, [excalidrawAPI, roomId]);

  return null;
};

export const BoardsPanel = () => {
  const excalidrawAPI = useExcalidrawAPI();
  const collabAPI = useAtomValue(collabAPIAtom);
  const isCollaborating = useAtomValue(isCollaboratingAtom);
  const activeRoomLink = useAtomValue(activeRoomLinkAtom);
  const roomId = currentRoomId(activeRoomLink);

  const [boards, setBoards] = useState<Board[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setBoards(await listBoards());
      setError(null);
    } catch (e: any) {
      setError(e.message);
    }
  }, []);

  useEffect(() => {
    refresh();
    const i = setInterval(refresh, 20000);
    return () => clearInterval(i);
  }, [refresh]);

  const current = boards?.find((b) => b.roomId === roomId) || null;

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
      await refresh();
    } catch (e: any) {
      setError(e.message || String(e));
    } finally {
      setBusy(false);
    }
  };

  const newBoard = () =>
    run(async () => {
      const name = window.prompt("Name of the new board", "New board")?.trim();
      if (!name) {
        return;
      }
      const { roomId, roomKey } = await generateCollaborationLinkData();
      await saveBoard({ name, roomId, roomKey, created: Date.now() });
      openRoom(roomId, roomKey);
    });

  const saveCurrent = () =>
    run(async () => {
      if (!collabAPI || !excalidrawAPI) {
        return;
      }
      const name = window.prompt(
        "Save this drawing as a board named",
        excalidrawAPI.getName() || "Untitled",
      )?.trim();
      if (!name) {
        return;
      }
      if (!collabAPI.isCollaborating()) {
        // moves the current drawing into a new room on this server
        await collabAPI.startCollaboration(null);
      }
      const data = getCollaborationLinkData(window.location.href);
      if (!data) {
        throw new Error("Could not start a room for this drawing");
      }
      await saveBoard({ name, ...data, created: Date.now() });
    });

  const rename = (b: Board) =>
    run(async () => {
      const name = window.prompt("Rename board", b.name)?.trim();
      if (name && name !== b.name) {
        await saveBoard({ ...b, name });
      }
    });

  const remove = (b: Board) =>
    run(async () => {
      if (
        window.confirm(
          `Remove "${b.name}" from the board list?\n\nAnyone who still has its link can open it.`,
        )
      ) {
        await deleteBoard(b.roomId);
      }
    });

  return (
    <div className="boards-panel">
      <div className="boards-panel__actions">
        <button
          type="button"
          className="boards-panel__button boards-panel__button--primary"
          onClick={newBoard}
          disabled={busy}
        >
          {PlusIcon} New board
        </button>
        {!current && (
          <button
            type="button"
            className="boards-panel__button"
            onClick={saveCurrent}
            disabled={busy}
            title={
              isCollaborating
                ? "Add this live session to the board list"
                : "Move this drawing into a new board (starts a live session)"
            }
          >
            Save this drawing as a board
          </button>
        )}
      </div>
      {error && <div className="boards-panel__error">{error}</div>}
      {boards === null && <div className="boards-panel__empty">Loading…</div>}
      {boards?.length === 0 && (
        <div className="boards-panel__empty">
          No boards yet. Boards are live sessions saved on your server, so you
          can reopen them from any device.
        </div>
      )}
      <div className="boards-panel__list">
        {boards?.map((b) => (
          <div
            key={b.roomId}
            className={`boards-panel__card${
              b.roomId === roomId ? " boards-panel__card--current" : ""
            }`}
          >
            <button
              type="button"
              className="boards-panel__open"
              onClick={() =>
                b.roomId === roomId
                  ? excalidrawAPI?.updateScene({
                      appState: { openSidebar: null },
                    })
                  : openRoom(b.roomId, b.roomKey)
              }
              title={b.roomId === roomId ? "Open now" : `Open "${b.name}"`}
            >
              <div className="boards-panel__thumb">
                {b.thumb ? <img src={b.thumb} alt="" /> : <span>no preview</span>}
              </div>
              <div className="boards-panel__meta">
                <div className="boards-panel__name">{b.name}</div>
                <div className="boards-panel__time">
                  {b.roomId === roomId ? "open now" : timeAgo(b.updated)}
                </div>
              </div>
            </button>
            <div className="boards-panel__card-actions">
              <button
                type="button"
                title="Rename"
                onClick={() => rename(b)}
                disabled={busy}
              >
                {pencilIcon}
              </button>
              <button
                type="button"
                title="Remove from list"
                onClick={() => remove(b)}
                disabled={busy}
              >
                {TrashIcon}
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};
