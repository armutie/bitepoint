// Step 1 of the sky bake: node tools/sky/parse.mjs <in.hdr> <out.f32> <repo root>
// Decode an RGBE .hdr and write it 2x2-box-downsampled as raw float32 RGB.
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
const [,, src, out, root] = process.argv
const { HDRLoader } = await import('file:///' + root + '/node_modules/three/examples/jsm/loaders/HDRLoader.js')
const THREE = await import('file:///' + root + '/node_modules/three/build/three.module.js')
const loader = new HDRLoader(); loader.setDataType(THREE.FloatType)
const buf = readFileSync(src)
const r = loader.parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength))
const { width: W, height: H, data } = r
const w = W / 2, h = H / 2, o = new Float32Array(w * h * 3)
for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) {
  let s = 0
  for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) s += data[((2 * y + dy) * W + 2 * x + dx) * 4 + c]
  o[(y * w + x) * 3 + c] = s / 4
}
writeFileSync(out, Buffer.from(o.buffer))
console.log(JSON.stringify({ w, h }))
