# `@chia/shaders`

Reusable shader and canvas components with their local rendering resources. WebGPU goes through `vgpu`.

## Boundaries

- Keep shader materials, uniforms and rendering helpers local to this package.
- Export reusable visual components; app layout, content and product state stay in consumers.
- Avoid introducing a second design-token source. UI colors and themes come from `@chia/themes` or explicit shader inputs.
- WGSL lives in `src/resources/*.wgsl` and is prepared at build time, so a consumer's bundler must register the `@vgpu/wgsl` loader for `*.wgsl`; `vgpu` and `@vgpu/wgsl` share one artifact format and are upgraded together. The bundler does not validate WGSL: run `vgpu check <file> --require-validation` after changing it.
- A GPU context belongs to one mount and ends with its `AbortSignal` (`utils/open-gpu.ts`). Every component must say when WebGPU is unavailable, so its consumer can fall back.
