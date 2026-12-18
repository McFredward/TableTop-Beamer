// Photorealistic GPU-accelerated WebGL2 GLSL VFX Shader Engine for TableTop Beamer.
// Powers BOTH:
//   1) Freeform FX Brush strokes (Fire, Blood/Gore, Ice/Frost, Lava/Magma, Poison/Acid,
//      Lightning, Water, Smoke/Ash, Arcane Rift, Snow/Blizzard) with deeply domain-warped
//      organic boundaries (breaking up brush tubes into natural flames, blood splatter,
//      shattered frost, drifting snow & corrosive pools!)
//   2) Full-table Atmospheric Fog of War animations (clouds, embers, storm, blizzard,
//      toxic, blood, arcane, void) with volumetric lighting & dark adult aesthetics.
//
// Design target: gritty, dark, adult tabletop VFX matching Nemesis fire.gif / slime.gif /
// freeze.mp4 / malfunction2.mp4 realism — zero cartoon circles, zero neon confetti.

const VERT_SRC = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

const COMMON_GLSL = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_maskTex;
uniform int u_hasMask;       // 1 for FX brush strokes (erodes mask edges), 0 for full-frame Fog
uniform vec2 u_resolution;   // output buffer px
uniform vec2 u_offset;       // world-space px offset so adjacent strokes align seamlessly
uniform float u_time;        // seconds * speed
uniform float u_intensity;   // 0.15 .. 2.0
uniform float u_scale;       // world feature scale (px per unit)
uniform float u_hardness;    // 0.0 (ultra-soft feather) .. 1.0 (crisp hard edge)
uniform vec3 u_color1;       // primary tint (0..1)
uniform vec3 u_color2;       // secondary/highlight tint (0..1)

const mat2 ROT = mat2(0.80, 0.60, -0.60, 0.80);

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec2 hash22(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}

// Smooth 2D gradient noise (-1..1)
float gnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);

  vec2 ga = normalize(hash22(i + vec2(0.0, 0.0)) * 2.0 - 1.0 + 1e-4);
  vec2 gb = normalize(hash22(i + vec2(1.0, 0.0)) * 2.0 - 1.0 + 1e-4);
  vec2 gc = normalize(hash22(i + vec2(0.0, 1.0)) * 2.0 - 1.0 + 1e-4);
  vec2 gd = normalize(hash22(i + vec2(1.0, 1.0)) * 2.0 - 1.0 + 1e-4);

  float va = dot(ga, f - vec2(0.0, 0.0));
  float vb = dot(gb, f - vec2(1.0, 0.0));
  float vc = dot(gc, f - vec2(0.0, 1.0));
  float vd = dot(gd, f - vec2(1.0, 1.0));

  return mix(mix(va, vb, u.x), mix(vc, vd, u.x), u.y);
}

float vnoise(vec2 p) {
  return gnoise(p) * 0.5 + 0.5;
}

// 5-octave rotated FBM (0..1)
float fbm5(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 5; i++) {
    v += a * (gnoise(p) * 0.5 + 0.5);
    p = ROT * p * 2.03 + vec2(17.1, 31.7);
    a *= 0.5;
  }
  return v;
}

// 4-octave fast FBM (0..1)
float fbm4(vec2 p) {
  float v = 0.0;
  float a = 0.52;
  for (int i = 0; i < 4; i++) {
    v += a * (gnoise(p) * 0.5 + 0.5);
    p = ROT * p * 2.04 + vec2(13.7, 29.3);
    a *= 0.49;
  }
  return v;
}

// Sharp turbulent ridge FBM (0..1, sharp filaments & tendrils)
float ridgeFbm(vec2 p) {
  float v = 0.0;
  float a = 0.55;
  float w = 1.0;
  for (int i = 0; i < 5; i++) {
    float n = 1.0 - abs(gnoise(p));
    n = n * n;
    n *= w;
    w = clamp(n * 1.7, 0.0, 1.0);
    v += n * a;
    p = ROT * p * 2.12 + vec2(9.2, 21.4);
    a *= 0.48;
  }
  return clamp(v, 0.0, 1.4);
}

// Voronoi returning vec3(f1, edgeDist = f2 - f1, cellHash)
vec3 voronoi(vec2 x, float jitter) {
  vec2 n = floor(x);
  vec2 f = fract(x);
  float d1 = 8.0;
  float d2 = 8.0;
  float id = 0.0;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      vec2 g = vec2(float(i), float(j));
      vec2 o = hash22(n + g) * jitter;
      vec2 r = g + o - f;
      float d = dot(r, r);
      if (d < d1) {
        d2 = d1;
        d1 = d;
        id = hash12(n + g);
      } else if (d < d2) {
        d2 = d;
      }
    }
  }
  float s1 = sqrt(d1);
  float s2 = sqrt(d2);
  return vec3(s1, s2 - s1, id);
}

float sampleMask(vec2 uv) {
  if (u_hasMask == 0) return 1.0;
  vec2 clamped = clamp(uv, vec2(0.0), vec2(1.0));
  vec4 t = texture(u_maskTex, vec2(clamped.x, 1.0 - clamped.y));
  // Supports BOTH union-merged luminance masks (white on black with lighten/max compositing)
  // AND standard alpha-channel stroke masks seamlessly!
  return t.r * t.a;
}

// Softly tint physical shading toward user-customized colors only when user explicitly changed color
vec3 applySubtleTint(vec3 physCol, vec3 baseDefault, vec3 userCol) {
  float delta = length(userCol - baseDefault);
  if (delta < 0.09) return physCol;
  float luma = dot(physCol, vec3(0.299, 0.587, 0.114));
  vec3 tinted = mix(userCol * luma * 1.45, vec3(1.0), smoothstep(0.68, 1.0, luma));
  return mix(physCol, tinted, clamp(delta * 0.85, 0.0, 0.78));
}

vec2 worldCoord() {
  vec2 px = vec2(v_uv.x * u_resolution.x, (1.0 - v_uv.y) * u_resolution.y) + u_offset;
  return px / max(24.0, u_scale);
}
`;

// ============================================================================
// 1. FIRE — Closely modeled on Nemesis fire.gif!
//    High-contrast fibrous turbulent flames with DEEP dark crimson/soot pockets
//    inside the fire, fierce licking tongues tearing far outside the brush edge,
//    warm radiant floor glow, and drifting incandescent cinders — never a flat tube!
// ============================================================================
const FRAG_FIRE = COMMON_GLSL + `
void main() {
  vec2 p = worldCoord() * 1.45;
  float t = u_time;

  // Triple-stage curl-like domain warping -> fibrous, licking Nemesis-style flame ribbons
  vec2 q = vec2(
    fbm4(p * 1.25 + vec2(0.0, t * 1.45)),
    fbm4(p * 1.25 + vec2(5.2, 1.3) + vec2(-t * 0.55, t * 1.75))
  );
  vec2 r = vec2(
    fbm5(p * 1.9 + 2.75 * q + vec2(1.7, t * 2.25)),
    fbm5(p * 1.9 + 2.75 * q + vec2(8.3, 2.8) + vec2(t * 0.65, t * 2.65))
  );

  // Fine turbulent flame wisps (sharp contrast between hot filaments and dark smoky hollows!)
  float wisps = ridgeFbm(p * 2.35 + 2.35 * r + vec2(0.0, t * 2.9));
  float billow = fbm5(p * 1.55 + 2.4 * q + vec2(t * 0.3, t * 1.95));
  float hollow = fbm4(p * 2.8 - 1.9 * r + vec2(0.0, t * 2.1));

  // Aggressive organic mask distortion so flames lick wildly out of the painted stroke
  // Modulated by u_hardness (harder brush = tighter edge adherence; softer = wilder feathering)
  float edgeFreedom = mix(1.25, 0.35, clamp(u_hardness, 0.0, 1.0));
  vec2 maskWarp = ((r - 0.5) * 0.28 + (q - 0.5) * 0.10 + vec2(0.0, -0.055 * billow)) * edgeFreedom;
  float mRaw = sampleMask(v_uv);
  float mWarped = sampleMask(v_uv + maskWarp);
  float mLick = sampleMask(v_uv + maskWarp * 1.55);

  // Warm ambient orange firelight cast onto surrounding dungeon floor
  float floorGlow = smoothstep(0.0, 0.72, mRaw) * (0.24 + 0.14 * sin(t * 9.5 + billow * 4.0));

  // Break up the core using turbulent hollows so fire has rich dark-red/black internal depth!
  float fuel = mix(mRaw, mWarped, 0.85) * (0.32 + 1.05 * wisps * (0.45 + 0.75 * billow));
  // Carve dramatic smoky dark troughs inside the flame body just like real top-down fire footage
  fuel -= smoothstep(0.56, 0.88, hollow) * 0.42 * (1.0 - mRaw * 0.35);
  // Detached wispy flame tips drifting off the main stroke
  float detachedTip = smoothstep(0.58, 0.92, wisps * billow) * smoothstep(0.05, 0.45, mLick) * 0.52;
  float heat = max(fuel, detachedTip) * (0.82 + 0.28 * u_intensity);

  // Dark billowing soot/charcoal smoke around & behind the flames
  float smokeDensity = smoothstep(0.06, 0.46, mWarped * (0.55 + 0.8 * hollow) - 0.06);
  float sootAlpha = smokeDensity * (1.0 - smoothstep(0.24, 0.56, heat)) * 0.62;

  // Authentic Nemesis blackbody ramp: deep soot -> dark blood-red -> molten orange -> gold -> rare white-hot core
  float h = clamp(heat, 0.0, 1.35);
  vec3 col = vec3(0.03, 0.012, 0.010);                          // dark charred soot
  col = mix(col, vec3(0.36, 0.025, 0.004), smoothstep(0.10, 0.30, h)); // deep dark crimson ember
  col = mix(col, vec3(0.84, 0.14, 0.008),  smoothstep(0.28, 0.54, h)); // roaring orange-red
  col = mix(col, vec3(1.00, 0.46, 0.035),  smoothstep(0.50, 0.76, h)); // vivid fire orange
  col = mix(col, vec3(1.00, 0.82, 0.22),   smoothstep(0.74, 0.98, h)); // hot golden yellow
  col = mix(col, vec3(1.00, 0.97, 0.84),   smoothstep(0.95, 1.20, h)); // selective white-hot filaments

  // Add warm radiant ember glow on floor right around the flames
  vec3 glowCol = vec3(0.68, 0.14, 0.015) * floorGlow;

  // Crisp wind-blown sparks & cinders spiraling out
  vec2 sp = p * 5.6 + vec2(sin(t * 0.85) * 1.2, t * 4.4);
  vec3 sv = voronoi(sp, 0.94);
  float sparkFlick = pow(0.5 + 0.5 * sin(t * 12.5 + sv.z * 48.0), 2.5);
  float spark = smoothstep(0.095, 0.015, sv.x) * step(0.66, sv.z) * sparkFlick * smoothstep(0.01, 0.50, mLick);

  vec3 finalCol = col + glowCol + vec3(1.0, 0.72, 0.26) * spark * 1.9;
  finalCol = applySubtleTint(finalCol, vec3(1.0, 0.42, 0.10), u_color1);

  float fireAlpha = smoothstep(0.16, 0.48, h);
  float alpha = clamp(max(max(fireAlpha, sootAlpha), floorGlow * 0.72) + spark * 0.92, 0.0, 1.0);
  float flick = 0.93 + 0.07 * sin(t * 15.0 + billow * 7.0);
  fragColor = vec4((finalCol * flick) * alpha, alpha);
}
`;

// ============================================================================
// 2. BLOOD / GORE — Realistic gritty battlefield bloodstains & spatter!
//    Based on AAA game blood decal architecture (BG3 / Darktide / Witcher):
//    - Mostly MATTE dried & oxidized rust-brown/blackish-crimson soaking into
//      porous stone/dirt (NO glossy jelly/gelatin meniscus!)
//    - Irregular jagged/smeared stain boundaries with micro-porosity breakup
//    - Directional cast-off splatter streaks + multi-scale fine mist droplets
//    - Subtle deep dark fresh pooling ONLY in thickest crevices with tiny
//      pinpoint wet reflections (never plastic/jelly-like!)
// ============================================================================
const FRAG_BLOOD = COMMON_GLSL + `
void main() {
  vec2 p = worldCoord() * 1.55;
  float edgeFreedom = mix(1.30, 0.32, clamp(u_hardness, 0.0, 1.0));

  // Multi-scale irregular organic stain warping (smeared & ragged, never a smooth tube!)
  vec2 warpLg = vec2(
    fbm4(p * 1.35 + vec2(2.3, 7.1)),
    fbm4(p * 1.35 + vec2(8.1, 1.9))
  ) - 0.5;
  vec2 warpSm = vec2(
    fbm4(p * 4.4 + warpLg * 2.2),
    fbm4(p * 4.4 + vec2(5.7, 3.2) + warpLg * 2.2)
  ) - 0.5;

  float mBase  = sampleMask(v_uv);
  float mCore  = sampleMask(v_uv + (warpLg * 0.17 + warpSm * 0.055) * edgeFreedom);
  float mOuter = sampleMask(v_uv + (warpLg * 0.34 + warpSm * 0.09) * edgeFreedom);

  // Porous stone/ground absorption grunge (breaks solid blobs into realistic soaked battlefield stains!)
  float grungeLg = fbm5(p * 2.6 + warpLg * 1.8);
  float grungeHi = fbm5(p * 8.2 + warpSm * 1.5);
  float microGrit = vnoise(p * 22.0 + warpLg * 2.0);
  float stainField = mCore * (0.58 + 0.72 * grungeLg) - (1.0 - grungeHi) * 0.24 * (1.0 - mBase * 0.45);

  // Softness controlled by u_hardness: low hardness = wide soaked smears, high = crisper pooled stains
  float edgeLo = mix(0.14, 0.34, clamp(u_hardness, 0.0, 1.0));
  float edgeHi = mix(0.46, 0.42, clamp(u_hardness, 0.0, 1.0));
  float stainMask = smoothstep(edgeLo, edgeHi, stainField);

  // Directional arterial cast-off streaks + jagged impact tails radiating around the stain
  float dirAng = floor(fbm4(p * 0.8) * 6.0) * 1.05 + 0.42;
  vec2 dirVec = vec2(cos(dirAng), sin(dirAng));
  vec2 streakP = vec2(dot(p, dirVec) * 0.42, dot(p, vec2(-dirVec.y, dirVec.x)) * 2.35);
  vec3 stV = voronoi(streakP * 4.2 + warpLg * 1.1, 0.94);
  float streakDrop = smoothstep(0.16 * (0.45 + 0.55 * stV.z), 0.06, stV.x) * step(0.55, stV.z);

  // Multi-scale irregular battlefield blood spatter droplets & fine mist spray
  vec3 sp1 = voronoi(p * 4.8 + warpLg * 1.9 + warpSm * 0.5, 0.96);
  vec3 sp2 = voronoi(p * 10.5 - warpLg * 2.1, 0.96);
  vec3 sp3 = voronoi(p * 21.0 + warpSm * 1.8, 0.95);
  // Distort droplet radius with noise so droplets look jagged/irregular, not compass circles!
  float dJagged = 0.75 + 0.45 * grungeHi;
  float dropBig  = smoothstep(0.20 * dJagged * sp1.z, 0.09, sp1.x) * step(0.56, sp1.z);
  float dropMed  = smoothstep(0.17 * dJagged * sp2.z, 0.07, sp2.x) * step(0.48, sp2.z);
  float dropFine = smoothstep(0.15 * sp3.z, 0.05, sp3.x) * step(0.42, sp3.z);

  float spatterEnv = smoothstep(0.01, 0.44, mOuter) * (1.0 - smoothstep(0.55, 0.95, stainMask)) * mix(1.15, 0.45, clamp(u_hardness, 0.0, 1.0));
  float spatter = clamp((streakDrop * 0.95 + dropBig * 0.95 + dropMed * 0.85 + dropFine * 0.65) * spatterEnv, 0.0, 1.0);

  float totalMask = clamp(max(stainMask, spatter), 0.0, 1.0);
  if (totalMask < 0.008) {
    fragColor = vec4(0.0);
    return;
  }

  // Age / Oxidation gradient: edges, smears & thin splatter dry FAST into matte dark rust-brown;
  // ONLY dense thick core pockets retain darker fresh arterial crimson!
  float thickness = clamp((stainField - edgeLo) / max(0.22, 0.85 - edgeLo), 0.0, 1.0);
  float poolCore = smoothstep(0.42, 0.85, thickness * (0.65 + 0.65 * grungeLg));
  float driedCrust = smoothstep(0.50, 0.88, grungeHi) * (1.0 - poolCore * 0.55);

  // Gritty realistic battlefield blood palette (oxidized rust-brown -> dark arterial -> coagulated black-red)
  vec3 soakedEdge  = vec3(0.11, 0.024, 0.016); // matte oxidized dried rust-brown stain
  vec3 driedBlood  = vec3(0.21, 0.022, 0.018); // dark matte dried battlefield blood
  vec3 freshDark   = vec3(0.32, 0.014, 0.016); // realistic deep dark arterial crimson (NEVER neon/jelly!)
  vec3 coagulated  = vec3(0.065, 0.006, 0.008); // thick clotted venous black-crimson in deepest crevices

  vec3 col = mix(soakedEdge, driedBlood, smoothstep(0.05, 0.45, thickness));
  col = mix(col, freshDark, poolCore * 0.82);
  col = mix(col, coagulated, smoothstep(0.62, 0.95, thickness * grungeLg) * 0.78);
  // Subtle porous ground grain variation so it feels absorbed into dirt/flagstone
  col *= (0.78 + 0.34 * microGrit);
  col = mix(col, soakedEdge * 0.72, driedCrust * 0.42);

  // Tiny pinpoint wet micro-glints ONLY inside the deepest fresh pool center (completely MATTE everywhere else!)
  float wetZone = smoothstep(0.62, 0.92, poolCore) * (1.0 - driedCrust);
  float microWetGlint = smoothstep(0.86, 0.97, vnoise(p * 11.5 + vec2(0.0, u_time * 0.02))) * wetZone;
  col += vec3(0.55, 0.30, 0.28) * microWetGlint * 0.28 * u_intensity;

  col = applySubtleTint(col, vec3(0.42, 0.04, 0.055), u_color1);

  // Realistic soaking alpha: thin oxidized edges let floor cracks/flagstones show cleanly through,
  // while thick central pools & splatters read dark and stark on both dark stone and light sand!
  float stainAlpha = stainMask * mix(0.46, 0.88, smoothstep(0.0, 0.82, thickness)) * (0.82 + 0.18 * grungeHi);
  float spatterAlpha = spatter * (0.68 + 0.24 * microGrit);
  float alpha = clamp(max(stainAlpha, spatterAlpha), 0.0, 0.92);
  fragColor = vec4(col * alpha, alpha);
}
`;

// ============================================================================
// 3. ICE / FROST — Nemesis freeze.mp4-inspired shattered glacial frost!
//    Domain-warped jagged fracture lines (NO regular Voronoi hexagons!),
//    feathery frost-fern crystals spreading raggedly across dark translucent ice.
// ============================================================================
const FRAG_ICE = COMMON_GLSL + `
void main() {
  vec2 p = worldCoord() * 1.45;
  float t = u_time;

  // Organic frost fern warp -> irregular jagged crystal edges, ZERO regular polygon mesh!
  vec2 warp = vec2(
    fbm4(p * 2.4 + vec2(1.7, 5.2)),
    fbm4(p * 2.4 + vec2(7.3, 2.8))
  ) - 0.5;
  vec2 q = p + warp * 0.75;

  float fernEdge = ridgeFbm(q * 3.4 + vec2(2.1, 4.3));
  float fineRime = fbm5(p * 5.8 + warp * 1.4);
  float edgeFreedom = mix(1.25, 0.32, clamp(u_hardness, 0.0, 1.0));
  float mRaw = sampleMask(v_uv + warp * 0.14 * edgeFreedom);
  float m = smoothstep(mix(0.14, 0.36, u_hardness), mix(0.62, 0.44, u_hardness), mRaw + (fernEdge - 0.48) * 0.44 * edgeFreedom + (fineRime - 0.5) * 0.18 * edgeFreedom);
  if (m < 0.005) {
    fragColor = vec4(0.0);
    return;
  }

  // Strongly warped Voronoi fractures + selective stress mask (only natural jagged cracks appear!)
  vec3 v1 = voronoi(q * 2.1 + vec2(fbm4(p * 4.2) * 0.35), 0.95);
  vec3 v2 = voronoi(q * 4.8 + vec2(6.1, 2.3) + warp * 0.9, 0.92);
  float stressZone = smoothstep(0.36, 0.72, fbm4(p * 1.5 + vec2(3.1, 8.2)));
  float crackMain = smoothstep(0.045, 0.005, v1.y) * (0.45 + 0.55 * stressZone);
  float crackSub  = smoothstep(0.038, 0.004, v2.y) * stressZone * 0.65;

  // Feathery crystalline hoarfrost needles concentrated toward outer freezing rim
  float rimFrost = smoothstep(0.08, 0.52, m) * (1.0 - smoothstep(0.42, 0.92, m));
  float needles = pow(clamp(ridgeFbm(p * 6.8 + warp * 1.8), 0.0, 1.0), 2.3);
  float shimmer = 0.76 + 0.24 * sin(t * 1.6 + v1.z * 22.0 + p.x * 1.8);

  // Subtle frozen cold vapor drifting slowly over the ice
  float vapor = fbm4(p * 1.4 + vec2(t * 0.25, t * 0.09)) * smoothstep(0.25, 0.85, m);

  vec3 deepGlacier = vec3(0.03, 0.095, 0.165);
  vec3 coldIce     = vec3(0.11, 0.28, 0.42);
  vec3 hoarFrost   = vec3(0.74, 0.89, 0.98);
  vec3 sharpGlint  = vec3(0.95, 0.99, 1.00);

  vec3 col = mix(deepGlacier, coldIce, smoothstep(0.2, 0.8, fineRime) * 0.75 + v1.z * 0.25);
  col = mix(col, hoarFrost, clamp(needles * (0.42 + 0.55 * rimFrost) + vapor * 0.18, 0.0, 0.88));
  col = mix(col, sharpGlint, clamp((crackMain * 0.95 + crackSub * 0.65) * shimmer, 0.0, 1.0));

  float glint = smoothstep(0.86, 0.98, vnoise(p * 17.0 + vec2(sin(t * 0.8), cos(t * 0.6)) * 0.3));
  col += sharpGlint * glint * 0.75 * u_intensity;

  col = applySubtleTint(col, vec3(0.22, 0.74, 0.97), u_color1);

  float alpha = clamp(m * (0.56 + 0.38 * max(crackMain, needles * 0.8 + rimFrost * 0.4)), 0.0, 0.94);
  fragColor = vec4(col * alpha, alpha);
}
`;

// ============================================================================
// 4. LAVA / MAGMA — Domain-warped jagged volcanic basalt plates over deeply
//    breathing, glowing molten magma veins (3D normal-mapped rough rock!)
// ============================================================================
const FRAG_LAVA = COMMON_GLSL + `
void main() {
  vec2 p = worldCoord() * 1.35;
  float t = u_time;

  vec2 drift = vec2(
    fbm4(p * 0.85 + vec2(t * 0.11, -t * 0.08)),
    fbm4(p * 0.85 + vec2(6.1, 3.4) + vec2(-t * 0.07, t * 0.10))
  );
  // Extra rocky edge distortion so basalt plates look jagged and natural, never straight hexagons
  vec2 rockWarp = vec2(fbm4(p * 3.1), fbm4(p * 3.1 + vec2(4.7, 9.2))) - 0.5;
  vec2 q = p + (drift - 0.5) * 0.75 + rockWarp * 0.38;

  float edgeCrag = fbm5(p * 3.2 + rockWarp);
  float edgeFreedom = mix(1.25, 0.32, clamp(u_hardness, 0.0, 1.0));
  float mRaw = sampleMask(v_uv + rockWarp * 0.12 * edgeFreedom);
  float m = smoothstep(mix(0.14, 0.36, u_hardness), mix(0.54, 0.44, u_hardness), mRaw + (edgeCrag - 0.48) * 0.38 * edgeFreedom);
  if (m < 0.005) {
    fragColor = vec4(0.0);
    return;
  }

  vec3 v1 = voronoi(q * 2.0, 0.95);
  vec3 v2 = voronoi(q * 4.4 + drift * 0.5, 0.92);

  float heatPulse = 0.80 + 0.20 * sin(t * 1.85 + v1.z * 14.0 + drift.x * 5.0);
  float coreHeat = smoothstep(0.08, 0.72, mRaw);
  float fissure1 = 1.0 - smoothstep(0.015, 0.16 + 0.09 * coreHeat, v1.y);
  float fissure2 = (1.0 - smoothstep(0.012, 0.08, v2.y)) * 0.55 * coreHeat;
  float magma = clamp((fissure1 + fissure2) * heatPulse * (0.68 + 0.42 * u_intensity), 0.0, 1.35);

  // Rough charred basalt 3D relief
  float rockTex  = fbm5(q * 7.2 + v1.z * 5.0);
  float rockTexX = fbm5((q + vec2(0.03, 0.0)) * 7.2 + v1.z * 5.0);
  float rockTexY = fbm5((q + vec2(0.0, 0.03)) * 7.2 + v1.z * 5.0);
  vec3 N = normalize(vec3((rockTex - rockTexX) * 5.2, (rockTex - rockTexY) * 5.2, 1.0));
  float rockLight = clamp(dot(N, normalize(vec3(0.35, -0.45, 0.82))) * 0.6 + 0.4, 0.22, 1.0);

  vec3 basalt = vec3(0.042, 0.032, 0.030) * (0.62 + 0.75 * rockTex) * rockLight;
  float bevelGlow = (1.0 - smoothstep(0.08, 0.32, v1.y)) * 0.48 * coreHeat;
  basalt += vec3(0.45, 0.06, 0.008) * bevelGlow;

  vec3 lavaCol = vec3(0.22, 0.012, 0.004);
  lavaCol = mix(lavaCol, vec3(0.84, 0.12, 0.008), smoothstep(0.10, 0.42, magma));
  lavaCol = mix(lavaCol, vec3(1.00, 0.48, 0.035), smoothstep(0.38, 0.74, magma));
  lavaCol = mix(lavaCol, vec3(1.00, 0.90, 0.36),  smoothstep(0.70, 1.08, magma));
  lavaCol = mix(lavaCol, vec3(1.00, 0.98, 0.88),  smoothstep(1.02, 1.28, magma));

  vec3 col = mix(basalt, lavaCol, smoothstep(0.12, 0.42, magma));
  col = applySubtleTint(col, vec3(0.92, 0.35, 0.05), u_color1);

  float alpha = clamp(m * 0.97, 0.0, 1.0);
  fragColor = vec4(col * alpha, alpha);
}
`;

// ============================================================================
// 5. POISON / ACID — Nemesis slime.gif-inspired glossy liquid corrosive ooze!
//    Smooth flowing viscous bile (NO crunchy broccoli texture!), glowing acid
//    filaments swirling inside deep dark sludge, wet speculars & popping blisters.
// ============================================================================
const FRAG_POISON = COMMON_GLSL + `
float acidSurface(vec2 p, vec2 flow, float t, out float bubbleRim) {
  float liquid = fbm4(p * 1.15 + flow * 0.9) * 0.48;
  // Sparse, smooth, swelling and popping corrosive blisters
  vec3 bv = voronoi(p * 2.5 + flow * 0.55, 0.92);
  float phase = fract(t * (0.24 + bv.z * 0.20) + bv.z * 7.0);
  float isLive = step(0.54, bv.z);
  float rad = 0.08 + 0.22 * sin(phase * 3.14159);
  float dome = smoothstep(rad, 0.0, bv.x) * sin(phase * 3.14159) * isLive;
  // Crisp thin ring just as a blister pops near phase > 0.78
  float popRing = smoothstep(0.035, 0.0, abs(bv.x - rad * 1.15)) * smoothstep(0.72, 0.88, phase) * (1.0 - smoothstep(0.88, 1.0, phase)) * isLive;
  bubbleRim = clamp(dome * 0.6 + popRing * 1.2, 0.0, 1.0);
  return liquid + dome * 0.65;
}

void main() {
  vec2 p = worldCoord() * 1.35;
  float t = u_time;

  vec2 flow = vec2(
    fbm4(p * 1.05 + vec2(t * 0.26, -t * 0.18)),
    fbm4(p * 1.05 + vec2(5.1, 2.7) + vec2(-t * 0.19, t * 0.24))
  );
  vec2 warp = flow - 0.5;
  float edgeFreedom = mix(1.25, 0.32, clamp(u_hardness, 0.0, 1.0));
  float mWarped = sampleMask(v_uv + warp * 0.18 * edgeFreedom);
  float mOuter  = sampleMask(v_uv + warp * 0.28 * edgeFreedom);

  // Glossy liquid puddle edge + a few corroded acid droplets around the pool
  float poolNoise = fbm4(p * 2.2 + warp * 1.3);
  float pool = smoothstep(mix(0.18, 0.36, u_hardness), mix(0.46, 0.42, u_hardness), mWarped + (poolNoise - 0.48) * 0.44 * edgeFreedom);
  vec3 sp = voronoi(p * 5.8 + warp * 1.5, 0.95);
  float drop = smoothstep(0.18, 0.10, sp.x) * step(0.62, sp.z) * smoothstep(0.02, 0.42, mOuter) * (1.0 - pool);
  float m = clamp(max(pool, drop), 0.0, 1.0);
  if (m < 0.005) {
    fragColor = vec4(0.0);
    return;
  }

  // Smooth viscous liquid normal -> wet slimy shine!
  float eps = 0.055;
  float bRim = 0.0;
  float dummy = 0.0;
  float h0 = acidSurface(p, flow, t, bRim);
  float hx = acidSurface(p + vec2(eps, 0.0), flow, t, dummy);
  float hy = acidSurface(p + vec2(0.0, eps), flow, t, dummy);
  vec3 N = normalize(vec3((h0 - hx) * 4.2, (h0 - hy) * 4.2, 1.0));
  vec3 L = normalize(vec3(0.38, -0.46, 0.80));
  vec3 H = normalize(L + vec3(0.0, 0.0, 1.0));
  float spec = pow(max(dot(N, H), 0.0), 64.0);

  // Swirling Nemesis slime.gif organic fluid bands (smooth swirls, bright caustic threads)
  float swirl = fbm5(p * 1.85 + 2.4 * flow);
  float filament = pow(clamp(ridgeFbm(p * 2.4 + 2.1 * flow + vec2(t * 0.12, -t * 0.10)), 0.0, 1.0), 2.4);

  vec3 darkSludge = vec3(0.022, 0.068, 0.018);
  vec3 deepAcid   = vec3(0.08, 0.25, 0.038);
  vec3 vividBile  = vec3(0.32, 0.66, 0.085);
  vec3 causticHot = vec3(0.74, 0.96, 0.32);

  vec3 col = mix(darkSludge, deepAcid, smoothstep(0.24, 0.72, swirl));
  col = mix(col, vividBile, smoothstep(0.38, 0.82, filament) * 0.85);
  col += causticHot * (pow(filament, 2.0) * 0.45 + bRim * 0.55) * u_intensity;
  col += vec3(0.86, 1.0, 0.68) * spec * 0.92;

  // Dark burned/corroded rim soaking into the floor around the acid
  float rimDark = smoothstep(0.0, 0.30, m) * (1.0 - smoothstep(0.30, 0.70, m));
  col *= (1.0 - rimDark * 0.35);

  col = applySubtleTint(col, vec3(0.13, 0.77, 0.37), u_color1);
  float alpha = clamp(m * (0.76 + 0.20 * smoothstep(0.15, 0.8, mWarped)), 0.0, 0.94);
  fragColor = vec4(col * alpha, alpha);
}
`;

// ============================================================================
// 6. LIGHTNING — Nemesis malfunction2.mp4-inspired razor-thin crackling
//    high-voltage arcs with electric cobalt corona on pure transparency!
// ============================================================================
const FRAG_LIGHTNING = COMMON_GLSL + `
float boltField(vec2 p, float t, float seed) {
  float stepT = floor(t * 13.0 + seed * 7.0);
  float fracT = fract(t * 13.0 + seed * 7.0);
  float flashEnv = exp(-fracT * 3.5);

  vec2 jitter = (hash22(vec2(stepT, seed * 19.3)) - 0.5) * 4.0;
  vec2 q = p + jitter;
  float warp = fbm4(q * 2.1 + vec2(stepT * 1.7, seed * 9.1));
  float warp2 = fbm4(q * 4.4 - vec2(seed * 4.3, stepT * 2.3));

  float n = abs(gnoise(q * 1.45 + vec2(warp * 2.3, warp2 * 1.6)));
  float core = pow(clamp(1.0 - n * 1.55, 0.0, 1.0), 28.0);
  float halo = pow(clamp(1.0 - n * 1.25, 0.0, 1.0), 6.5);

  float n2 = abs(gnoise(q * 3.6 + vec2(warp2 * 2.8, warp * 2.0) + stepT * 0.7));
  float branch = pow(clamp(1.0 - n2 * 1.55, 0.0, 1.0), 30.0) * smoothstep(0.18, 0.68, halo);

  return (core * 1.75 + branch * 0.95 + halo * 0.28) * (0.52 + 0.68 * flashEnv);
}

void main() {
  vec2 p = worldCoord() * 1.3;
  float t = u_time;

  float m = sampleMask(v_uv);
  if (m < 0.02) {
    fragColor = vec4(0.0);
    return;
  }

  float b1 = boltField(p, t, 1.0);
  float b2 = boltField(ROT * p * 1.22 + vec2(3.7, -2.4), t * 1.19, 2.3);
  float arc = (b1 + b2 * 0.80) * smoothstep(0.06, 0.58, m) * (0.78 + 0.42 * u_intensity);

  vec3 coronaCol = vec3(0.09, 0.30, 0.92);
  vec3 midArcCol = vec3(0.42, 0.78, 1.00);
  vec3 whiteHot  = vec3(0.96, 0.99, 1.00);

  vec3 col = coronaCol * smoothstep(0.04, 0.38, arc) * 0.9;
  col = mix(col, midArcCol, smoothstep(0.32, 0.68, arc));
  col = mix(col, whiteHot,  smoothstep(0.65, 1.15, arc));

  col = applySubtleTint(col, vec3(0.38, 0.65, 0.98), u_color1);

  float alpha = clamp(smoothstep(0.04, 0.58, arc), 0.0, 1.0);
  fragColor = vec4(col * alpha, alpha);
}
`;

// ============================================================================
// 7. WATER — Realistic dark water with organically domain-warped refractive
//    caustics (ZERO straight Voronoi polygons!), smooth wave sky speculars &
//    dark damp shoreline edge soaking into stone/earth.
// ============================================================================
const FRAG_WATER = COMMON_GLSL + `
float waveHeight(vec2 p, float t) {
  float w1 = fbm4(p * 1.65 + vec2(t * 0.38, t * 0.16));
  float w2 = fbm4(p * 2.95 + vec2(-t * 0.24, t * 0.31));
  return w1 * 0.62 + w2 * 0.38;
}

void main() {
  vec2 p = worldCoord() * 1.3;
  float t = u_time;

  vec2 shoreWarp = vec2(fbm4(p * 1.7), fbm4(p * 1.7 + vec2(4.2, 7.8))) - 0.5;
  float edgeFreedom = mix(1.25, 0.30, clamp(u_hardness, 0.0, 1.0));
  float rawM = sampleMask(v_uv + shoreWarp * 0.14 * edgeFreedom);
  float m = smoothstep(mix(0.12, 0.34, u_hardness), mix(0.50, 0.42, u_hardness), rawM);
  // Subtle dark wet stone bank right outside the waterline!
  float wetBank = smoothstep(0.06, 0.18, rawM) * (1.0 - m);
  if (m < 0.005 && wetBank < 0.01) {
    fragColor = vec4(0.0);
    return;
  }

  // Domain-warped fluid coordinates -> silky curved underwater light caustics!
  vec2 wWarp1 = vec2(
    sin(p.y * 2.4 + t * 0.9) * 0.26 + (fbm4(p * 1.5 + vec2(t * 0.22, 0.0)) - 0.5) * 0.65,
    cos(p.x * 2.2 - t * 0.8) * 0.26 + (fbm4(p * 1.5 + vec2(3.1, t * 0.24)) - 0.5) * 0.65
  );
  vec2 wWarp2 = vec2(
    cos(p.y * 2.9 - t * 0.75) * 0.24 + (fbm4(p * 1.8 - vec2(0.0, t * 0.20)) - 0.5) * 0.55,
    sin(p.x * 2.6 + t * 0.85) * 0.24 + (fbm4(p * 1.8 + vec2(6.4, -t * 0.18)) - 0.5) * 0.55
  );

  // Smooth fluid interference caustic ribbons (organic water refractions, no polygonal cells!)
  float r1 = ridgeFbm(p * 2.2 + wWarp1 + vec2(t * 0.20, t * 0.09));
  float r2 = ridgeFbm(ROT * p * 2.5 + wWarp2 + vec2(-t * 0.16, t * 0.21));
  float caustic = pow(clamp(r1 * r2 * 1.35, 0.0, 1.0), 2.6);

  // Smooth wave normal for crisp water-surface reflection glint
  float eps = 0.055;
  float h0 = waveHeight(p, t);
  float hx = waveHeight(p + vec2(eps, 0.0), t);
  float hy = waveHeight(p + vec2(0.0, eps), t);
  vec3 N = normalize(vec3((h0 - hx) * 4.2, (h0 - hy) * 4.2, 1.0));
  vec3 L = normalize(vec3(0.35, -0.48, 0.80));
  vec3 H = normalize(L + vec3(0.0, 0.0, 1.0));
  float spec = pow(max(dot(N, H), 0.0), 68.0);

  vec3 deepWater    = vec3(0.022, 0.088, 0.135);
  vec3 shallowWater = vec3(0.048, 0.165, 0.225);
  vec3 causticCol   = vec3(0.46, 0.78, 0.88);
  vec3 foamRim      = vec3(0.66, 0.80, 0.86);

  vec3 col = mix(shallowWater, deepWater, smoothstep(0.15, 0.85, m));
  col += causticCol * caustic * 0.72 * u_intensity;
  col += vec3(0.86, 0.96, 1.0) * spec * 0.82;

  // Delicate lapping edge foam
  float shoreBand = smoothstep(0.04, 0.18, m) * (1.0 - smoothstep(0.18, 0.36, m));
  float foamBreak = smoothstep(0.52, 0.78, fbm4(p * 5.8 + vec2(t * 0.32, -t * 0.22)));
  col = mix(col, foamRim, shoreBand * foamBreak * 0.48);

  if (wetBank > 0.01 && m < 0.5) {
    col = mix(vec3(0.02, 0.03, 0.035), col, m);
  }

  col = applySubtleTint(col, vec3(0.05, 0.65, 0.91), u_color1);

  float waterAlpha = m * (0.46 + 0.28 * smoothstep(0.2, 0.9, m) + caustic * 0.22 + spec * 0.28);
  float alpha = clamp(max(waterAlpha, wetBank * 0.38), 0.0, 0.84);
  fragColor = vec4(col * alpha, alpha);
}
`;

// ============================================================================
// 8. SMOKE / ASH — Heavy volumetric battlefield & fire smoke with directional
//    3D self-shadowing and wide billowing tendrils breaking up the stroke shape!
// ============================================================================
const FRAG_SMOKE = COMMON_GLSL + `
float smokeDensity(vec2 p, float t) {
  vec2 q = vec2(
    fbm4(p * 0.95 + vec2(t * 0.22, -t * 0.12)),
    fbm4(p * 0.95 + vec2(6.4, 2.1) + vec2(t * 0.18, t * 0.15))
  );
  return fbm5(p * 1.45 + 2.15 * q + vec2(t * 0.28, -t * 0.08));
}

void main() {
  vec2 p = worldCoord() * 1.12;
  float t = u_time;

  float d0 = smokeDensity(p, t);
  float dLit = smokeDensity(p + vec2(-0.15, 0.15), t);
  float lightDiff = clamp((d0 - dLit) * 4.0 + 0.50, 0.0, 1.0);

  vec2 warp = vec2(d0 - 0.5, dLit - 0.5);
  float edgeFreedom = mix(1.25, 0.35, clamp(u_hardness, 0.0, 1.0));
  float m = sampleMask(v_uv + warp * 0.24 * edgeFreedom);
  float density = smoothstep(mix(0.10, 0.34, u_hardness), mix(0.84, 0.50, u_hardness), m * (0.44 + 0.95 * d0));
  if (density < 0.005) {
    fragColor = vec4(0.0);
    return;
  }

  vec3 shadowAsh = vec3(0.055, 0.062, 0.075);
  vec3 midSmoke  = vec3(0.21, 0.23, 0.26);
  vec3 litPlume  = vec3(0.45, 0.48, 0.52);

  vec3 col = mix(shadowAsh, midSmoke, smoothstep(0.15, 0.60, lightDiff));
  col = mix(col, litPlume, smoothstep(0.55, 0.95, lightDiff) * 0.72);
  col = applySubtleTint(col, vec3(0.58, 0.64, 0.72), u_color1);

  float alpha = clamp(density * (0.72 + 0.20 * u_intensity), 0.0, 0.92);
  fragColor = vec4(col * alpha, alpha);
}
`;

// ============================================================================
// 9. ARCANE / ELDRITCH RIFT — Dark, adult occult tear in reality!
//    Deep pitch-black void shadows with selective razor-thin glowing indigo/silver
//    fracture filaments (NOT a solid bright purple worm!).
// ============================================================================
const FRAG_ARCANE = COMMON_GLSL + `
void main() {
  vec2 p = worldCoord() * 1.3;
  float t = u_time;

  vec2 q = vec2(
    fbm4(p * 1.15 + vec2(t * 0.24, -t * 0.18)),
    fbm4(p * 1.15 + vec2(4.1, 8.7) + vec2(-t * 0.20, t * 0.25))
  );
  float edgeFreedom = mix(1.25, 0.35, clamp(u_hardness, 0.0, 1.0));
  float mWarped = sampleMask(v_uv + (q - 0.5) * 0.24 * edgeFreedom);
  float abyss = fbm5(p * 1.55 + 1.85 * q);
  float m = smoothstep(mix(0.10, 0.34, u_hardness), mix(0.68, 0.46, u_hardness), mWarped * (0.62 + 0.68 * abyss));
  if (m < 0.005) {
    fragColor = vec4(0.0);
    return;
  }

  // Sharp, sparse eldritch fracture filaments cutting through dark occult smoke
  float n1 = abs(gnoise(p * 2.1 + 2.2 * q + vec2(t * 0.25, -t * 0.18)));
  float n2 = abs(gnoise(ROT * p * 3.1 - 1.9 * q + vec2(-t * 0.32, t * 0.22)));
  float crack1 = pow(clamp(1.0 - n1 * 1.45, 0.0, 1.0), 10.0);
  float crack2 = pow(clamp(1.0 - n2 * 1.50, 0.0, 1.0), 14.0);
  float wispGlow = pow(clamp(1.0 - n1 * 1.15, 0.0, 1.0), 3.2) * 0.45;

  // Sparse cold drifting arcane sparks
  vec3 mv = voronoi(p * 6.8 + vec2(0.0, t * 0.55), 0.95);
  float mote = smoothstep(0.075, 0.015, mv.x) * step(0.72, mv.z) * (0.4 + 0.6 * sin(t * 3.8 + mv.z * 32.0));

  vec3 voidShadow = vec3(0.025, 0.010, 0.055); // deep dark occult abyss
  vec3 darkIndigo = vec3(0.24, 0.075, 0.52);
  vec3 paleEther  = vec3(0.64, 0.52, 0.98);
  vec3 whiteTear  = vec3(0.95, 0.92, 1.00);

  vec3 col = voidShadow;
  col += darkIndigo * (wispGlow + crack1 * 1.15) * u_intensity;
  col += paleEther  * (crack1 * 0.85 + crack2 * 1.45) * u_intensity;
  col += whiteTear  * (pow(crack1, 2.2) * 0.9 + pow(crack2, 2.0) * 1.1 + mote * 1.1);

  col = applySubtleTint(col, vec3(0.66, 0.33, 0.97), u_color1);

  float energy = clamp(crack1 + crack2 + wispGlow + mote, 0.0, 1.0);
  float alpha = clamp(m * (0.68 + 0.30 * energy), 0.0, 0.95);
  fragColor = vec4(col * alpha, alpha);
}
`;

// ============================================================================
// 10. SNOW / BLIZZARD — Wind-sculpted ragged snowdrifts + sweeping diagonal
//     blizzard spindrift & blowing snow squalls (ZERO smooth grey toothpaste tube!)
// ============================================================================
const FRAG_SNOW = COMMON_GLSL + `
float flakeStreak(vec2 p, float t, float scale, vec2 vel, float stretch) {
  // Align along diagonal gale wind (-0.92, -0.38)
  vec2 wp = vec2(p.x * 0.92 + p.y * 0.38, -p.x * 0.38 + p.y * 0.92);
  vec2 q = vec2(wp.x / stretch, wp.y) * scale + vel * t;
  vec3 v = voronoi(q, 0.92);
  return smoothstep(0.14, 0.018, v.x) * step(0.35, v.z);
}

void main() {
  vec2 p = worldCoord() * 1.35;
  float t = u_time;

  // Strongly wind-swept ragged snowdrift mask (breaks the round brush tube completely!)
  vec2 windWarp = vec2(
    fbm4(p * vec2(0.85, 2.1) + vec2(t * 0.35, t * 0.12)),
    fbm4(p * vec2(1.4, 2.6) + vec2(4.2, 7.9) + vec2(t * 0.25, -t * 0.08))
  ) - 0.5;
  float edgeFreedom = mix(1.25, 0.32, clamp(u_hardness, 0.0, 1.0));
  float mDrift = sampleMask(v_uv + windWarp * 0.26 * edgeFreedom);
  float mGust  = sampleMask(v_uv + windWarp * 0.36 * edgeFreedom);

  // Sculpted snowbank patches that feather unevenly into wind-swept stone
  float bankNoise = fbm5(p * vec2(1.15, 2.2) + windWarp * 1.4);
  float bank = smoothstep(mix(0.20, 0.38, u_hardness), mix(0.68, 0.46, u_hardness), mDrift * (0.55 + 0.92 * bankNoise));

  // Wind-driven blowing spindrift streaks sweeping continuously across the snow
  float gust1 = fbm5(p * vec2(0.65, 2.8) + vec2(t * 2.2, t * 0.85));
  float gust2 = ridgeFbm(p * vec2(0.55, 3.2) + vec2(t * 3.1, t * 1.15));
  float spindrift = smoothstep(0.36, 0.86, gust1 * 0.65 + gust2 * 0.45) * smoothstep(0.05, 0.55, mGust);

  // 3D carved snowdrift ridge shading (cool arctic blue shadows vs crisp sunlit snow crests)
  float eps = 0.05;
  float bX = fbm5((p + vec2(eps, 0.0)) * vec2(1.15, 2.2) + windWarp * 1.4);
  float bY = fbm5((p + vec2(0.0, eps)) * vec2(1.15, 2.2) + windWarp * 1.4);
  vec3 N = normalize(vec3((bankNoise - bX) * 6.5, (bankNoise - bY) * 6.5, 1.0));
  float shade = clamp(dot(N, normalize(vec3(0.42, -0.55, 0.72))) * 0.55 + 0.48, 0.18, 1.0);

  // 3 parallax layers of wind-whipped blowing snow streaks
  float f1 = flakeStreak(p, t, 4.6, vec2(2.6, 0.2), 2.4);
  float f2 = flakeStreak(p + vec2(5.1, 2.3), t, 7.8, vec2(3.8, 0.3), 3.0) * 0.75;
  float f3 = flakeStreak(p + vec2(1.9, 8.4), t, 12.0, vec2(1.8, 0.1), 1.8) * 0.50;
  float flakes = (f1 + f2 + f3) * smoothstep(0.03, 0.48, mGust) * u_intensity;

  vec3 iceShadow  = vec3(0.26, 0.36, 0.48);
  vec3 midSnow    = vec3(0.68, 0.77, 0.86);
  vec3 brightCrest = vec3(0.92, 0.96, 1.00);

  vec3 col = mix(iceShadow, midSnow, smoothstep(0.20, 0.68, shade));
  col = mix(col, brightCrest, smoothstep(0.62, 0.96, shade));
  col = mix(col, brightCrest, clamp(spindrift * 0.65 + flakes * 0.95, 0.0, 1.0));

  col = applySubtleTint(col, vec3(0.89, 0.91, 0.94), u_color1);

  float alpha = clamp(max(bank * 0.86, spindrift * 0.58) + flakes * 0.85, 0.0, 0.94);
  fragColor = vec4(col * alpha, alpha);
}
`;

// ============================================================================
// FOG OF WAR FULL-BOARD ATMOSPHERIC SHADERS (Gritty, adult, dark — never toys!)
// ============================================================================
const FRAG_FOG_CLOUDS = COMMON_GLSL + `
void main() {
  vec2 p = worldCoord() * 0.62;
  float t = u_time * 0.35;
  vec2 q = vec2(fbm4(p + vec2(t * 0.25, -t * 0.14)), fbm4(p + vec2(5.2, 1.8) + vec2(t * 0.18, t * 0.20)));
  float d0 = fbm5(p * 1.45 + 1.85 * q + vec2(t * 0.32, 0.0));
  float d1 = fbm5((p + vec2(-0.12, 0.12)) * 1.45 + 1.85 * q + vec2(t * 0.32, 0.0));
  float lit = clamp((d0 - d1) * 3.4 + 0.45, 0.0, 1.0);
  vec3 base = vec3(0.015, 0.020, 0.032);
  vec3 mid  = vec3(0.065, 0.082, 0.115);
  vec3 high = vec3(0.16, 0.19, 0.25);
  vec3 col = mix(base, mid, smoothstep(0.25, 0.72, d0));
  col = mix(col, high, smoothstep(0.50, 0.92, lit) * d0 * 0.75);
  fragColor = vec4(col, 1.0);
}
`;

const FRAG_FOG_EMBERS = COMMON_GLSL + `
void main() {
  vec2 p = worldCoord() * 0.75;
  float t = u_time;
  vec2 q = vec2(fbm4(p * 1.1 + vec2(t * 0.18, t * 0.24)), fbm4(p * 1.1 + vec2(3.7, 8.1) + vec2(-t * 0.14, t * 0.28)));
  float ash = fbm5(p * 1.5 + 1.9 * q + vec2(0.0, t * 0.35));
  float coal = pow(clamp(ridgeFbm(p * 1.4 + 1.4 * q + vec2(t * 0.06, t * 0.12)), 0.0, 1.0), 2.4);
  float pulse = 0.76 + 0.24 * sin(t * 1.8 + ash * 6.0);
  vec3 e1 = voronoi(p * 5.4 + vec2(sin(t * 0.6) * 0.8 + t * 0.45, t * 1.55), 0.94);
  vec3 e2 = voronoi(p * 9.2 + vec2(-t * 0.25, t * 2.2) + vec2(4.1, 2.7), 0.94);
  float sp1 = smoothstep(0.085, 0.015, e1.x) * step(0.58, e1.z) * (0.5 + 0.5 * sin(t * 8.0 + e1.z * 40.0));
  float sp2 = smoothstep(0.075, 0.012, e2.x) * step(0.65, e2.z) * (0.5 + 0.5 * sin(t * 10.5 + e2.z * 33.0));

  vec3 col = mix(vec3(0.025, 0.010, 0.008), vec3(0.08, 0.032, 0.024), ash);
  col += vec3(0.58, 0.11, 0.015) * coal * pulse * (0.55 + 0.55 * (1.0 - ash));
  col += vec3(1.0, 0.42, 0.06) * pow(coal, 2.2) * pulse * 0.65;
  col += vec3(1.0, 0.72, 0.24) * (sp1 * 1.5 + sp2 * 1.0);
  fragColor = vec4(col, 1.0);
}
`;

const FRAG_FOG_STORM = COMMON_GLSL + `
void main() {
  vec2 p = worldCoord() * 0.65;
  float t = u_time;
  vec2 q = vec2(fbm4(p + vec2(t * 0.42, t * 0.15)), fbm4(p + vec2(4.9, 2.3) + vec2(t * 0.35, -t * 0.18)));
  float clouds = fbm5(p * 1.6 + 1.9 * q + vec2(t * 0.55, t * 0.12));

  float cycle = fract(t * 0.28);
  float flash = exp(-cycle * 9.0) + exp(-abs(cycle - 0.14) * 28.0) * 0.7;
  float strikeIdx = floor(t * 0.28);
  vec2 strikePos = hash22(vec2(strikeIdx, 7.13));
  float distToStrike = length(v_uv - strikePos);
  float sheet = flash * exp(-distToStrike * 3.8) * (0.4 + 0.8 * clouds);

  float boltNoise = abs(gnoise(p * 2.4 + vec2(clouds * 2.2, strikeIdx * 3.7)));
  float bolt = pow(clamp(1.0 - boltNoise * 1.4, 0.0, 1.0), 22.0) * flash * smoothstep(0.45, 0.05, distToStrike);

  vec3 col = mix(vec3(0.012, 0.018, 0.035), vec3(0.065, 0.088, 0.14), clouds);
  col += vec3(0.28, 0.45, 0.78) * sheet * 0.95;
  col += vec3(0.88, 0.95, 1.0) * bolt * 1.8;
  fragColor = vec4(col, 1.0);
}
`;

// Realistic arctic blizzard Fog of War: howling diagonal snow squalls + dark frozen mist (NO Voronoi grid!)
const FRAG_FOG_BLIZZARD = COMMON_GLSL + `
float fogFlake(vec2 p, float t, float scale, vec2 vel, float stretch) {
  vec2 wp = vec2(p.x * 0.90 + p.y * 0.42, -p.x * 0.42 + p.y * 0.90);
  vec2 q = vec2(wp.x / stretch, wp.y) * scale + vel * t;
  vec3 v = voronoi(q, 0.92);
  return smoothstep(0.11, 0.015, v.x) * step(0.45, v.z);
}

void main() {
  vec2 p = worldCoord() * 0.75;
  float t = u_time;

  vec2 q = vec2(
    fbm4(p * vec2(0.7, 1.5) + vec2(t * 0.85, t * 0.30)),
    fbm4(p * vec2(0.9, 1.8) + vec2(4.2, 7.1) + vec2(t * 0.65, t * 0.22))
  );
  float squall = fbm5(p * vec2(0.75, 2.2) + 1.4 * q + vec2(t * 1.35, t * 0.48));
  float veil   = ridgeFbm(p * vec2(0.6, 2.6) + 1.2 * q + vec2(t * 1.9, t * 0.62));

  float f1 = fogFlake(p, t, 4.2, vec2(2.4, 0.15), 2.8);
  float f2 = fogFlake(p + vec2(4.7, 2.1), t, 7.8, vec2(3.6, 0.22), 3.4) * 0.65;

  vec3 col = mix(vec3(0.018, 0.038, 0.068), vec3(0.12, 0.21, 0.30), squall);
  col += vec3(0.32, 0.46, 0.58) * smoothstep(0.45, 0.95, veil) * 0.42;
  col += vec3(0.80, 0.90, 0.98) * (f1 * 0.85 + f2 * 0.65);
  fragColor = vec4(col, 1.0);
}
`;

const FRAG_FOG_TOXIC = COMMON_GLSL + `
void main() {
  vec2 p = worldCoord() * 0.72;
  float t = u_time;
  vec2 q = vec2(fbm4(p * 1.1 + vec2(t * 0.22, -t * 0.16)), fbm4(p * 1.1 + vec2(7.3, 2.9) + vec2(-t * 0.18, t * 0.22)));
  float miasma = fbm5(p * 1.6 + 2.1 * q);
  float veins = pow(clamp(ridgeFbm(p * 2.5 + 1.6 * q + vec2(t * 0.12, -t * 0.10)), 0.0, 1.0), 2.0);
  vec3 col = mix(vec3(0.014, 0.032, 0.012), vec3(0.055, 0.14, 0.032), miasma);
  col += vec3(0.24, 0.52, 0.075) * veins * 0.58;
  fragColor = vec4(col, 1.0);
}
`;

const FRAG_FOG_BLOOD = COMMON_GLSL + `
void main() {
  vec2 p = worldCoord() * 0.72;
  float t = u_time;
  vec2 q = vec2(fbm4(p * 1.0 + vec2(t * 0.14, -t * 0.10)), fbm4(p * 1.0 + vec2(3.1, 9.4) + vec2(-t * 0.12, t * 0.13)));
  float mist = fbm5(p * 1.55 + 1.85 * q);
  float veins = pow(clamp(ridgeFbm(p * 2.6 + 1.5 * q), 0.0, 1.0), 2.3);
  float pulse = 0.78 + 0.22 * sin(t * 1.55);
  vec3 col = mix(vec3(0.035, 0.004, 0.007), vec3(0.15, 0.012, 0.018), mist);
  col += vec3(0.42, 0.025, 0.035) * veins * pulse * 0.75;
  fragColor = vec4(col, 1.0);
}
`;

const FRAG_FOG_ARCANE = COMMON_GLSL + `
void main() {
  vec2 p = worldCoord() * 0.72;
  float t = u_time;
  vec2 q = vec2(fbm4(p + vec2(t * 0.18, -t * 0.14)), fbm4(p + vec2(5.1, 3.2) + vec2(-t * 0.16, t * 0.20)));
  float neb = fbm5(p * 1.5 + 1.9 * q);
  float rift = pow(clamp(ridgeFbm(p * 2.2 + 1.8 * q + vec2(t * 0.15, -t * 0.12)), 0.0, 1.0), 3.0);
  vec3 mv = voronoi(p * 6.0 + vec2(0.0, t * 0.35), 0.94);
  float mote = smoothstep(0.08, 0.015, mv.x) * step(0.66, mv.z) * (0.4 + 0.6 * sin(t * 3.0 + mv.z * 30.0));
  vec3 col = mix(vec3(0.018, 0.008, 0.042), vec3(0.095, 0.032, 0.22), neb);
  col += vec3(0.42, 0.26, 0.76) * rift * 0.95;
  col += vec3(0.75, 0.68, 1.0) * mote * 0.75;
  fragColor = vec4(col, 1.0);
}
`;

const FRAG_FOG_VOID = COMMON_GLSL + `
void main() {
  vec2 p = worldCoord() * 0.68;
  float t = u_time * 0.6;
  vec2 q = vec2(fbm4(p + vec2(t * 0.12, t * 0.08)), fbm4(p + vec2(8.3, 4.1) + vec2(-t * 0.10, t * 0.14)));
  float abyss = fbm5(p * 1.6 + 2.2 * q);
  float tear = pow(clamp(ridgeFbm(p * 2.4 + 2.0 * q), 0.0, 1.0), 4.0);
  vec3 col = mix(vec3(0.006, 0.004, 0.014), vec3(0.045, 0.022, 0.095), abyss * 0.75);
  col += vec3(0.28, 0.16, 0.56) * tear * 0.85;
  fragColor = vec4(col, 1.0);
}
`;

const SHADER_SOURCES = Object.freeze({
  "brush:fire": FRAG_FIRE,
  "brush:blood": FRAG_BLOOD,
  "brush:ice": FRAG_ICE,
  "brush:lava": FRAG_LAVA,
  "brush:poison": FRAG_POISON,
  "brush:lightning": FRAG_LIGHTNING,
  "brush:water": FRAG_WATER,
  "brush:smoke": FRAG_SMOKE,
  "brush:arcane": FRAG_ARCANE,
  "brush:snow": FRAG_SNOW,
  "fog:mist": FRAG_FOG_CLOUDS,
  "fog:clouds": FRAG_FOG_CLOUDS,
  "fog:embers": FRAG_FOG_EMBERS,
  "fog:storm": FRAG_FOG_STORM,
  "fog:blizzard": FRAG_FOG_BLIZZARD,
  "fog:frost": FRAG_FOG_BLIZZARD,
  "fog:toxic": FRAG_FOG_TOXIC,
  "fog:blood": FRAG_FOG_BLOOD,
  "fog:arcane": FRAG_FOG_ARCANE,
  "fog:void": FRAG_FOG_VOID,
});

let glCanvas = null;
let gl = null;
let glDisabled = false;
let parallelCompileExt = null;
let quadVao = null;
let maskTex = null;
let dummyTex = null;
const programCache = new Map(); // key -> { state: "pending"|"ready"|"failed", prog, vs?, fs?, uniforms... }

function initGl() {
  if (glDisabled || typeof document === "undefined") return null;
  if (gl && !gl.isContextLost()) return gl;

  try {
    glCanvas = document.createElement("canvas");
    // Grow-only high-water canvas: eliminates D3D11/ANGLE backbuffer reallocation ping-pong
    // when Fog of War and FX Brush render at different sizes within the same frame!
    glCanvas.width = 768;
    glCanvas.height = 768;
    gl = glCanvas.getContext("webgl2", {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: "high-performance",
    });
    if (!gl) {
      glDisabled = true;
      return null;
    }

    parallelCompileExt = gl.getExtension("KHR_parallel_shader_compile") || null;

    glCanvas.addEventListener("webglcontextlost", (ev) => {
      ev.preventDefault();
      programCache.clear();
      parallelCompileExt = null;
      quadVao = null;
      maskTex = null;
      dummyTex = null;
    });

    quadVao = gl.createVertexArray();
    gl.bindVertexArray(quadVao);
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);

    maskTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, maskTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    dummyTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, dummyTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

    return gl;
  } catch (err) {
    console.warn("[fx-shader-engine] WebGL2 init failed, falling back to 2D:", err);
    glDisabled = true;
    gl = null;
    return null;
  }
}

// Kick off shader compilation & linking asynchronously WITHOUT querying COMPILE_STATUS or
// LINK_STATUS synchronously (which stalls the browser main thread for 250-600ms on Windows ANGLE/D3D11!).
// With KHR_parallel_shader_compile, Chrome compiles HLSL/DXBC in background GPU worker threads!
function startCompileAsync(glCtx, key) {
  const existing = programCache.get(key);
  if (existing) return existing;
  const fragSrc = SHADER_SOURCES[key];
  if (!fragSrc) return null;

  const vs = glCtx.createShader(glCtx.VERTEX_SHADER);
  glCtx.shaderSource(vs, VERT_SRC);
  glCtx.compileShader(vs);

  const fs = glCtx.createShader(glCtx.FRAGMENT_SHADER);
  glCtx.shaderSource(fs, fragSrc);
  glCtx.compileShader(fs);

  const prog = glCtx.createProgram();
  glCtx.attachShader(prog, vs);
  glCtx.attachShader(prog, fs);
  glCtx.linkProgram(prog);

  const entry = { state: "pending", prog, vs, fs };
  programCache.set(key, entry);
  return entry;
}

function getReadyProgram(glCtx, key, { allowBlocking = false } = {}) {
  let entry = programCache.get(key);
  if (!entry) {
    entry = startCompileAsync(glCtx, key);
    if (!entry) return null;
  }
  if (entry.state === "ready") return entry;
  if (entry.state === "failed") return null;

  // Non-blocking poll via KHR_parallel_shader_compile: never stall the main thread while
  // background GPU threads finish compiling HLSL! Return null so 2D fallback paints seamlessly
  // for the 1-3 frames until background compile finishes.
  if (!allowBlocking && parallelCompileExt) {
    if (!glCtx.getProgramParameter(entry.prog, parallelCompileExt.COMPLETION_STATUS_KHR)) {
      return null;
    }
  }

  const { prog, vs, fs } = entry;
  const linked = glCtx.getProgramParameter(prog, glCtx.LINK_STATUS);
  if (!linked) {
    const vsOk = vs ? glCtx.getShaderParameter(vs, glCtx.COMPILE_STATUS) : true;
    const fsOk = fs ? glCtx.getShaderParameter(fs, glCtx.COMPILE_STATUS) : true;
    if (!vsOk) console.error(`[fx-shader-engine] Vertex compile error (${key}):`, glCtx.getShaderInfoLog(vs));
    if (!fsOk) console.error(`[fx-shader-engine] Fragment compile error (${key}):`, glCtx.getShaderInfoLog(fs));
    console.error(`[fx-shader-engine] Program link error (${key}):`, glCtx.getProgramInfoLog(prog));
    if (vs) glCtx.deleteShader(vs);
    if (fs) glCtx.deleteShader(fs);
    glCtx.deleteProgram(prog);
    programCache.set(key, { state: "failed" });
    return null;
  }
  if (vs) glCtx.deleteShader(vs);
  if (fs) glCtx.deleteShader(fs);

  const ready = {
    state: "ready",
    prog,
    uMaskTex: glCtx.getUniformLocation(prog, "u_maskTex"),
    uHasMask: glCtx.getUniformLocation(prog, "u_hasMask"),
    uResolution: glCtx.getUniformLocation(prog, "u_resolution"),
    uOffset: glCtx.getUniformLocation(prog, "u_offset"),
    uTime: glCtx.getUniformLocation(prog, "u_time"),
    uIntensity: glCtx.getUniformLocation(prog, "u_intensity"),
    uScale: glCtx.getUniformLocation(prog, "u_scale"),
    uHardness: glCtx.getUniformLocation(prog, "u_hardness"),
    uColor1: glCtx.getUniformLocation(prog, "u_color1"),
    uColor2: glCtx.getUniformLocation(prog, "u_color2"),
  };
  programCache.set(key, ready);
  return ready;
}

function renderShaderInternal({
  shaderKey,
  width,
  height,
  maxDim = 640,
  offsetX = 0,
  offsetY = 0,
  timeSec = 0,
  intensity = 1.0,
  featureScalePx = 110,
  hardness = 0.5,
  rgb1 = [255, 107, 26],
  rgb2 = [253, 224, 71],
  maskCanvas = null,
}) {
  const glCtx = initGl();
  if (!glCtx) return null;
  const entry = getReadyProgram(glCtx, shaderKey, { allowBlocking: false });
  if (!entry) return null;

  const w = Math.max(8, Math.round(width));
  const h = Math.max(8, Math.round(height));
  const downscale = Math.min(1, maxDim / Math.max(w, h));
  const rw = Math.max(8, Math.round(w * downscale));
  const rh = Math.max(8, Math.round(h * downscale));

  // Grow-only capacity: never shrink glCanvas back and forth between Fog & FX Brush!
  if (glCanvas.width < rw || glCanvas.height < rh) {
    glCanvas.width = Math.max(glCanvas.width, rw);
    glCanvas.height = Math.max(glCanvas.height, rh);
  }

  glCtx.enable(glCtx.SCISSOR_TEST);
  glCtx.scissor(0, 0, rw, rh);
  glCtx.viewport(0, 0, rw, rh);
  glCtx.clearColor(0, 0, 0, 0);
  glCtx.clear(glCtx.COLOR_BUFFER_BIT);
  glCtx.disable(glCtx.BLEND);

  glCtx.useProgram(entry.prog);
  glCtx.activeTexture(glCtx.TEXTURE0);
  if (maskCanvas) {
    glCtx.bindTexture(glCtx.TEXTURE_2D, maskTex);
    glCtx.texImage2D(glCtx.TEXTURE_2D, 0, glCtx.RGBA, glCtx.RGBA, glCtx.UNSIGNED_BYTE, maskCanvas);
    glCtx.uniform1i(entry.uHasMask, 1);
  } else {
    glCtx.bindTexture(glCtx.TEXTURE_2D, dummyTex);
    glCtx.uniform1i(entry.uHasMask, 0);
  }
  glCtx.uniform1i(entry.uMaskTex, 0);
  glCtx.uniform2f(entry.uResolution, w, h);
  glCtx.uniform2f(entry.uOffset, offsetX, offsetY);
  glCtx.uniform1f(entry.uTime, timeSec);
  glCtx.uniform1f(entry.uIntensity, intensity);
  glCtx.uniform1f(entry.uScale, featureScalePx);
  glCtx.uniform1f(entry.uHardness, Math.max(0, Math.min(1, Number.isFinite(Number(hardness)) ? Number(hardness) : 0.5)));
  glCtx.uniform3f(entry.uColor1, rgb1[0] / 255, rgb1[1] / 255, rgb1[2] / 255);
  glCtx.uniform3f(entry.uColor2, rgb2[0] / 255, rgb2[1] / 255, rgb2[2] / 255);

  glCtx.bindVertexArray(quadVao);
  glCtx.drawArrays(glCtx.TRIANGLE_STRIP, 0, 4);
  glCtx.bindVertexArray(null);
  glCtx.disable(glCtx.SCISSOR_TEST);

  // WebGL viewport (0, 0, rw, rh) sits at bottom-left -> top-down 2D canvas source Y is glCanvas.height - rh!
  return { canvas: glCanvas, sx: 0, sy: glCanvas.height - rh, rw, rh };
}

export function renderRealisticBrushShader(targetCtx, {
  effect,
  width,
  height,
  maxDim = 600,
  offsetX = 0,
  offsetY = 0,
  timeSec = 0,
  intensity = 1.0,
  brushPx = 80,
  hardness = 0.5,
  rgb1 = [255, 107, 26],
  rgb2 = [253, 224, 71],
  maskCanvas = null,
}) {
  const shaderKey = `brush:${effect || "fire"}`;
  if (!SHADER_SOURCES[shaderKey]) return false;
  const featureScalePx = Math.max(48, Math.min(180, brushPx * 1.15));
  const res = renderShaderInternal({
    shaderKey,
    width,
    height,
    maxDim,
    offsetX,
    offsetY,
    timeSec,
    intensity,
    featureScalePx,
    hardness,
    rgb1,
    rgb2,
    maskCanvas,
  });
  if (!res) return false;
  targetCtx.drawImage(res.canvas, res.sx, res.sy, res.rw, res.rh, 0, 0, width, height);
  return true;
}

export function renderRealisticFogShader(targetCtx, {
  effect,
  width,
  height,
  maxDim = 720,
  timeSec = 0,
}) {
  const shaderKey = `fog:${effect || "clouds"}`;
  if (!SHADER_SOURCES[shaderKey]) return false;
  const featureScalePx = Math.max(96, Math.min(260, Math.min(width, height) * 0.24));
  const res = renderShaderInternal({
    shaderKey,
    width,
    height,
    maxDim,
    offsetX: 0,
    offsetY: 0,
    timeSec,
    intensity: 1.0,
    featureScalePx,
    hardness: 0.5,
    rgb1: [255, 255, 255],
    rgb2: [255, 255, 255],
    maskCanvas: null,
  });
  if (!res) return false;
  targetCtx.drawImage(res.canvas, res.sx, res.sy, res.rw, res.rh, 0, 0, width, height);
  return true;
}

// Truly non-blocking background pre-warming: kicks off async compileShader + linkProgram
// WITHOUT querying LINK_STATUS synchronously, so switching FX Brush or Fog effects NEVER freezes!
let prewarmQueued = false;
export function prewarmRealisticShader(key = null) {
  if (typeof document === "undefined" || glDisabled) return;
  if (key && SHADER_SOURCES[key]) {
    const glCtx = initGl();
    if (glCtx) startCompileAsync(glCtx, key);
    return;
  }
  if (prewarmQueued) return;
  prewarmQueued = true;
  const keys = [
    "brush:fire",
    "brush:blood",
    "brush:ice",
    "brush:smoke",
    "brush:lava",
    "brush:poison",
    "brush:water",
    "brush:lightning",
    "brush:arcane",
    "brush:snow",
    "fog:clouds",
    "fog:embers",
    "fog:storm",
    "fog:blizzard",
    "fog:toxic",
    "fog:arcane",
    "fog:void",
  ];
  let idx = 0;
  const schedule = (fn) => {
    if (typeof requestIdleCallback === "function") requestIdleCallback(fn, { timeout: 500 });
    else setTimeout(fn, 60);
  };
  const step = () => {
    if (glDisabled || idx >= keys.length) return;
    const glCtx = initGl();
    if (!glCtx) return;
    startCompileAsync(glCtx, keys[idx++]);
    if (idx < keys.length) schedule(step);
  };
  schedule(step);
}

export function isRealisticShaderEngineAvailable() {
  return Boolean(initGl());
}
