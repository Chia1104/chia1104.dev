import { luminance } from "@vgpu/wgsl-std/color";
import { perlin2d } from "@vgpu/wgsl-std/noise/perlin";

const OCTAVES: i32 = 3;
const GOLDEN_ANGLE: f32 = 2.39996322973;
/** Brightness of the trail where it is about to end. */
const OLD_TRAIL: f32 = 0.323;

struct Field {
  /** Columns and rows of the grid; the last column may be cut by the canvas's edge. */
  grid: vec2f,
  /** Size of the image drawn to cover the canvas, in canvas sizes. */
  cover: vec2f,
  time: f32,
  opacity: f32,
  trailLength: f32,
}

@group(0) @binding(0) var<uniform> field: Field;
/** The pointer's path, oldest first: position in canvas heights, age and radius. */
@group(0) @binding(1) var<uniform> trail: array<vec4f, 48>;
@group(0) @binding(2) var image: texture_2d<f32>;
@group(0) @binding(3) var smooth_clamp: sampler;

/** Octaves of noise that each drift their own way, so the field changes without travelling. */
fn drift(at: vec2f) -> f32 {
  var sum = 0.0;
  var weight = 0.0;
  var amplitude = 1.0;
  var frequency = 2.0;
  for (var octave = 0; octave < OCTAVES; octave++) {
    let angle = f32(octave) * GOLDEN_ANGLE;
    sum += amplitude * perlin2d(at * frequency + vec2f(cos(angle), sin(angle)) * field.time);
    weight += amplitude;
    amplitude *= 0.6;
    frequency *= 2.0;
  }
  return clamp(sum / weight * 0.5 + 0.5, 0.0, 1.0);
}

/** How brightly the pointer's trail lights `at`. */
fn trailed(at: vec2f) -> f32 {
  let edge = 0.5 / field.grid.y;
  var nearest = 100.0;
  var age = 1.0;
  for (var index = 1; index < i32(field.trailLength); index++) {
    let older = trail[index - 1];
    let newer = trail[index];
    let along = newer.xy - older.xy;
    let share = clamp(dot(at - older.xy, along) / max(dot(along, along), 0.00000001), 0.0, 1.0);
    let reach = length(at - older.xy - along * share) - mix(older.w, newer.w, share);
    if (reach < nearest) {
      nearest = reach;
      age = mix(older.z, newer.z, share);
    }
  }
  let coverage = (1.0 - smoothstep(-edge, edge, nearest)) * (1.0 - smoothstep(0.8, 1.0, age));
  return coverage * mix(1.0, OLD_TRAIL, age);
}

/** One pixel per cell: the brightness its glyph is picked from. */
@fragment fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let uv = position.xy / field.grid;
  let aspect = field.grid.x / field.grid.y;
  let picture = textureSampleLevel(image, smooth_clamp, (uv - 0.5) / field.cover + 0.5, 0.0);
  let noise = drift((uv - 0.5) * vec2f(aspect, 1.0));
  let under = mix(noise, luminance(picture.rgb), picture.a * field.opacity);
  // Screened, so the trail brightens the picture without flattening it.
  let tone = 1.0 - (1.0 - under) * (1.0 - trailed(vec2f(uv.x * aspect, uv.y)));
  return vec4f(tone, 0.0, 0.0, 1.0);
}
