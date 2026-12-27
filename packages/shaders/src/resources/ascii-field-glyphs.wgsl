/** Below 1, so the dark half of a picture still gets a range of glyphs. */
const GAMMA: f32 = 0.8;

struct Print {
  grid: vec2f,
  glyphs: f32,
  ink: vec4f,
}

@group(0) @binding(0) var<uniform> print: Print;
@group(0) @binding(1) var tones: texture_2d<f32>;
/** The glyphs in one row, densest first. */
@group(0) @binding(2) var atlas: texture_2d<f32>;
@group(0) @binding(3) var smooth_clamp: sampler;

@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {
  let at = uv * print.grid;
  let tone = textureLoad(tones, vec2i(at), 0).r;
  let glyph = clamp(floor((1.0 - pow(tone, GAMMA)) * print.glyphs), 0.0, print.glyphs - 1.0);
  let inside = fract(at);
  let mark = textureSampleLevel(atlas, smooth_clamp, vec2f((glyph + inside.x) / print.glyphs, inside.y), 0.0).a;
  return vec4f(print.ink.rgb, 1.0) * mark * tone;
}
