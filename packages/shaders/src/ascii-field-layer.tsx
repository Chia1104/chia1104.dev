"use client";

import { useEffect, useEffectEvent, useRef } from "react";

import { createAsciiFieldRenderer } from "./utils/ascii-field-renderer";
import type {
  AsciiFieldGrid,
  AsciiFieldRenderer,
} from "./utils/ascii-field-renderer";
import { createPointerTrail } from "./utils/pointer-trail";

interface AsciiFieldState {
  /** `#rrggbb` the glyphs are inked in. */
  color: string;
  animating: boolean;
  paused: boolean;
}

export interface AsciiFieldLayerProps extends AsciiFieldGrid, AsciiFieldState {
  image: string | null;
  onReady: () => void;
  onUnavailable: () => void;
}

const IMAGE_FADE_MS = 450;
/**
 * The field stops redrawing this long after the reader last moved, scrolled or typed. A still
 * field costs nothing; a drifting one redraws the whole viewport every frame.
 */
const IDLE_MS = 3000;
/** How fast the noise changes. */
const DRIFT_RATE = 0.12;
/** Longest step a frame may take, so a field that slept does not jump on waking. */
const MAX_STEP_MS = 100;

const WAKE_EVENTS = ["scroll", "keydown", "touchstart"] as const;

const easeOutCubic = (progress: number) => 1 - (1 - progress) ** 3;

/** The field as plain state over its renderer: what moves, and when it may stop. */
const createField = (
  canvas: HTMLCanvasElement,
  renderer: AsciiFieldRenderer,
  initial: AsciiFieldState
) => {
  const trail = createPointerTrail();
  let state = initial;
  let time = 0;
  let last = 0;
  let frame = 0;
  let awakeUntil = 0;
  /** Opacity of the image, kept across fades so one can start where the last stopped. */
  let opacity = 0;
  let fade: { from: number; to: number; start: number } | null = null;

  const mayMove = () => state.animating && !state.paused;

  const tick = (now: number) => {
    const elapsed = Math.min(MAX_STEP_MS, now - last) / 1000;
    last = now;
    const moving = mayMove() && now < awakeUntil;
    if (moving) {
      time += elapsed * DRIFT_RATE;
      trail.age(elapsed);
    }
    if (fade) {
      const progress = state.animating
        ? Math.min(1, (now - fade.start) / IMAGE_FADE_MS)
        : 1;
      opacity = fade.from + (fade.to - fade.from) * easeOutCubic(progress);
      if (progress === 1) fade = null;
    }
    renderer.draw({ color: state.color, time, opacity, trail });
    frame = moving || fade ? requestAnimationFrame(tick) : 0;
  };

  /** Draws at least one more frame. */
  const redraw = () => {
    if (frame !== 0) return;
    last = performance.now();
    frame = requestAnimationFrame(tick);
  };

  /** Runs the field until the reader has been still for `IDLE_MS`; it then holds its last frame. */
  const wake = () => {
    if (!mayMove()) return;
    awakeUntil = performance.now() + IDLE_MS;
    redraw();
  };

  const onPointerMove = (event: PointerEvent) => {
    if (!mayMove()) return;
    const { left, top, height } = canvas.getBoundingClientRect();
    trail.move(
      (event.clientX - left) / height,
      (event.clientY - top) / height,
      event.timeStamp
    );
    wake();
  };

  const observer = new ResizeObserver(redraw);
  observer.observe(canvas);
  window.addEventListener("pointermove", onPointerMove, { passive: true });
  for (const event of WAKE_EVENTS) {
    window.addEventListener(event, wake, { passive: true });
  }
  wake();
  redraw();

  return {
    set(next: AsciiFieldState) {
      state = next;
      if (!mayMove()) trail.clear();
      wake();
      redraw();
    },
    /** A new image starts from nothing, so it develops out of the noise; no image fades out. */
    show(image: ImageBitmap | null) {
      if (image) renderer.setImage(image);
      fade = {
        from: image ? 0 : opacity,
        to: image ? 1 : 0,
        start: performance.now(),
      };
      redraw();
    },
    dispose() {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("pointermove", onPointerMove);
      for (const event of WAKE_EVENTS) {
        window.removeEventListener(event, wake);
      }
    },
  };
};

const bitmapOf = async (url: string, signal: AbortSignal) => {
  const response = await fetch(url, { signal });
  return createImageBitmap(await response.blob());
};

const AsciiFieldLayer = ({
  image,
  color,
  characters,
  cellSize,
  maxDensity,
  animating,
  paused,
  onReady,
  onUnavailable,
}: AsciiFieldLayerProps) => {
  const canvas = useRef<HTMLCanvasElement>(null);
  const field = useRef<ReturnType<typeof createField> | null>(null);
  /** The load of the image in progress; a newer image, or the end of the field, aborts it. */
  const loading = useRef<AbortController | null>(null);
  const reportReady = useEffectEvent(onReady);
  const reportUnavailable = useEffectEvent(onUnavailable);
  const currentState = useEffectEvent(() => ({ color, animating, paused }));

  const showImage = useEffectEvent(() => {
    loading.current?.abort();
    loading.current = null;
    if (!field.current) return;
    if (image === null) {
      field.current.show(null);
      return;
    }
    const controller = new AbortController();
    loading.current = controller;
    bitmapOf(image, controller.signal)
      .then((bitmap) => {
        if (!controller.signal.aborted) field.current?.show(bitmap);
        bitmap.close();
      })
      .catch(() => {
        // Aborted by a newer image, or unreadable: the field keeps what it shows.
      });
  });

  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const controller = new AbortController();
    const { signal } = controller;

    const start = async () => {
      const renderer = await createAsciiFieldRenderer(element, signal, {
        characters,
        cellSize,
        maxDensity,
      });
      signal.throwIfAborted();
      field.current = createField(element, renderer, currentState());
      showImage();
      reportReady();
      await renderer.lost;
      if (!signal.aborted) reportUnavailable();
    };
    start().catch(() => {
      if (signal.aborted) return;
      controller.abort();
      reportUnavailable();
    });

    return () => {
      loading.current?.abort();
      field.current?.dispose();
      field.current = null;
      controller.abort();
    };
  }, [characters, cellSize, maxDensity]);

  useEffect(() => {
    field.current?.set(currentState());
  }, [color, animating, paused]);

  useEffect(() => {
    showImage();
  }, [image]);

  return (
    <canvas ref={canvas} aria-hidden className="block size-full font-mono" />
  );
};

export default AsciiFieldLayer;
