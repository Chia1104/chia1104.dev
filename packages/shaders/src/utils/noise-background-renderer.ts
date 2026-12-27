/// <reference types="@vgpu/wgsl/wgsl-types" />
import { effect, frame, frameLoop, surface } from "vgpu";
import type { FrameLoopHandle } from "vgpu";

import noiseBackground from "../resources/noise-background.wgsl";

import { rgbaOf } from "./css-color";
import { openGpu } from "./open-gpu";

export interface NoiseBackgroundState {
  baseColor: string;
  colors: readonly [string, string];
  /** Diameter of each light, in canvas heights. */
  glowRadius: number;
  layerOpacity: { first: number; second: number };
  grain: number;
  /** 0 holds the picture still. */
  flowSpeed: number;
}

/** The lights drift slowly enough that more frames than this show nothing new. */
const FRAMES_PER_SECOND = 30;
const FLOW_RATE = 0.1;

const faded = (color: string, opacity: number) => {
  const [red, green, blue, alpha] = rgbaOf(color);
  return [red, green, blue, alpha * opacity];
};

/**
 * Two lights carried around by a flow, with grain over them, until `signal` aborts. Rejects where
 * WebGPU cannot run.
 */
export const createNoiseBackgroundRenderer = async (
  canvas: HTMLCanvasElement,
  signal: AbortSignal,
  initial: NoiseBackgroundState
) => {
  const gpu = await openGpu(signal);
  const screen = surface(gpu, canvas, { dpr: [1, 2] });
  let state = initial;
  let isVisible = true;
  let time = 0;
  let last = 0;
  let loop: FrameLoopHandle | null = null;

  const uniformsOf = (next: NoiseBackgroundState) => ({
    base: rgbaOf(next.baseColor),
    first: faded(next.colors[0], next.layerOpacity.first),
    second: faded(next.colors[1], next.layerOpacity.second),
    radius: next.glowRadius / 2,
    grain: next.grain,
  });

  const glow = effect(gpu, noiseBackground, {
    label: "noise-background",
    set: { glow: { ...uniformsOf(state), aspect: 1, time } },
  });

  const tick = () => {
    const now = performance.now();
    time += ((now - last) / 1000) * state.flowSpeed * FLOW_RATE;
    last = now;
    glow.set({ glow: { time } });
  };

  const sync = () => {
    loop?.stop();
    loop = null;
    if (gpu.disposed) return;
    if (!isVisible || state.flowSpeed === 0) {
      frame(gpu, (current) => current.pass(screen, glow));
      return;
    }
    last = performance.now();
    loop = frameLoop(
      gpu,
      (current) => {
        tick();
        current.pass(screen, glow);
      },
      { fps: FRAMES_PER_SECOND }
    );
  };

  screen.onResize(({ width, height }) => {
    glow.set({ glow: { aspect: width / height } });
  });
  await glow.compile(screen);
  signal.addEventListener("abort", () => loop?.stop(), { once: true });
  sync();

  return {
    lost: gpu.lost,
    set(next: NoiseBackgroundState) {
      state = next;
      glow.set({ glow: uniformsOf(next) });
      sync();
    },
    /** Off screen, the picture holds. */
    show(visible: boolean) {
      if (visible === isVisible) return;
      isVisible = visible;
      sync();
    },
    /** Redraws a still picture at the canvas's new size; a moving one follows by itself. */
    resize() {
      if (!loop) sync();
    },
  };
};
