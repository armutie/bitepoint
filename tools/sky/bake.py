# Step 2 of the sky bake: python tools/sky/bake.py <in.f32> public/sky
# Cuts the sun out of a lighting copy, calibrates the horizon to the procedural
# sky's brightness and writes the JPEGs that src/render/hdrSky.ts loads.
import sys, json, math, numpy as np
from PIL import Image
src, outdir = sys.argv[1], sys.argv[2]
W, H = 4096, 2048
a = np.fromfile(src, dtype=np.float32).reshape(H, W, 3).astype(np.float64)
orig = a.copy()
lum = a @ np.array([0.2126, 0.7152, 0.0722])
# Equirect: row 0 is straight up; column u maps to azimuth.
v = (np.arange(H) + 0.5) / H
elev = (0.5 - v) * math.pi              # +pi/2 at the top row
u = (np.arange(W) + 0.5) / W
iy, ix = np.unravel_index(np.argmax(lum), lum.shape)
sun_u, sun_el = u[ix], elev[iy]
# Unit directions in image space (azimuth = 2*pi*(u-0.5)).
az = (u - 0.5) * 2 * math.pi
ce, se = np.cos(elev)[:, None], np.sin(elev)[:, None]
dx, dy, dz = ce * np.cos(az)[None, :], np.broadcast_to(se, (H, W)), ce * np.sin(az)[None, :]
saz = (sun_u - 0.5) * 2 * math.pi
sd = np.array([math.cos(sun_el) * math.cos(saz), math.sin(sun_el), math.cos(sun_el) * math.sin(saz)])
ang = np.degrees(np.arccos(np.clip(dx * sd[0] + dy * sd[1] + dz * sd[2], -1, 1)))
# Cut out to where the radial brightness falls to twice the sky at 20-25 deg.
sky_ref = np.median(lum[(ang > 20) & (ang < 25)])
R = 2.0
for r in np.arange(1.0, 20.0, 0.5):
    if np.median(lum[(ang > r) & (ang < r + 0.5)]) < 2.0 * sky_ref:
        R = r; break
R += 1.0
print('cut radius', R, 'deg')
ring = (ang > R) & (ang < R + 1.5)
ring_mean = np.median(a[ring], axis=0)
core = ang < R
sun_energy = ((lum[core] - ring_mean @ np.array([0.2126, 0.7152, 0.0722])) * np.cos(elev)[:, None].repeat(W, 1)[core]).sum()
# Replace the core with the ring's level, keeping the clouds' structure faintly,
# and feather over 1.5 degrees so no edge shows.
t = np.clip((ang - R) / 1.5, 0, 1)[..., None]
inner = ring_mean * np.clip(a / np.maximum(lum[..., None], 1e-6) * 0 + 1, 0, 1)
a = np.where(ang[..., None] < R + 1.5, inner * (1 - t) + a * t, a)
lum = a @ np.array([0.2126, 0.7152, 0.0722])
# Calibrate: the horizon band lands on the game's horizon colour (SKY_BOT).
band = (elev > math.radians(3)) & (elev < math.radians(12))
target = 0.2126 * 0.371 + 0.7152 * 0.521 + 0.0722 * 0.644
scale = target / lum[band].mean()
a *= scale
# Ground: the horizon blends into a dark, slightly green ground over 4 degrees.
horizon = a[(elev > 0) & (elev < math.radians(1.5))].mean(axis=0)
ground = np.array([0.084, 0.107, 0.065]) * 1.2
below = elev < 0
k = np.clip(-elev / math.radians(4), 0, 1)[:, None, None]
a = np.where(below[:, None, None], horizon * (1 - k) + ground * k, a)
def encode(x, rng, path, size, q):
    lin = np.clip(x / rng, 0, 1)
    srgb = np.where(lin <= 0.0031308, lin * 12.92, 1.055 * np.power(lin, 1 / 2.4) - 0.055)
    Image.fromarray((srgb * 255 + 0.5).astype(np.uint8)).resize((size, size // 2), Image.LANCZOS).save(path, quality=q, optimize=True, progressive=True)
# Lighting copy: no sun (the directional light is the sun), range from the sky.
rng = math.ceil(float(np.percentile(a, 99.95)) * 4) / 4
encode(a, rng, f"{outdir}/kloofendal-env.jpg", 1024, 92)
# Backdrop: the same sky with its sun, which clips to white like a camera's.
sky = orig * scale
sky = np.where(below[:, None, None], a, sky)
srng = 4.0
encode(sky, srng, f"{outdir}/kloofendal-4k.jpg", 4096, 90)
meta = {"source": "kloofendal_48d_partly_cloudy_puresky (Poly Haven, CC0)", "range": rng, "skyRange": srng,
        "sunU": float(sun_u), "sunElevationDeg": math.degrees(sun_el), "scale": float(scale),
        "sunToSkyRatio": float(sun_energy / (lum[elev > 0] * np.cos(elev)[:, None].repeat(W, 1)[elev > 0]).sum())}
json.dump(meta, open(f"{outdir}/kloofendal.json", "w"), indent=1)
print(meta)
