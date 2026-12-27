"use client";

import { useEffect, useEffectEvent, useRef } from "react";

import { createNoiseBackgroundRenderer } from "./utils/noise-background-renderer";
import type { NoiseBackgroundState } from "./utils/noise-background-renderer";

export interface NoiseBackgroundLayerProps extends NoiseBackgroundState {
  onReady: () => void;
  onUnavailable: () => void;
}

type Renderer = Awaited<ReturnType<typeof createNoiseBackgroundRenderer>>;

const NoiseBackgroundLayer = ({
  onReady,
  onUnavailable,
  ...state
}: NoiseBackgroundLayerProps) => {
  const canvas = useRef<HTMLCanvasElement>(null);
  const renderer = useRef<Renderer | null>(null);
  const reportReady = useEffectEvent(onReady);
  const reportUnavailable = useEffectEvent(onUnavailable);
  const currentState = useEffectEvent(() => state);

  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const controller = new AbortController();
    const { signal } = controller;
    const resizes = new ResizeObserver(() => renderer.current?.resize());
    const sightings = new IntersectionObserver((entries) =>
      renderer.current?.show(entries.at(-1)?.isIntersecting ?? true)
    );

    const start = async () => {
      const instance = await createNoiseBackgroundRenderer(
        element,
        signal,
        currentState()
      );
      signal.throwIfAborted();
      renderer.current = instance;
      // The state may have moved on while the shader compiled.
      instance.set(currentState());
      resizes.observe(element);
      sightings.observe(element);
      reportReady();
      await instance.lost;
      if (!signal.aborted) reportUnavailable();
    };
    start().catch(() => {
      if (signal.aborted) return;
      controller.abort();
      reportUnavailable();
    });

    return () => {
      controller.abort();
      resizes.disconnect();
      sightings.disconnect();
      renderer.current = null;
    };
  }, []);

  const { baseColor, colors, flowSpeed, glowRadius, grain, layerOpacity } =
    state;
  useEffect(() => {
    renderer.current?.set(currentState());
  }, [
    baseColor,
    colors,
    flowSpeed,
    glowRadius,
    grain,
    layerOpacity.first,
    layerOpacity.second,
  ]);

  return (
    <canvas
      ref={canvas}
      aria-hidden
      className="pointer-events-none absolute inset-0 size-full"
    />
  );
};

export default NoiseBackgroundLayer;
