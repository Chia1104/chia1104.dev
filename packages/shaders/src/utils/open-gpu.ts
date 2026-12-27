import { init } from "vgpu";

/**
 * A GPU context that lives until `signal` aborts. Rejects where WebGPU cannot run, and when the
 * signal aborted meanwhile. A remount draws on the same canvas, and disposing a context clears
 * the canvas's configuration, so the old one has to go before the new one is set up.
 */
export const openGpu = async (signal: AbortSignal) => {
  const gpu = await init();
  if (signal.aborted) {
    gpu.dispose();
    signal.throwIfAborted();
  }
  signal.addEventListener("abort", () => gpu.dispose(), { once: true });
  return gpu;
};
