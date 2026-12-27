/** Red, green, blue and opacity, 0 to 1, sRGB-encoded and not premultiplied. */
export type Rgba = readonly [number, number, number, number];

let context: CanvasRenderingContext2D | null | undefined;

/** Any CSS colour as numbers for a shader; what the browser cannot parse comes back transparent. */
export const rgbaOf = (color: string): Rgba => {
  if (context === undefined) {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    context = canvas.getContext("2d", { willReadFrequently: true });
  }
  if (!context) return [0, 0, 0, 0];
  context.clearRect(0, 0, 1, 1);
  context.fillStyle = "transparent";
  context.fillStyle = color;
  context.fillRect(0, 0, 1, 1);
  const [red = 0, green = 0, blue = 0, alpha = 0] = context.getImageData(
    0,
    0,
    1,
    1
  ).data;
  return [red / 255, green / 255, blue / 255, alpha / 255];
};
