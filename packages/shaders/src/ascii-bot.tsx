"use client";

import { useEffect, useRef } from "react";

import { cn } from "@chia/ui/utils/cn.util";

import { BotPose } from "./bot-pose";
import {
  BLANK_GLYPH,
  GLYPH_RAMP,
  glyphOfDensity,
  hash,
  inkGlyphAtlas,
  unit,
} from "./utils/ascii-glyphs";
import {
  FULL_FRAMING,
  ICON_FRAMING,
  POSE_SETTLED,
  blendStance,
  paintBot,
  stanceOf,
} from "./utils/bot-rig";
import type { BotFraming, BotStance } from "./utils/bot-rig";
import useShaderEnvironment from "./utils/use-shader-environment";

interface AsciiBotProps {
  pose?: BotPose;
  /** Sets the size, which must be square. Under 48px the figure is framed as an icon. */
  className?: string;
}

const LAYERS_URL = new URL("./resources/bot-layers.webp", import.meta.url).href;

/** Stepped like stop motion; it also keeps an icon that never rests cheap. */
const FRAME_MS = 1000 / 15;
/** How long the parts take from one pose to the next. */
const BLEND_MS = 260;
/** The moment of a pose that stands for it when nothing may move, in seconds. */
const STILL_AT = 0.3;
const ICON_BELOW = 48;
const MAX_PIXEL_RATIO = 2;
/** Samples along each side of a cell. */
const SAMPLES = 3;
/** A cell less covered than this is left empty; an icon keeps more, or its thin limbs break up. */
const MIN_COVER = 0.3;
const MIN_ICON_COVER = 0.2;
/** Pixels no brighter than this are the drawing's outlines. */
const OUTLINE_TONE = 30;

/** Sides of a cell in CSS pixels, by the size of the box. */
const cellOf = (size: number) => (size < ICON_BELOW ? 2 : size < 128 ? 3 : 4);

let layers: Promise<ImageBitmap | null> | undefined;

/** The artwork, decoded once per page load; `null` when it cannot be read. */
const loadLayers = () => {
  layers ??= fetch(LAYERS_URL)
    .then(async (response) =>
      response.ok ? createImageBitmap(await response.blob()) : null
    )
    .catch(() => {
      layers = undefined;
      return null;
    });
  return layers;
};

interface BotState {
  pose: BotPose;
  isDark: boolean;
  /** Holds one still per pose. */
  still: boolean;
}

/**
 * The bot as plain state over a 2D canvas. Each frame is painted at a few pixels per cell, then
 * read back: a cell's brightness picks its glyph, its colour tints the glyph and, thinner, the
 * cell behind it.
 */
const createBot = (
  canvas: HTMLCanvasElement,
  artwork: ImageBitmap,
  initial: BotState
) => {
  const context = canvas.getContext("2d");
  const atlas = document.createElement("canvas");
  const stage = document.createElement("canvas");
  const tint = document.createElement("canvas");
  const stageContext = stage.getContext("2d", { willReadFrequently: true });
  const tintContext = tint.getContext("2d");
  const { fontFamily } = getComputedStyle(canvas);

  let cells = 0;
  let cellPixels = 0;
  let framing: BotFraming = FULL_FRAMING;
  let colors: ImageData | null = null;
  let { pose, isDark, still } = initial;
  /** Starts settled, so a pose that plays once is not played for a bot that was just mounted. */
  let since = performance.now() - POSE_SETTLED * 1000;
  let stance: BotStance = stanceOf(pose, POSE_SETTLED);
  let leaving: BotStance | null = null;
  let last = 0;
  let frame = 0;

  const layout = () => {
    const size = canvas.clientWidth;
    const cell = cellOf(size);
    const ratio = Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO);
    framing = size < ICON_BELOW ? ICON_FRAMING : FULL_FRAMING;
    cells = Math.max(1, Math.round(size / cell));
    cellPixels = Math.max(1, Math.round((size * ratio) / cells));
    canvas.width = cells * cellPixels;
    canvas.height = cells * cellPixels;
    stage.width = cells * SAMPLES;
    stage.height = cells * SAMPLES;
    tint.width = cells;
    tint.height = cells;
    colors = tintContext?.createImageData(cells, cells) ?? null;
    inkGlyphAtlas(atlas, cellPixels, {
      ink: "#ffffff",
      accent: "#ffffff",
      paper: "transparent",
      font: fontFamily,
    });
  };

  /** Lays the glyphs of the painted figure down in white and fills `colors` with what tints them. */
  const read = (data: Uint8ClampedArray, target: ImageData, tick: number) => {
    if (!context) return;
    const width = cells * SAMPLES;
    const minCover = framing === ICON_FRAMING ? MIN_ICON_COVER : MIN_COVER;
    for (let index = 0; index < cells * cells; index++) {
      const column = index % cells;
      const row = Math.floor(index / cells);
      let cover = 0;
      let light = 0;
      let paint = 0;
      let red = 0;
      let green = 0;
      let blue = 0;
      for (let sample = 0; sample < SAMPLES * SAMPLES; sample++) {
        const x = column * SAMPLES + (sample % SAMPLES);
        const y = row * SAMPLES + Math.floor(sample / SAMPLES);
        const at = (y * width + x) * 4;
        const alpha = (data[at + 3] ?? 0) / 255;
        if (alpha === 0) continue;
        const r = data[at] ?? 0;
        const g = data[at + 1] ?? 0;
        const b = data[at + 2] ?? 0;
        const tone = Math.max(r, g, b);
        // An outline thins the glyph but does not muddy the colour of what it runs through.
        const share = alpha * Math.max(0, tone - OUTLINE_TONE);
        cover += alpha;
        light += alpha * tone;
        paint += share;
        red += r * share;
        green += g * share;
        blue += b * share;
      }
      const to = index * 4;
      const covered = cover / (SAMPLES * SAMPLES);
      target.data[to + 3] = 0;
      if (covered < minCover || paint === 0) continue;

      const density =
        Math.min(1, Math.max(0, (light / cover / 255 - 0.1) / 0.7)) *
        Math.min(1, covered * 1.25);
      const glyph =
        unit(index, tick) < stance.churn
          ? hash(tick, index) % GLYPH_RAMP.length
          : glyphOfDensity(density);
      if (glyph !== BLANK_GLYPH) {
        context.drawImage(
          atlas,
          glyph * cellPixels,
          0,
          cellPixels,
          cellPixels,
          column * cellPixels,
          row * cellPixels,
          cellPixels,
          cellPixels
        );
      }

      // Glyphs cover little of a cell, so its colour is pushed away from the page's.
      red /= paint;
      green /= paint;
      blue /= paint;
      const tone = Math.max(red, green, blue);
      const saturation = 1 - Math.min(red, green, blue) / tone;
      const wanted = isDark
        ? Math.max(tone, 150 + 60 * density)
        : 110 + 40 * density + 80 * saturation * density;
      const grey = (red + green + blue) / 3;
      const lift = wanted / tone;
      target.data[to] = (red + (grey - red) * stance.dim) * lift;
      target.data[to + 1] = (green + (grey - green) * stance.dim) * lift;
      target.data[to + 2] = (blue + (grey - blue) * stance.dim) * lift;
      target.data[to + 3] = 255;
    }
  };

  const paint = (now: number) => {
    if (!context || !stageContext || !tintContext || !colors) return;
    const time = still ? STILL_AT : (now - since) / 1000;
    const blend = still || !leaving ? 1 : (now - since) / BLEND_MS;
    const wanted = stanceOf(pose, time);
    if (blend >= 1) leaving = null;
    stance = leaving
      ? blendStance(leaving, wanted, 1 - (1 - blend) ** 3)
      : wanted;

    paintBot(stageContext, stage.width, artwork, framing, stance, pose, time);
    const { data } = stageContext.getImageData(0, 0, stage.width, stage.height);

    const { width, height } = canvas;
    context.globalCompositeOperation = "source-over";
    context.clearRect(0, 0, width, height);
    read(data, colors, Math.floor(now / FRAME_MS));
    tintContext.putImageData(colors, 0, 0);

    context.imageSmoothingEnabled = false;
    context.globalCompositeOperation = "source-in";
    context.drawImage(tint, 0, 0, width, height);
    if (!isDark) {
      context.globalCompositeOperation = "source-atop";
      context.fillStyle = "rgb(0 0 0 / 0.3)";
      context.fillRect(0, 0, width, height);
    }
    // At an icon's size the glyphs are only a texture, so the cells carry the figure.
    context.globalCompositeOperation = "destination-over";
    context.globalAlpha =
      (framing === ICON_FRAMING ? 0.55 : 0.34) + (isDark ? 0 : 0.14);
    context.drawImage(tint, 0, 0, width, height);
    context.globalAlpha = 1;
  };

  const tick = (now: number) => {
    // A little early is on time: display frames do not divide evenly into these.
    if (now - last >= FRAME_MS - 4) {
      last = now;
      paint(now);
    }
    frame = requestAnimationFrame(tick);
  };

  const run = () => {
    cancelAnimationFrame(frame);
    if (still) paint(performance.now());
    else frame = requestAnimationFrame(tick);
  };

  layout();
  run();

  return {
    set(next: BotState) {
      if (next.pose !== pose) {
        leaving = stance;
        since = performance.now();
      }
      ({ pose, isDark, still } = next);
      run();
    },
    resize() {
      layout();
      run();
    },
    destroy() {
      cancelAnimationFrame(frame);
    },
  };
};

/**
 * The site's agent, a red four-legged robot drawn in glyphs, acting out `pose`. It holds one
 * still per pose under the system's reduced-motion setting. Decorative: whatever the pose means
 * has to be said in text beside it.
 */
export const AsciiBot = ({ pose = BotPose.Idle, className }: AsciiBotProps) => {
  const canvas = useRef<HTMLCanvasElement>(null);
  const bot = useRef<ReturnType<typeof createBot> | null>(null);
  const { isDarkMode, reduceMotion } = useShaderEnvironment();
  const latest = useRef<BotState>({
    pose,
    isDark: isDarkMode,
    still: reduceMotion,
  });

  useEffect(() => {
    latest.current = { pose, isDark: isDarkMode, still: reduceMotion };
    bot.current?.set(latest.current);
  }, [pose, isDarkMode, reduceMotion]);

  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    let observer: ResizeObserver | undefined;
    let unmounted = false;
    void loadLayers().then((artwork) => {
      if (unmounted || !artwork) return;
      const instance = createBot(element, artwork, latest.current);
      bot.current = instance;
      observer = new ResizeObserver(() => instance.resize());
      observer.observe(element);
    });
    return () => {
      unmounted = true;
      observer?.disconnect();
      bot.current?.destroy();
      bot.current = null;
    };
  }, []);

  return (
    <canvas
      ref={canvas}
      aria-hidden
      className={cn("block size-24 font-mono", className)}
    />
  );
};
