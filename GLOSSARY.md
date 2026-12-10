# Glossary (self-hosted fork)

Domain terms of the fork's own features. Upstream Excalidraw terms (element,
scene, frame, group, bound text) keep their usual meaning.

## Physics (`excalidraw-app/physics/`, panel in `components/Physics.tsx`)

- **Solid**: an element that collides (`customData.solid`). Only solid
  elements take part in the physics.
- **Anchored**: a solid element the simulation never moves, but that stays
  editable (`customData.anchored`). Used for ground, walls and ramps.
- **Hollow**: a solid rectangle, diamond or ellipse that is solid only along
  its outline (`customData.hollow`), so it works as a container (with a lid).
- **Physics flags**: solid, anchored and hollow together. Defined, combined and
  written only by `physics/flags.ts`.
- **Body**: what the World simulates. It is the outermost group, or a lone
  element, plus the bound text that moves with it. It has convex collision
  pieces and never rotates.
- **Static body**: a body with at least one anchored or locked solid member.
  Never moved. Also called **ground**: gravity needs at least one.
- **Held body**: a body the user is manipulating right now (dragging,
  resizing, creating, editing). It pushes with infinite mass and is never
  moved by the World.
- **Lost body**: a body that fell more than 2000 px below the lowest static
  body. It is no longer simulated until "Bring them back".
- **Sleeping body**: a body that has stayed still long enough to stop being
  simulated. It wakes on any scene change the World didn't make, or on a hard
  hit.
- **World**: the simulation module (`physics/world.ts`). Its interface is
  `createWorld().step(bodies, dt, { gravity })`, which returns offsets, lost
  bodies and the ground count, plus `wake()` and `reset()`. It owns
  velocities, sleep, substeps and friction. It knows nothing about Excalidraw.
- **Gravity**: local to one browser tab, never synced. Only one collaborator
  should run it.

## Boards and presentation

- **Board**: a named collaboration room, saved as
  `/storage/boards/<roomId>.json` (name + room key) plus a `.jpg` thumbnail.
- **Slide**: a frame, during Present; slides play in reading order.
