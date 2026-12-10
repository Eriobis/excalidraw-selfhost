import { API } from "@excalidraw/excalidraw/tests/helpers/api";

import { buildBodies } from "../physics/bodies";
import { customDataWith, isStaticMember, withFlags } from "../physics/flags";
import { convexDecompose, isConvex, sat } from "../physics/geometry";
import {
  bringBackOffsets,
  classify,
  createWorld,
  LOST_MARGIN,
} from "../physics/world";

import type { Poly, Vec } from "../physics/geometry";
import type { WorldBody } from "../physics/world";

// --- a tiny "scene" for World tests: bodies are moved by the offsets ------

const rect = (x: number, y: number, w: number, h: number): Poly => [
  [x, y],
  [x + w, y],
  [x + w, y + h],
  [x, y + h],
];

const rotate = (p: Poly, deg: number): Poly => {
  const cx = p.reduce((s, q) => s + q[0], 0) / p.length;
  const cy = p.reduce((s, q) => s + q[1], 0) / p.length;
  const a = (deg * Math.PI) / 180;
  return p.map(([x, y]) => [
    cx + (x - cx) * Math.cos(a) - (y - cy) * Math.sin(a),
    cy + (x - cx) * Math.sin(a) + (y - cy) * Math.cos(a),
  ]);
};

const boundsOf = (p: Poly) =>
  [
    Math.min(...p.map((q) => q[0])),
    Math.min(...p.map((q) => q[1])),
    Math.max(...p.map((q) => q[0])),
    Math.max(...p.map((q) => q[1])),
  ] as [number, number, number, number];

const body = (
  key: string,
  poly: Poly,
  opts: { static?: boolean; held?: boolean } = {},
): WorldBody => ({
  key,
  polys: [poly],
  pbounds: [boundsOf(poly)],
  bounds: boundsOf(poly),
  static: !!opts.static,
  held: !!opts.held,
  ref: [boundsOf(poly)[0], boundsOf(poly)[1]],
});

const moveBody = (b: WorldBody, [dx, dy]: Vec): WorldBody => {
  const polys = b.polys.map((p) => p.map(([x, y]) => [x + dx, y + dy] as Vec));
  return {
    ...b,
    polys,
    pbounds: polys.map(boundsOf),
    bounds: [
      b.bounds[0] + dx,
      b.bounds[1] + dy,
      b.bounds[2] + dx,
      b.bounds[3] + dy,
    ],
    ref: [b.ref[0] + dx, b.ref[1] + dy],
  };
};

/** runs the World for `seconds`, applying its offsets like the scene would */
const run = (
  bodies: WorldBody[],
  seconds: number,
  { gravity = true, dt = 1 / 60, world = createWorld() } = {},
) => {
  let lastOffsets = 0;
  let lost: WorldBody[] = [];
  const frames = Math.round(seconds / dt);
  for (let f = 0; f < frames; f++) {
    const res = world.step(bodies, dt, { gravity });
    lastOffsets = res.offsets.size;
    lost = res.lost;
    bodies = bodies.map((b) => {
      const off = res.offsets.get(b.key);
      return off ? moveBody(b, off) : b;
    });
  }
  const get = (key: string) => bodies.find((b) => b.key === key)!;
  return { bodies, get, lastOffsets, lost, world };
};

const ground = () =>
  body("ground", rect(-1000, 500, 3000, 24), { static: true });

describe("physics World", () => {
  it("drops a box onto the ground, where it rests and stops reporting moves", () => {
    const { get, lastOffsets } = run(
      [ground(), body("box", rect(0, 0, 100, 100))],
      3,
    );
    expect(get("box").bounds[3]).toBeCloseTo(500, 0);
    expect(lastOffsets).toBe(0);
  });

  it("pauses gravity when there is no static body", () => {
    const { get } = run([body("box", rect(0, 0, 100, 100))], 1);
    expect(get("box").bounds[1]).toBe(0);
  });

  it("stops simulating a body once it falls LOST_MARGIN below the ground", () => {
    const { get, lost, lastOffsets } = run(
      [ground(), body("box", rect(2500, 0, 50, 50))],
      5,
    );
    expect(lost.map((b) => b.key)).toEqual(["box"]);
    expect(get("box").bounds[1]).toBeGreaterThan(524 + LOST_MARGIN);
    expect(get("box").bounds[1]).toBeLessThan(524 + LOST_MARGIN + 200);
    expect(lastOffsets).toBe(0);
  });

  it("holds a box on a gentle slope and lets it slide down a steep one", () => {
    const slope = (deg: number) =>
      body("slope", rotate(rect(-300, 200, 600, 20), deg), { static: true });
    // gentle: once settled on the slope, the box doesn't creep
    const settled = run(
      [ground(), slope(10), body("box", rect(-25, 100, 50, 50))],
      1,
    );
    const x0 = settled.get("box").bounds[0];
    const later = run(settled.bodies, 3, { world: settled.world });
    expect(Math.abs(later.get("box").bounds[0] - x0)).toBeLessThan(1);
    // steep: dropped on the slope's middle, it slides well away (downhill)
    const steep = run(
      [ground(), slope(40), body("box", rect(-25, 0, 50, 50))],
      2,
    );
    expect(Math.abs(steep.get("box").bounds[0] + 25)).toBeGreaterThan(100);
  });

  it("doesn't let a small fast box tunnel through a thin static wall", () => {
    const { get } = run(
      [
        ground(),
        body("thin", rect(-200, 300, 400, 6), { static: true }),
        body("box", rect(0, -3000, 10, 10)),
      ],
      4,
    );
    expect(get("box").bounds[3]).toBeLessThanOrEqual(300.5);
  });

  it("falls the same distance at 60 Hz and 120 Hz", () => {
    const fall = (dt: number) =>
      run([ground(), body("box", rect(0, -2000, 50, 50))], 0.5, { dt }).get(
        "box",
      ).bounds[1] + 2000;
    const at60 = fall(1 / 60);
    const at120 = fall(1 / 120);
    expect(at60).toBeGreaterThan(100);
    expect(Math.abs(at120 - at60) / at60).toBeLessThan(0.05);
  });

  it("pushes without gravity: a held body moves others and is never moved", () => {
    const world = createWorld();
    const res = world.step(
      [
        body("hand", rect(0, 0, 100, 100), { held: true }),
        body("box", rect(80, 0, 100, 100)),
      ],
      1 / 60,
      { gravity: false },
    );
    expect(res.offsets.has("hand")).toBe(false);
    expect(res.offsets.get("box")![0]).toBeCloseTo(20, 1);
  });

  it("throws a released body in the direction it was dragged", () => {
    const world = createWorld();
    let hand = body("box", rect(0, 400, 50, 50), { held: true });
    for (let i = 0; i < 5; i++) {
      world.step([ground(), hand], 1 / 60, { gravity: true });
      hand = moveBody(hand, [20, 0]); // the user drags 20 px per frame
    }
    const released = { ...hand, held: false };
    const { get } = run([ground(), released], 0.5, { world });
    expect(get("box").bounds[0]).toBeGreaterThan(released.bounds[0] + 100);
  });

  it("wakes sleeping bodies when told the scene changed", () => {
    const settled = run(
      [
        ground(),
        body("support", rect(0, 400, 100, 100)),
        body("top", rect(10, 300, 80, 100)),
      ],
      3,
    );
    const top = settled.get("top");
    expect(top.bounds[3]).toBeCloseTo(400, 0);
    // the support is deleted: the scene changed behind the World's back
    settled.world.wake();
    const after = run([ground(), top], 1, { world: settled.world });
    expect(after.get("top").bounds[3]).toBeCloseTo(500, 0);
  });

  it("brings lost bodies back above the most visible ground", () => {
    const lostBox = body("box", rect(0, 524 + LOST_MARGIN + 100, 50, 50));
    const offsets = bringBackOffsets([ground(), lostBox], [0, 0, 1000, 800]);
    const back = moveBody(lostBox, offsets.get("box")!);
    expect(back.bounds[3]).toBeCloseTo(460, 0); // 40 px above the ground
    expect(back.bounds[0]).toBeGreaterThan(0);
    expect(back.bounds[2]).toBeLessThan(1000);
    expect(classify([ground(), back]).lost).toEqual([]);
  });
});

describe("physics geometry", () => {
  it("splits a concave L into convex pieces covering the same area", () => {
    const L: Vec[] = [
      [0, 0],
      [50, 0],
      [50, 150],
      [200, 150],
      [200, 200],
      [0, 200],
    ];
    const area = (p: Vec[]) =>
      Math.abs(
        p.reduce(
          (s, [x, y], i) =>
            s + x * p[(i + 1) % p.length][1] - p[(i + 1) % p.length][0] * y,
          0,
        ) / 2,
      );
    const pieces = convexDecompose(L)!;
    expect(pieces.length).toBeGreaterThan(1);
    pieces.forEach((p) => expect(isConvex(p)).toBe(true));
    expect(pieces.reduce((s, p) => s + area(p), 0)).toBeCloseTo(area(L), 6);
  });

  it("reports the minimum translation between overlapping polygons", () => {
    const hit = sat(
      rect(0, 0, 100, 100),
      [0, 0],
      rect(90, 10, 100, 80),
      [0, 0],
    );
    expect(hit).toEqual({ nx: 1, ny: -0, depth: 10 });
    expect(
      sat(rect(0, 0, 10, 10), [0, 0], rect(20, 0, 10, 10), [0, 0]),
    ).toBeNull();
  });
});

describe("physics flags and bodies", () => {
  it("keeps the flag invariants", () => {
    const box = API.createElement({ type: "rectangle" });
    expect(customDataWith(box, { anchored: true })).toEqual({
      solid: true,
      anchored: true,
    });
    const hollowBox = withFlags(box, { hollow: true });
    expect(hollowBox.version).toBeGreaterThan(box.version);
    expect(customDataWith(hollowBox, { solid: false })).toEqual({});
    const text = API.createElement({ type: "text" });
    expect(customDataWith(text, { hollow: true })).toEqual({ solid: true });
  });

  it("uses one definition of static: a locked non-solid member doesn't pin a group", () => {
    const solid = withFlags(
      API.createElement({ type: "rectangle", groupIds: ["g"] }),
      {
        solid: true,
      },
    );
    const lockedLabel = API.createElement({
      type: "rectangle",
      x: 200,
      groupIds: ["g"],
      locked: true,
    });
    const [group] = buildBodies([solid, lockedLabel]);
    expect(group.static).toBe(false);
    expect(group.members).toHaveLength(2);

    const anchored = withFlags(API.createElement({ type: "rectangle" }), {
      anchored: true,
    });
    expect(isStaticMember(anchored)).toBe(true);
    const { groundCount } = classify(
      buildBodies([anchored, solid, lockedLabel]),
    );
    expect(groundCount).toBe(1);
  });
});
