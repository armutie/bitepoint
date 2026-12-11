import * as THREE from 'three'

/**
 * The picture's tone curve, compiled into every material rather than run as a
 * pass of its own.
 *
 * ACES with a gentle filmic shoulder in front of it. The shoulder used to live
 * in the post-processing composite, which Performance Mode skips to save its
 * full-screen passes. That left Performance Mode on bare ACES: the same scene
 * eight percent brighter in the mid-tones, with flat greys on the asphalt and
 * the stands. Here it costs two multiplies per pixel that is already shaded,
 * and both paths get it: the composite's own tone-mapping include calls this
 * same function on its way to the screen.
 */
const CURVE = /* glsl */ `
vec3 CustomToneMapping( vec3 color ) {
  // Lifts nothing, rolls the darks and mids down a touch, leaves white alone.
  color = color * ( 1.0 + 0.12 * color ) / 1.12;
  return ACESFilmicToneMapping( color );
}`

let installed = false

/** Swap three's empty custom curve for ours. Idempotent; call before any material compiles. */
export function installToneCurve(): THREE.ToneMapping {
  if (!installed) {
    const chunk = THREE.ShaderChunk.tonemapping_pars_fragment
    const stub = 'vec3 CustomToneMapping( vec3 color ) { return color; }'
    if (!chunk.includes(stub)) throw new Error('three.js tone-mapping chunk changed: update grade.ts')
    // The curve calls ACESFilmicToneMapping, so it has to come after it.
    THREE.ShaderChunk.tonemapping_pars_fragment = chunk.replace(stub, '') + CURVE
    installed = true
  }
  return THREE.CustomToneMapping
}

/** Exposure, and how much Performance Mode trims it to stand in for the vignette and scanlines it skips. */
export const EXPOSURE = 1.36
export const PERFORMANCE_EXPOSURE_TRIM = 0.95
