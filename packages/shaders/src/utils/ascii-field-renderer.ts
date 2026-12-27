/// <reference types="@vgpu/wgsl/wgsl-types" />
import { effect, frame, sampler, surface, target, texture } from "vgpu";

import fieldGlyphs from "../resources/ascii-field-glyphs.wgsl";
import fieldTones from "../resources/ascii-field-tones.wgsl";

import { rgbaOf } from "./css-color";
import { openGpu } from "./open-gpu";
import type { createPointerTrail } from "./pointer-trail";

export interface AsciiFieldGrid {
  characters: string;
  /** Glyph cell, in 1080ths of the canvas's height. */
  cellSize: number;
  /** Most canvas pixels drawn per CSS pixel, however dense the screen. */
  maxDensity: number;
}

export interface AsciiFieldFrame {
  /** What the brightest glyphs are drawn in. */
  color: string;
  /** Moves the noise. */
  time: number;
  /** Opacity of the image over the noise. */
  opacity: number;
  trail: ReturnType<typeof createPointerTrail>;
}

const CELLS_PER_HEIGHT = 1080;
/** Atlas pixels per canvas pixel; the filter averages them back down. */
const ATLAS_SCALE = 2;
/** Font size as a share of the cell. */
const GLYPH_SIZE = 1.125;

/**
 * Prints a grid of glyphs in two passes: the first works out one brightness per cell, from noise,
 * the image and the pointer's trail, and the second stamps the glyph for it over the whole cell.
 * The canvas is transparent between glyphs. Lives until `signal` aborts; rejects where WebGPU
 * cannot run.
 */
export const createAsciiFieldRenderer = async (
  canvas: HTMLCanvasElement,
  signal: AbortSignal,
  { characters, cellSize, maxDensity }: AsciiFieldGrid
) => {
  const gpu = await openGpu(signal);
  const { queue } = gpu.gpu;
  const glyphs = [...characters];
  const rows = CELLS_PER_HEIGHT / cellSize;
  const { fontFamily } = getComputedStyle(canvas);
  const linear = sampler(gpu, { minFilter: "linear", magFilter: "linear" });

  const uploadOf = (source: ImageBitmap | HTMLCanvasElement, label: string) => {
    const { width, height } = source;
    const copy = texture(gpu, {
      kind: "2d",
      size: [width, height],
      format: "rgba8unorm-srgb",
      usage: ["texture_binding", "copy_dst", "render_attachment"],
      label,
    });
    queue.copyExternalImageToTexture(
      { source },
      { texture: copy.gpu, premultipliedAlpha: true },
      [width, height]
    );
    return copy;
  };

  const atlasOf = (cellPixels: number) => {
    const tile = Math.ceil(cellPixels) * ATLAS_SCALE;
    const sheet = document.createElement("canvas");
    sheet.width = tile * glyphs.length;
    sheet.height = tile;
    const context = sheet.getContext("2d");
    if (context) {
      context.font = `${tile * GLYPH_SIZE}px ${fontFamily}`;
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillStyle = "#ffffff";
      for (const [index, glyph] of glyphs.entries()) {
        context.fillText(glyph, (index + 0.5) * tile, tile / 2);
      }
    }
    return uploadOf(sheet, "ascii-field-atlas");
  };

  const screen = surface(gpu, canvas, {
    dpr: [0.5, maxDensity],
    clearColor: [0, 0, 0, 0],
  });
  const tones = target(gpu, {
    size: [1, 1],
    format: "r16float",
    label: "ascii-field-tones",
  });
  let picture = texture(gpu, {
    kind: "2d",
    size: [1, 1],
    format: "rgba8unorm-srgb",
    usage: ["texture_binding"],
    label: "ascii-field-blank",
  });
  let pictureAspect = 1;
  let canvasAspect = 1;
  let atlas = atlasOf(1);

  const toning = effect(gpu, fieldTones, {
    label: "ascii-field-tones",
    set: {
      field: {
        grid: [1, 1],
        cover: [1, 1],
        time: 0,
        opacity: 0,
        trailLength: 0,
      },
      image: picture,
      smooth_clamp: linear,
    },
  });
  const printing = effect(gpu, fieldGlyphs, {
    label: "ascii-field-glyphs",
    set: {
      print: { grid: [1, 1], glyphs: glyphs.length, ink: [0, 0, 0, 0] },
      tones,
      atlas,
      smooth_clamp: linear,
    },
  });

  const cover = () => {
    toning.set({
      field: {
        cover: [
          Math.max(1, pictureAspect / canvasAspect),
          Math.max(1, canvasAspect / pictureAspect),
        ],
      },
    });
  };

  screen.onResize(({ width, height }) => {
    canvasAspect = width / height;
    const grid = [rows * canvasAspect, rows];
    tones.resize([Math.ceil(rows * canvasAspect), Math.ceil(rows)]);
    toning.set({ field: { grid } });
    const worn = atlas;
    atlas = atlasOf(height / rows);
    printing.set({ print: { grid }, atlas });
    worn.destroy();
    cover();
  });

  await Promise.all([toning.compile(tones), printing.compile(screen)]);

  return {
    lost: gpu.lost,
    /** Replaces the image; it shows at the next frame's `opacity`. */
    setImage(image: ImageBitmap) {
      const worn = picture;
      picture = uploadOf(image, "ascii-field-image");
      pictureAspect = image.width / image.height;
      toning.set({ image: picture });
      worn.destroy();
      cover();
    },
    draw({ color, time, opacity, trail }: AsciiFieldFrame) {
      if (gpu.disposed) return;
      toning.set({
        field: { time, opacity, trailLength: trail.length },
        trail: trail.vectors(),
      });
      printing.set({ print: { ink: rgbaOf(color) } });
      frame(gpu, (current) => {
        current.pass(tones, toning);
        current.pass(screen, printing);
      });
    },
  };
};

export type AsciiFieldRenderer = Awaited<
  ReturnType<typeof createAsciiFieldRenderer>
>;
