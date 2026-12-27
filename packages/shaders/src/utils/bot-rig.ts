import { BotPose } from "../bot-pose";

/** By when a pose that only plays once is over, in seconds. */
export const POSE_SETTLED = 1.5;

/** Where the parts are at one moment. Lengths are artwork pixels, angles degrees. */
export interface BotStance {
  /** Whole figure off the ground. */
  hop: number;
  /** Body above its rest height; the feet stay planted. */
  bob: number;
  /** Body to the side. */
  sway: number;
  tilt: number;
  /** Forearm turned from the angle it is drawn at; positive is down. */
  arm: number;
  /** 0 to 1, how far the planted hand is lifted. */
  tap: number;
  gazeX: number;
  gazeY: number;
  /** 0 to 1, how far the lens is shut. */
  lid: number;
  /** Size of the pupil. */
  iris: number;
  /** 0 to 1, how brightly each lamp is lit. */
  green: number;
  red: number;
  amber: number;
  /** 0 to 1, how much of the colour is gone. */
  dim: number;
  /** Share of glyphs that are scrambled. */
  churn: number;
}

const REST: BotStance = {
  hop: 0,
  bob: 16,
  sway: 0,
  tilt: 0,
  arm: -22,
  tap: 0,
  gazeX: 0,
  gazeY: 0,
  lid: 0,
  iris: 1,
  green: 0.55,
  red: 0.35,
  amber: 0.6,
  dim: 0,
  churn: 0,
};

const wave = (time: number, hertz: number, phase = 0) =>
  Math.sin((time * hertz + phase) * Math.PI * 2);

/** A footfall `hertz` times a second: 0 on the ground, 1 at the top. */
const step = (time: number, hertz: number) => Math.abs(wave(time, hertz / 2));

const blink = (time: number, hertz: number) =>
  (time * hertz) % 1 < 0.5 ? 1 : 0.12;

const SEARCH_HERTZ = 0.4;
const LINE_HERTZ = 0.7;

const idle = (time: number): Partial<BotStance> => ({
  bob: 16 + 16 * wave(time, 0.3),
  arm: -22 + 6 * wave(time, 0.3, 0.25),
  lid: time % 4.2 > 4.06 ? 1 : 0,
  gazeX: 34 * Math.round(wave(time, 0.11)),
});

const STANCES = {
  [BotPose.Idle]: idle,
  [BotPose.Thinking]: (time) => ({
    bob: 30 + 20 * wave(time, 0.8),
    tilt: -5 + 2 * wave(time, 0.4),
    arm: 40 + 6 * wave(time, 0.8),
    gazeX: 44 * Math.cos(time * 5),
    gazeY: 40 * Math.sin(time * 5),
    iris: 0.85,
    green: blink(time, 3),
    red: blink(time + 1 / 6, 3),
    churn: 0.1,
  }),
  [BotPose.Searching]: (time) => ({
    bob: 30,
    sway: 46 * wave(time, SEARCH_HERTZ),
    tilt: 6 * wave(time, SEARCH_HERTZ),
    arm: -6 - 14 * wave(time, SEARCH_HERTZ),
    gazeX: 64 * wave(time, SEARCH_HERTZ),
    iris: 0.8,
    amber: 1,
  }),
  [BotPose.Working]: (time) => ({
    bob: 78 * step(time, 3),
    tilt: 5 * wave(time, 1.5),
    arm: 30 + 50 * wave(time, 1.5),
    tap: step(time, 3),
    gazeY: 36,
    green: blink(time, 6),
    red: blink(time + 1 / 12, 6),
  }),
  [BotPose.Writing]: (time) => ({
    bob: 18 * step(time, 5),
    arm: 88 + 14 * wave(time, 5),
    tap: step(time + 0.1, 5),
    gazeX: -50 + 90 * ((time * LINE_HERTZ) % 1),
    gazeY: -46,
    green: 1,
  }),
  [BotPose.Waiting]: (time) => ({
    bob: 30 + 14 * wave(time, 0.6),
    tilt: 3 * wave(time, 1.2),
    arm: -24 + 30 * wave(time, 1.2),
    iris: 1.15,
    amber: blink(time, 1.8),
  }),
  [BotPose.Done]: (time) => {
    if (time >= POSE_SETTLED) return idle(time);
    const hop = time < 0.9 ? Math.abs(Math.sin((time / 0.9) * Math.PI * 2)) : 0;
    return {
      hop: 190 * hop,
      bob: 60 * hop,
      arm: -26 + 12 * wave(time, 2.4),
      iris: 1.15,
      green: 1,
      amber: 1,
    };
  },
  [BotPose.Failed]: (time) => ({
    bob: -40,
    tilt: -7,
    arm: 82,
    lid: 0.62,
    green: 0,
    red: blink(time, 1),
    amber: 0.1,
    dim: 0.6,
  }),
} satisfies Record<BotPose, (time: number) => Partial<BotStance>>;

/** The stance `time` seconds into a pose. */
export const stanceOf = (pose: BotPose, time: number): BotStance => ({
  ...REST,
  ...STANCES[pose](time),
});

// SAFETY: `REST` is a literal of exactly the keys of `BotStance`.
const STANCE_KEYS = Object.keys(REST) as (keyof BotStance)[];

/** `share` of the way from one stance to another. */
export const blendStance = (
  from: BotStance,
  to: BotStance,
  share: number
): BotStance => {
  const stance = { ...to };
  for (const key of STANCE_KEYS) {
    stance[key] = from[key] + (to[key] - from[key]) * share;
  }
  return stance;
};

/** The artwork is this many pixels square; every coordinate below is one of them. */
const ART = 1811;
/** Side of one layer in the sheet, where the layers lie side by side. */
const LAYER_SIZE = 288;
const Layer = { Legs: 0, Hand: 1, Body: 2, Forearm: 3 } as const;
type Layer = (typeof Layer)[keyof typeof Layer];

const HIP = { x: 900, y: 1300 };
const ELBOW = { x: 1465, y: 905 };
const LENS = { x: 860, y: 898, radius: 126 };

const OUTLINE = "#14060c";
const TEAL = "#4dffe0";
const AMBER = "#ffb21a";
const PINK = "#ff7ad9";

/** How the figure is framed and which parts are exaggerated to survive its size. */
export interface BotFraming {
  x: number;
  y: number;
  size: number;
  /** Scale of the lens about its centre. */
  lens: number;
  /** Scale of the forearm about the elbow. */
  forearm: number;
  /** Whether the pose's signs are drawn in the space above the figure. */
  signs: boolean;
}

/** Leaves room for a hop and for the signs. */
export const FULL_FRAMING: BotFraming = {
  x: -10,
  y: -390,
  size: 2090,
  lens: 1.2,
  forearm: 1.9,
  signs: true,
};

/** For an icon: the figure alone, with an eye large enough to read. */
export const ICON_FRAMING: BotFraming = {
  x: 0,
  y: -130,
  size: 1860,
  lens: 1.5,
  forearm: 1.6,
  signs: false,
};

type Context = CanvasRenderingContext2D;

const disc = (
  context: Context,
  x: number,
  y: number,
  radius: number,
  color: string,
  opacity = 1
) => {
  context.globalAlpha = opacity;
  context.fillStyle = color;
  context.beginPath();
  context.arc(x, y, radius, 0, Math.PI * 2);
  context.fill();
  context.globalAlpha = 1;
};

const LINE_WIDTHS = [620, 470, 560] as const;
const STARS = [
  { x: 180, y: 40 },
  { x: 560, y: -210 },
  { x: 1340, y: -250 },
  { x: 60, y: 330 },
] as const;

/** What a pose shows around the figure. Coarse, because each shape is read back as a few glyphs. */
const SIGNS = {
  [BotPose.Idle]: null,
  [BotPose.Thinking]: (context, time) => {
    for (let index = 0; index < 3; index++) {
      const lit = Math.max(0, wave(time, 0.9, -index * 0.16));
      disc(
        context,
        150 + index * 230,
        10 - 80 * lit,
        82,
        TEAL,
        0.5 + 0.5 * lit
      );
    }
  },
  [BotPose.Searching]: (context, time) => {
    context.globalAlpha = 0.5;
    context.fillStyle = TEAL;
    context.fillRect(960 + 960 * wave(time, SEARCH_HERTZ), -260, 80, 1900);
    context.globalAlpha = 1;
  },
  [BotPose.Working]: (context, time) => {
    const tick = Math.floor(time * 12);
    for (let index = 0; index < 5; index++) {
      const along = Math.abs(Math.sin(tick * 3.7 + index * 11.3));
      const up = Math.abs(Math.sin(tick * 5.1 + index * 7.9));
      disc(
        context,
        570 + along * 560,
        1640 - up * 260,
        36,
        index % 2 === 0 ? "#fff0c0" : AMBER
      );
    }
  },
  [BotPose.Writing]: (context, time) => {
    const typed = ((time * LINE_HERTZ) % 1) * LINE_WIDTHS.length;
    for (const [index, width] of LINE_WIDTHS.entries()) {
      const share = Math.min(1, Math.max(0, typed - index));
      const y = -270 + index * 140;
      context.fillStyle = PINK;
      context.fillRect(40, y, width * share, 72);
      if (Math.floor(typed) === index) {
        context.fillStyle = "#ffffff";
        context.fillRect(40 + width * share, y - 20, 60, 112);
      }
    }
  },
  [BotPose.Waiting]: (context, time) => {
    const rise = 40 * step(time, 1.8);
    context.fillStyle = AMBER;
    context.fillRect(240, -340 - rise, 130, 290);
    disc(context, 305, 80 - rise, 76, AMBER);
  },
  [BotPose.Done]: (context, time) => {
    if (time >= POSE_SETTLED) return;
    const tick = Math.floor(time * 6);
    for (const [index, { x, y }] of STARS.entries()) {
      const reach = (tick + index) % 3 === 0 ? 45 : 100;
      context.fillStyle = index % 2 === 0 ? AMBER : TEAL;
      context.fillRect(x - reach, y - 32, reach * 2, 64);
      context.fillRect(x - 32, y - reach, 64, reach * 2);
    }
  },
  [BotPose.Failed]: (context, time) => {
    for (let index = 0; index < 3; index++) {
      const age = (time * 0.5 + index / 3) % 1;
      disc(
        context,
        1000 + 90 * Math.sin(age * 7 + index),
        160 - 460 * age,
        60 + 60 * age,
        "#9a96a4",
        1 - 0.6 * age
      );
    }
  },
} satisfies Record<BotPose, ((context: Context, time: number) => void) | null>;

/** Paints the figure onto a square canvas `pixels` wide, clearing it first. */
export const paintBot = (
  context: Context,
  pixels: number,
  layers: CanvasImageSource,
  framing: BotFraming,
  stance: BotStance,
  pose: BotPose,
  time: number
) => {
  const scale = pixels / framing.size;
  const toGround = () =>
    context.setTransform(
      scale,
      0,
      0,
      scale,
      -framing.x * scale,
      (-framing.y - stance.hop) * scale
    );
  const toBody = () => {
    toGround();
    context.translate(HIP.x + stance.sway, HIP.y - stance.bob);
    context.rotate((stance.tilt * Math.PI) / 180);
    context.translate(-HIP.x, -HIP.y);
  };
  const paintLayer = (layer: Layer) =>
    context.drawImage(
      layers,
      layer * LAYER_SIZE,
      0,
      LAYER_SIZE,
      LAYER_SIZE,
      0,
      0,
      ART,
      ART
    );
  const paintLamp = (
    x: number,
    y: number,
    radius: number,
    off: string,
    on: string,
    lit: number
  ) => {
    disc(context, x, y, radius, off);
    disc(context, x, y, radius, on, lit);
  };

  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, pixels, pixels);
  context.imageSmoothingQuality = "high";

  toGround();
  paintLayer(Layer.Legs);
  context.translate(0, -90 * stance.tap);
  paintLayer(Layer.Hand);

  toBody();
  paintLayer(Layer.Body);
  const radius = LENS.radius * framing.lens;
  disc(context, LENS.x, LENS.y, radius * 1.13, OUTLINE);
  disc(context, LENS.x, LENS.y, radius, "#ffc4f0");
  disc(context, LENS.x, LENS.y, radius * 0.86, "#ff2fc0");
  disc(
    context,
    LENS.x + stance.gazeX * framing.lens,
    LENS.y + stance.gazeY * framing.lens,
    radius * 0.37 * stance.iris,
    "#ffffff"
  );
  if (stance.lid > 0) {
    context.fillStyle = "#6d0412";
    const shut = radius * stance.lid;
    context.fillRect(LENS.x - radius, LENS.y - radius, radius * 2, shut);
    context.fillRect(LENS.x - radius, LENS.y + radius - shut, radius * 2, shut);
  }
  // The lamps beside the lens make way for it as it grows.
  const beside = 170 * (framing.lens - 1);
  paintLamp(1036 + beside, 812, 50, "#0b3b36", TEAL, stance.green);
  paintLamp(1050 + beside, 922, 50, "#3d0010", "#ff2a55", stance.red);
  disc(context, 1191, 604, 128, OUTLINE);
  paintLamp(1191, 604, 108, "#6b3a00", AMBER, stance.amber);

  context.translate(ELBOW.x, ELBOW.y);
  context.rotate((stance.arm * Math.PI) / 180);
  context.scale(framing.forearm, framing.forearm);
  context.translate(-ELBOW.x, -ELBOW.y);
  paintLayer(Layer.Forearm);

  if (framing.signs) {
    toGround();
    SIGNS[pose]?.(context, time);
  }
};
