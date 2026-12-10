// The physics World: pure simulation, no Excalidraw, no DOM.
//
//   const world = createWorld();
//   const { offsets, lost, groundCount } = world.step(bodies, dt, { gravity });
//   world.wake(); // after any change the World didn't cause
//
// The World owns all state that must survive between frames (velocities,
// sleeping bodies, the last position of held bodies for throwing) and every
// rule about it:
// - bodies translate only (no rotation); static bodies never move; held
//   bodies (the user is manipulating them) push with infinite mass;
// - gravity needs a static body ("ground"); without one it pauses;
// - a body more than LOST_MARGIN below the lowest static body is lost: no
//   longer simulated, reported in `lost`;
// - separation is SAT + position-based dynamics, with Coulomb friction on
//   positions and substeps so fast bodies don't tunnel through thin walls;
// - a body that stays still for SLEEP_FRAMES frames sleeps until `wake()` or
//   a hard hit;
// - without gravity there is no inertia, friction or sleep: overlaps are
//   just resolved.

import { boundsOverlap, sat } from "./geometry";

import type { AABB, Poly, Vec } from "./geometry";

export type WorldBody = {
  /** stable identity across frames (velocity, sleep and throw tracking) */
  key: string;
  /** convex collision pieces, scene coordinates */
  polys: Poly[];
  /** bounds of each piece */
  pbounds: AABB[];
  /** bounds of the whole body */
  bounds: AABB;
  static: boolean;
  held: boolean;
  /** current position of the body, used to measure a held body's velocity */
  ref: Vec;
};

export type StepResult = {
  /** displacement to apply to each body that moved */
  offsets: Map<string, Vec>;
  /** bodies that fell more than LOST_MARGIN below the lowest static body */
  lost: WorldBody[];
  /** number of static bodies */
  groundCount: number;
};

const GRAVITY = 2400; // scene px / s²
const MAX_SPEED = 3000; // scene px / s
const MIN_DT = 1 / 240;
const MAX_DT = 1 / 30; // longer frames (tab in background) are slowed down
const SUBSTEP_MOVE = 5; // px; max move per substep (walls are >= 6 px thick)
const MAX_SUBSTEPS = 10;
const ITERATIONS = 6;
const EPSILON = 0.02; // px; smaller net moves are not reported
const AIR_DAMPING = 0.995; // per 1/60 s
export const LOST_MARGIN = 2000; // px below the lowest static body
// Coulomb friction, applied to positions (XPBD style): a contact sticks while
// the tangential slip is below MU_STATIC × penetration, so a body rests on
// slopes up to atan(MU_STATIC) ≈ 27°; sliding loses MU_KINETIC × penetration
// (deceleration ≈ MU_KINETIC × g on flat ground).
const MU_STATIC = 0.5;
const MU_KINETIC = 0.4;
const SLEEP_EPS = 0.15; // px per frame
const SLEEP_FRAMES = 30;
const WAKE_DEPTH = 1.5; // px of penetration from an awake body wakes a sleeper

/**
 * Splits bodies into simulated and lost ones. `hasGround` is false when there
 * is no static body at all.
 */
export const classify = <B extends WorldBody>(bodies: B[]) => {
  let groundY = -Infinity;
  let groundCount = 0;
  for (const b of bodies) {
    if (b.static) {
      groundY = Math.max(groundY, b.bounds[3]);
      groundCount++;
    }
  }
  const hasGround = groundCount > 0;
  const active: B[] = [];
  const lost: B[] = [];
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
  return { active, lost, hasGround, groundCount };
};

/**
 * Where to drop lost bodies so they land on a ground again: just above the
 * static body that overlaps the view most (else the one closest to its
 * centre), side by side, centred on the visible part of that ground.
 * `view` = [minX, minY, maxX, maxY] in scene coordinates.
 */
export const bringBackOffsets = (
  bodies: WorldBody[],
  view: AABB,
): Map<string, Vec> => {
  const { lost } = classify(bodies);
  const grounds = bodies.filter((b) => b.static);
  const offsets = new Map<string, Vec>();
  if (!lost.length || !grounds.length) {
    return offsets;
  }
  const [vx1, vy1, vx2, vy2] = view;
  const vcx = (vx1 + vx2) / 2;
  const vcy = (vy1 + vy2) / 2;
  const overlap = (g: WorldBody) =>
    Math.max(0, Math.min(g.bounds[2], vx2) - Math.max(g.bounds[0], vx1));
  const dist = (g: WorldBody) =>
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
    offsets.set(b.key, [
      x - b.bounds[0],
      ground.bounds[1] - 40 - h - b.bounds[1],
    ]);
    x += b.bounds[2] - b.bounds[0] + gap;
  }
  return offsets;
};

type Velocity = { vx: number; vy: number };
type Sim = WorldBody & { off: Vec };

export const createWorld = () => {
  const velocities = new Map<string, Velocity>();
  const asleep = new Set<string>();
  const still = new Map<string, number>();
  let lastHeld = new Map<string, Vec>();

  const forgetMotion = () => {
    velocities.clear();
    asleep.clear();
    still.clear();
  };

  const step = (
    bodies: WorldBody[],
    frameDt: number,
    options: { gravity: boolean },
  ): StepResult => {
    const dt = Math.min(MAX_DT, Math.max(MIN_DT, frameDt || 1 / 60));
    const { active, lost, hasGround, groundCount } = classify(bodies);
    for (const b of lost) {
      velocities.delete(b.key);
    }
    // no ground at all: nothing to land on, so gravity pauses
    const gravity = options.gravity && hasGround;

    // velocity of held bodies, so that releasing one throws it
    const held = new Map<string, Vec>();
    for (const b of active) {
      if (!b.held) {
        continue;
      }
      held.set(b.key, b.ref);
      const prev = lastHeld.get(b.key);
      if (prev) {
        const v = velocities.get(b.key) ?? { vx: 0, vy: 0 };
        // smoothed over a few frames
        v.vx = v.vx * 0.5 + ((b.ref[0] - prev[0]) / dt) * 0.5;
        v.vy = v.vy * 0.5 + ((b.ref[1] - prev[1]) / dt) * 0.5;
        velocities.set(b.key, v);
      }
    }
    lastHeld = held;
    if (!gravity) {
      forgetMotion();
    }

    const sims: Sim[] = active.map((b) => ({ ...b, off: [0, 0] }));
    const sleeping = (b: Sim) => gravity && asleep.has(b.key);
    const dynamic = (b: Sim) => !b.static && !b.held && !sleeping(b);

    // substeps: no body moves more than SUBSTEP_MOVE px per substep
    let substeps = 1;
    if (gravity) {
      const damping = Math.pow(AIR_DAMPING, dt * 60);
      for (const b of sims) {
        if (!dynamic(b)) {
          continue;
        }
        const v = velocities.get(b.key) ?? { vx: 0, vy: 0 };
        v.vx *= damping;
        v.vy *= damping;
        const sp = Math.hypot(v.vx, v.vy);
        if (sp > MAX_SPEED) {
          v.vx = (v.vx / sp) * MAX_SPEED;
          v.vy = (v.vy / sp) * MAX_SPEED;
        }
        velocities.set(b.key, v);
        const move = (Math.min(sp, MAX_SPEED) + GRAVITY * dt) * dt;
        substeps = Math.max(substeps, Math.ceil(move / SUBSTEP_MOVE));
      }
      substeps = Math.min(substeps, MAX_SUBSTEPS);
    }
    const h = dt / substeps;

    for (let sub = 0; sub < substeps; sub++) {
      // integrate
      const before = new Map<Sim, Vec>();
      if (gravity) {
        for (const b of sims) {
          if (!dynamic(b)) {
            continue;
          }
          const v = velocities.get(b.key)!;
          v.vy += GRAVITY * h;
          before.set(b, b.off);
          b.off = [b.off[0] + v.vx * h, b.off[1] + v.vy * h];
        }
      }

      // resolve overlaps
      for (let iter = 0; iter < ITERATIONS; iter++) {
        let any = false;
        for (let i = 0; i < sims.length; i++) {
          const A = sims[i];
          for (let j = i + 1; j < sims.length; j++) {
            const B = sims[j];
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
                  asleep.delete(A.key);
                  asleep.delete(B.key);
                }
                // friction: remove (all / part of) the relative tangential
                // displacement of this substep
                const pa = before.get(A) ?? A.off;
                const pb = before.get(B) ?? B.off;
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
      for (const [b, prev] of before) {
        velocities.set(b.key, {
          vx: (b.off[0] - prev[0]) / h,
          vy: (b.off[1] - prev[1]) / h,
        });
      }
    }

    const offsets = new Map<string, Vec>();
    for (const b of sims) {
      if (!dynamic(b)) {
        continue;
      }
      const len = Math.hypot(b.off[0], b.off[1]);
      if (gravity) {
        const n = len < SLEEP_EPS ? (still.get(b.key) ?? 0) + 1 : 0;
        still.set(b.key, n);
        if (n >= SLEEP_FRAMES) {
          asleep.add(b.key);
          velocities.set(b.key, { vx: 0, vy: 0 });
          continue;
        }
      }
      if (len < EPSILON) {
        if (gravity) {
          velocities.set(b.key, { vx: 0, vy: 0 });
        }
        continue;
      }
      offsets.set(b.key, b.off);
    }
    return { offsets, lost, groundCount };
  };

  return {
    step,
    /** something changed that the World didn't cause: wake every body */
    wake: () => {
      asleep.clear();
      still.clear();
    },
    /** forget all motion (physics turned off) */
    reset: () => {
      forgetMotion();
      lastHeld = new Map();
    },
  };
};

export type World = ReturnType<typeof createWorld>;
