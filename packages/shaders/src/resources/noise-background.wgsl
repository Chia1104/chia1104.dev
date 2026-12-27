import { srgbToLinear3, linearToSrgb3 } from "@vgpu/wgsl-std/color";
import { hash2 } from "@vgpu/wgsl-std/hash";
import { perlin3d } from "@vgpu/wgsl-std/noise/perlin";

const TAU: f32 = 6.28318530718;
/** How far the flow carries a point, in canvas heights. */
const FLOW_STRENGTH: f32 = 0.25;
const FIRST_CENTER: vec2f = vec2f(0.35, 0.6);
const SECOND_CENTER: vec2f = vec2f(0.7, 0.35);

struct Glow {
  base: vec4f,
  first: vec4f,
  second: vec4f,
  aspect: f32,
  radius: f32,
  grain: f32,
  time: f32,
}

@group(0) @binding(0) var<uniform> glow: Glow;

fn heading(at: vec3f) -> vec2f {
  let angle = perlin3d(at) * TAU;
  return vec2f(cos(angle), sin(angle));
}

/** Where the flow brings the light at `uv` from: three drifting layers, each finer and fainter. */
fn flow(uv: vec2f) -> vec2f {
  let at = vec2f(uv.x * glow.aspect, uv.y);
  let time = glow.time;
  let sum = heading(vec3f(at * 0.5 + vec2f(0.21, 0.35) * time, time * 0.2))
    + 0.5 * heading(vec3f(at * 1.15 + vec2f(173.5, 291.7) + vec2f(-0.2, 0.15) * time, 50.0 + time * 0.15))
    + 0.25 * heading(vec3f(at * 2.35 + vec2f(527.3, 839.1) + vec2f(0.06, -0.18) * time, 100.0 + time * 0.1));
  let carried = sum / max(length(sum), 0.001) * FLOW_STRENGTH;
  return uv + vec2f(carried.x / glow.aspect, carried.y);
}

/** Folds what the flow took past an edge back into the canvas. */
fn mirrored(uv: vec2f) -> vec2f {
  return 1.0 - abs(abs(uv) % vec2f(2.0) - 1.0);
}

fn lit(under: vec3f, color: vec4f, center: vec2f, uv: vec2f) -> vec3f {
  let reach = length((uv - center) * vec2f(glow.aspect, 1.0)) - glow.radius;
  return mix(under, srgbToLinear3(color.rgb), color.a * (1.0 - smoothstep(-1.0, 0.0, reach)));
}

@fragment fn fs_main(@builtin(position) position: vec4f, @location(0) uv: vec2f) -> @location(0) vec4f {
  let at = mirrored(flow(uv));
  let base = srgbToLinear3(glow.base.rgb);
  let light = lit(lit(base, glow.first, FIRST_CENTER, at), glow.second, SECOND_CENTER, at);
  let grain = (hash2(position.xy).x * 2.0 - 1.0) * glow.grain * 0.1;
  return vec4f(linearToSrgb3(max(light + grain, vec3f(0.0))), 1.0);
}
