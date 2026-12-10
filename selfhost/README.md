# Excalidraw, self-hosted

A fork of [Excalidraw](https://github.com/excalidraw/excalidraw) that runs
entirely on your own server: live collaboration, saved boards, images and share
links, with no Firebase, no Excalidraw+ and no third-party requests. Changes
live on the `selfhost` branch; `master` follows upstream.

## What's different from upstream

- **Self-contained storage.** Firebase and `json.excalidraw.com` are replaced
  by same-origin `/storage/` (nginx WebDAV PUT/GET into `./data`). Scenes,
  images and share links stay end-to-end encrypted in the browser, as upstream.
- **Live collaboration** through the
  [excalidraw-room](https://github.com/excalidraw/excalidraw-room) relay behind
  `/socket.io/`.
- **Removed:** Excalidraw+ promos and redirects, AI features, analytics.
  Fonts are served locally.
- **Boards** sidebar tab: named collaboration rooms with live thumbnails.
- **Present** sidebar tab: every frame is a slide (reading order, full screen,
  arrow keys / taps, collaborators can follow the presenter).
- **Physics** sidebar tab:
  - mark elements **solid**: dragging a solid shape pushes the other solids
    instead of overlapping them, in a chain; one undo reverts the drag and the
    pushes;
  - groups move as one body, labels and bound arrows follow;
  - **anchored** solids never move by themselves but stay editable: use them
    as ground, walls and ramps (locked solids behave the same);
  - **gravity**: solids fall and stack; drag and release fast to throw. It runs
    only in the tab that turned it on (not synced), so only one collaborator
    should enable it. Gravity pauses when there is no ground; shapes that
    fall 2000 px below the lowest ground stop and can be brought back.
  - collision shapes follow the drawing: open lines and pen strokes are solid
    along the stroke (an L or a U cup holds things), closed lines and pen
    loops are split into convex pieces (dents stay empty), and **hollow**
    boxes / diamonds / ellipses are solid only along their outline
    (containers, with a lid);
  - Coulomb friction (shapes rest on slopes up to ~27°) and sleeping bodies,
    so settled stacks stop completely; fast shapes are substepped so they
    don't pass through thin lines. Bodies slide but don't rotate.
- **Built with [bun](https://bun.sh)** (install + vite on the bun runtime):
  about 25 % faster Docker builds than pnpm. `bunfig.toml` uses the hoisted
  linker on purpose; the isolated one hands vite an old `sass` and the build
  fails.

## Run it

```sh
mkdir -p selfhost/certs selfhost/data/.tmp
chmod -R a+rwX selfhost/data   # nginx (uid 101) writes uploads here
# selfhost/certs/excalidraw.crt + excalidraw.key: any certificate your devices trust
docker compose -f selfhost/compose.yaml up -d --build
```

Open `https://<host>:8443`. Live collaboration needs HTTPS (WebCrypto).
Port 8080 serves the same app over plain HTTP for a TLS-terminating reverse
proxy.

**Security:** `/storage/` accepts unauthenticated PUTs (and DELETE on
`/storage/boards/`). Expose it on a LAN or VPN only, or put authentication in
front.

## Development

```sh
bun install
cd excalidraw-app && bun --bun vite      # dev server
bunx tsc -p ../tsconfig.json --noEmit    # type check (the build runs it too)
```

`bun.lock` is the lockfile this fork uses; `pnpm-lock.yaml` is upstream's and
goes stale as dependencies change here.
