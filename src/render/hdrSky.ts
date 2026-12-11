/**
 * A photographed sky, the default since it measured free (`?sky=classic` brings
 * back the procedural one). On the RTX 5060 laptop at 1600x900 both drew in
 * 4.0-4.1 ms of GPU time per frame on the same Elvington run-up.
 *
 * The source is a CC0 HDR panorama (Poly Haven, kloofendal_48d_partly_cloudy_
 * puresky), baked offline by tools/sky into two small JPEGs (370 KB together),
 * so the web build never ships a float image:
 *
 * - the backdrop: 4096x2048, sun intact, stored as linear radiance / `skyRange`
 *   in sRGB. The sun clips to white the way it does on a real camera;
 * - the lighting copy: 1024x512 with the sun cut out (the directional light is
 *   the sun, so leaving it in would light everything twice), stored / `range`.
 *
 * Both are calibrated so the horizon has the same brightness as the procedural
 * sky's, which keeps the exposure, fog and every material tuned against it valid.
 *
 * Per frame this costs one texture read per sky pixel, which is less than the
 * procedural sky's cloud noise. The reflection map is built once, at the same
 * size as before, so every material samples exactly what it did.
 */
import * as THREE from 'three'

export interface HdrSkyMeta {
  /** Divisor the lighting copy was stored with. */
  range: number
  /** Divisor the backdrop was stored with. */
  skyRange: number
  /** Where the sun sits across the panorama, 0..1. */
  sunU: number
  sunElevationDeg: number
}

export interface HdrSky {
  meta: HdrSkyMeta
  backdrop: THREE.Texture
  lighting: THREE.Texture
}

export function hdrSkyWanted(): boolean {
  return typeof window === 'undefined' || new URLSearchParams(window.location.search).get('sky') !== 'classic'
}

export async function loadHdrSky(base = './sky/kloofendal', anisotropy = 8): Promise<HdrSky> {
  const loader = new THREE.TextureLoader()
  const [meta, backdrop, lighting] = await Promise.all([
    fetch(`${base}.json`).then((r) => r.json() as Promise<HdrSkyMeta>),
    loader.loadAsync(`${base}-4k.jpg`),
    loader.loadAsync(`${base}-env.jpg`),
  ])
  for (const t of [backdrop, lighting]) {
    t.colorSpace = THREE.SRGBColorSpace
    t.wrapS = THREE.RepeatWrapping
    t.wrapT = THREE.ClampToEdgeWrapping
    t.minFilter = THREE.LinearMipmapLinearFilter
    t.magFilter = THREE.LinearFilter
    t.generateMipmaps = true
  }
  backdrop.anisotropy = anisotropy
  return { meta, backdrop, lighting }
}

/**
 * Turn the panorama so its sun sits at the game's sun azimuth, and return the
 * direction to that sun (unit vector, world space).
 */
export function sunFor(meta: HdrSkyMeta, gameSun: THREE.Vector3): { rotation: number; dir: THREE.Vector3 } {
  const azimuth = Math.atan2(gameSun.z, gameSun.x)
  const rotation = meta.sunU - (azimuth / (2 * Math.PI) + 0.5)
  const el = THREE.MathUtils.degToRad(meta.sunElevationDeg)
  const dir = new THREE.Vector3(Math.cos(el) * Math.cos(azimuth), Math.sin(el), Math.cos(el) * Math.sin(azimuth))
  return { rotation, dir }
}

/** A sky sphere that reads the panorama. Same radius and draw order as the procedural one. */
export function hdrSkyMaterial(texture: THREE.Texture, range: number, rotation: number): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      panorama: { value: texture },
      range: { value: range },
      rotation: { value: rotation },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D panorama;
      uniform float range;
      uniform float rotation;
      varying vec3 vDir;
      void main() {
        vec3 d = normalize(vDir);
        float u = atan(d.z, d.x) * 0.15915494 + 0.5 + rotation;
        vec2 uv = vec2(fract(u), 0.5 + asin(clamp(d.y, -1.0, 1.0)) * 0.31830989);
        // Mip selection from whichever of two seams is not under this pixel,
        // so the wrap of atan() never shows as a one-pixel line of the smallest mip.
        vec2 uvB = vec2(fract(u + 0.5), uv.y);
        vec2 dx = dFdx(uv), dy = dFdy(uv);
        vec2 dxB = dFdx(uvB), dyB = dFdy(uvB);
        if (dot(dxB, dxB) + dot(dyB, dyB) < dot(dx, dx) + dot(dy, dy)) { dx = dxB; dy = dyB; }
        gl_FragColor = vec4(textureGrad(panorama, uv, dx, dy).rgb * range, 1.0);
      }
    `,
  })
}
