import { describe, expect, it } from "vitest";

import {
  TRAIL_POINTS,
  createPointerTrail,
} from "../../src/utils/pointer-trail";

/** Moves right across the canvas, one step every 10ms. */
const sweep = (steps: number, distance: number) => {
  const trail = createPointerTrail();
  for (let index = 0; index <= steps; index++) {
    trail.move((index / steps) * distance, 0.5, index * 10);
  }
  return trail;
};

describe("createPointerTrail", () => {
  it("needs two places before it draws anything", () => {
    const trail = createPointerTrail();
    trail.move(0.2, 0.5, 0);
    expect(trail.length).toBe(0);
    trail.move(0.25, 0.5, 10);
    expect(trail.length).toBe(2);
  });

  it("always hands the shader the same number of vectors", () => {
    expect(createPointerTrail().vectors()).toHaveLength(TRAIL_POINTS);
    const long = sweep(400, 40);
    expect(long.length).toBe(TRAIL_POINTS);
    expect(long.vectors()).toHaveLength(TRAIL_POINTS);
  });

  it("keeps its head under the pointer", () => {
    const trail = sweep(20, 0.4);
    const head = trail.vectors()[trail.length - 1];
    expect(head?.[0]).toBeCloseTo(0.4);
    expect(head?.[2]).toBe(0);
  });

  it("is wider the faster it is drawn", () => {
    const widthOf = (distance: number) => {
      const trail = sweep(20, distance);
      return trail.vectors()[trail.length - 1]?.[3] ?? 0;
    };
    expect(widthOf(0.4)).toBeGreaterThan(widthOf(0.05));
  });

  it("thins with age and is gone within a second", () => {
    const trail = sweep(20, 0.4);
    const fresh = trail.vectors()[0]?.[3] ?? 0;
    trail.age(0.3);
    expect(trail.vectors()[0]?.[3]).toBeLessThan(fresh);
    trail.age(1);
    expect(trail.length).toBe(0);
  });
});
