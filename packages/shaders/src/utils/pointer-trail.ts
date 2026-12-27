/** Matches the length of `trail` in `ascii-field-tones.wgsl`. */
export const TRAIL_POINTS = 48;

/** How long a point lasts, in seconds. */
const LIFETIME = 0.7;
/** Radius of a stroke drawn at full speed. Lengths are in canvas heights. */
const RADIUS = 0.06;
/** Share of the radius a slow stroke keeps. */
const MIN_WIDTH = 0.2;
/** Heights a second at which a stroke reaches its full width. */
const FULL_SPEED = 1.5;
/** The head slides until it is this far from the point behind it, then leaves one there. */
const SPACING = 0.03;
/** Share of a new speed taken up per move, so the width does not flicker. */
const SPEED_EASE = 0.3;

interface TrailPoint {
  x: number;
  y: number;
  age: number;
  width: number;
}

/** The pointer's recent path: a stroke that is wider the faster it moved and thins as it ages. */
export const createPointerTrail = () => {
  const points: TrailPoint[] = [];
  let speed = 0;
  let last: { x: number; y: number; at: number } | null = null;

  return {
    /** `at` is in milliseconds, `x` and `y` in canvas heights from the top left corner. */
    move(x: number, y: number, at: number) {
      const before = last;
      last = { x, y, at };
      if (!before) return;
      const distance = Math.hypot(x - before.x, y - before.y);
      if (distance === 0) return;
      const seconds = Math.max((at - before.at) / 1000, 1 / 240);
      speed += (distance / seconds - speed) * SPEED_EASE;
      const width = Math.min(
        1,
        Math.max(MIN_WIDTH, Math.sqrt(speed / FULL_SPEED))
      );
      if (points.length === 0) {
        points.push({ x: before.x, y: before.y, age: 0, width });
        points.push({ x, y, age: 0, width });
        return;
      }
      const head = points.at(-1);
      const neck = points.at(-2);
      if (
        head &&
        neck &&
        Math.hypot(head.x - neck.x, head.y - neck.y) < SPACING
      ) {
        Object.assign(head, { x, y, age: 0, width });
        return;
      }
      points.push({ x, y, age: 0, width });
      if (points.length > TRAIL_POINTS) points.shift();
    },
    age(seconds: number) {
      for (const point of points) point.age += seconds / LIFETIME;
      while ((points[0]?.age ?? 0) >= 1) points.shift();
    },
    clear() {
      points.length = 0;
      last = null;
      speed = 0;
    },
    get length() {
      return points.length;
    },
    /** Always `TRAIL_POINTS` long: position, age and radius, oldest first, then blanks. */
    vectors: () =>
      Array.from({ length: TRAIL_POINTS }, (_, index) => {
        const point = points[index];
        return point
          ? [
              point.x,
              point.y,
              point.age,
              RADIUS * point.width * (1 - point.age),
            ]
          : [0, 0, 1, 0];
      }),
  };
};
