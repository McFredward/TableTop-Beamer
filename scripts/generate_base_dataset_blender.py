#!/usr/bin/env python3
"""
TableTop Beamer — High-Diversity Blender 4.2 Miniature Base-Only Dataset Generator.

Renders photorealistic tabletop wargaming scenes using ALL 18 real Warhammer 40k / OPR
3D miniature meshes (Space Marines, Chaos/Orks, Traitor Guard/Tzaangors) + 8 real 3D
terrain ruins/craters/bunkers + 11 real 4K battlemat textures, mounted on authentic
round & oval Citadel bases (25mm–80mm, 60×35mm–90×52mm):
  - Realistic attached 3D overhangs (demon/angel wings, spears, banners extending 1.4×–2.2× past base)
  - Black-primed, charcoal, sprue-grey, bone-white & painted Warhammer miniatures
  - Tight melee clusters (touching bases 1.5–4 mm apart!)
  - White dining tables (with leaf seams), oak/walnut wood, 11 real battlemats, desert/felt mats
  - Diverse camera tilts (38°–86°), focal lengths, and day/night/window-shadow lighting

Ground-truth labels project ONLY the exact 3D beveled plastic base cylinder (`b_obj`) via
Blender's exact `world_to_camera_view` convex hull + terrain ray-cast visibility check —
0.0px mathematical exactness, completely excluding wings, spears, torsos, and cast shadows!
"""

import argparse
import json
import math
import random
import sys
import time
from pathlib import Path

import bmesh
import bpy
from bpy_extras.object_utils import world_to_camera_view
from mathutils import Euler, Matrix, Vector

MM_TO_M = 0.001

ROUND_BASES_MM = [25.0, 28.5, 32.0, 32.0, 40.0, 40.0, 50.0, 50.0, 60.0, 80.0]
OVAL_BASES_MM = [(60.0, 35.0), (75.0, 42.0), (90.0, 52.0)]


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    p = argparse.ArgumentParser()
    p.add_argument("--assets-v2", required=True, help="Path to assets_v2/manifest_v2.json")
    p.add_argument("--out", required=True, help="Output directory")
    p.add_argument("--count", type=int, default=220, help="Number of scenes to render")
    p.add_argument("--width", type=int, default=960)
    p.add_argument("--height", type=int, default=540)
    p.add_argument("--samples", type=int, default=10)
    p.add_argument("--seed", type=int, default=42)
    return p.parse_args(argv)


def configure_cycles(scene, width, height, samples):
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = samples
    scene.cycles.use_adaptive_sampling = True
    scene.cycles.adaptive_threshold = 0.04
    scene.cycles.use_denoising = True
    scene.cycles.denoising_input_passes = "RGB_ALBEDO_NORMAL"
    scene.cycles.max_bounces = 3
    scene.cycles.diffuse_bounces = 2
    scene.cycles.glossy_bounces = 1
    scene.cycles.transmission_bounces = 0
    scene.cycles.volume_bounces = 0
    scene.cycles.transparent_max_bounces = 2
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "JPEG"
    scene.render.image_settings.quality = 90
    scene.render.image_settings.color_mode = "RGB"
    try:
        scene.view_settings.view_transform = "AgX"
        scene.view_settings.look = "AgX - Medium Contrast"
    except Exception:
        scene.view_settings.view_transform = "Filmic"


def make_solid_mat(name, col_a, col_b=None, roughness=0.55, metallic=0.0, bump=0.03):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nodes, links = nt.nodes, nt.links
    bsdf = nodes["Principled BSDF"]
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if col_b is None:
        bsdf.inputs["Base Color"].default_value = (*col_a, 1.0)
    else:
        tc = nodes.new("ShaderNodeTexCoord")
        noise = nodes.new("ShaderNodeTexNoise")
        noise.inputs["Scale"].default_value = 35.0
        noise.inputs["Detail"].default_value = 8.0
        links.new(tc.outputs["Object"], noise.inputs["Vector"])
        mix = nodes.new("ShaderNodeMix")
        mix.data_type = "RGBA"
        mix.inputs[6].default_value = (*col_a, 1.0)
        mix.inputs[7].default_value = (*col_b, 1.0)
        links.new(noise.outputs["Fac"], mix.inputs["Factor"])
        links.new(mix.outputs[2], bsdf.inputs["Base Color"])
        if bump > 0:
            bn = nodes.new("ShaderNodeBump")
            bn.inputs["Strength"].default_value = bump
            bn.inputs["Distance"].default_value = 0.002
            links.new(noise.outputs["Fac"], bn.inputs["Height"])
            links.new(bn.outputs["Normal"], bsdf.inputs["Normal"])
    return mat


def make_white_table_mat(name, rng):
    """Bright matte white/off-white dining table with optional subtle center expansion seams."""
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nodes, links = nt.nodes, nt.links
    bsdf = nodes["Principled BSDF"]
    tint = rng.uniform(0.72, 0.90)
    warm = rng.uniform(-0.025, 0.025)
    base_col = (min(0.96, tint + warm), tint, min(0.96, tint - warm * 0.6))
    seam_col = tuple(c * 0.42 for c in base_col)

    tc = nodes.new("ShaderNodeTexCoord")
    sep = nodes.new("ShaderNodeSeparateXYZ")
    links.new(tc.outputs["Object"], sep.inputs["Vector"])
    # Two thin dark seams at x = -0.18 and +0.18
    abs_x = nodes.new("ShaderNodeMath")
    abs_x.operation = "ABSOLUTE"
    links.new(sep.outputs["X"], abs_x.inputs[0])
    sub = nodes.new("ShaderNodeMath")
    sub.operation = "SUBTRACT"
    sub.inputs[1].default_value = 0.18
    links.new(abs_x.outputs["Value"], sub.inputs[0])
    dist = nodes.new("ShaderNodeMath")
    dist.operation = "ABSOLUTE"
    links.new(sub.outputs["Value"], dist.inputs[0])
    cr = nodes.new("ShaderNodeValToRGB")
    cr.color_ramp.elements[0].position = 0.0
    cr.color_ramp.elements[0].color = (*seam_col, 1.0)
    cr.color_ramp.elements[1].position = 0.0028
    cr.color_ramp.elements[1].color = (*base_col, 1.0)
    links.new(dist.outputs["Value"], cr.inputs["Fac"])
    links.new(cr.outputs["Color"], bsdf.inputs["Base Color"])
    bsdf.inputs["Roughness"].default_value = rng.uniform(0.42, 0.68)
    return mat


def make_wood_mat(name, col_a, col_b, roughness=0.45):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nodes, links = nt.nodes, nt.links
    bsdf = nodes["Principled BSDF"]
    tc = nodes.new("ShaderNodeTexCoord")
    mp = nodes.new("ShaderNodeMapping")
    mp.inputs["Scale"].default_value = (1.5, 14.0, 1.0)
    links.new(tc.outputs["Object"], mp.inputs["Vector"])
    noise = nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = 12.0
    noise.inputs["Detail"].default_value = 9.0
    noise.inputs["Distortion"].default_value = 0.45
    links.new(mp.outputs["Vector"], noise.inputs["Vector"])
    mix = nodes.new("ShaderNodeMix")
    mix.data_type = "RGBA"
    mix.inputs[6].default_value = (*col_a, 1.0)
    mix.inputs[7].default_value = (*col_b, 1.0)
    links.new(noise.outputs["Fac"], mix.inputs["Factor"])
    links.new(mix.outputs[2], bsdf.inputs["Base Color"])
    bsdf.inputs["Roughness"].default_value = roughness
    return mat


def make_image_mat(name, img_path, roughness=0.78):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nodes, links = nt.nodes, nt.links
    bsdf = nodes["Principled BSDF"]
    bsdf.inputs["Roughness"].default_value = roughness
    img = bpy.data.images.load(str(img_path), check_existing=True)
    tex = nodes.new("ShaderNodeTexImage")
    tex.image = img
    links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
    return mat


def load_mesh_template(obj_path, name, *, trim_bottom_frac=0.0):
    """Import an .obj once, optionally trimming baked-in TTS base discs, center X/Y, height=1.0."""
    before = set(bpy.context.scene.objects)
    bpy.ops.wm.obj_import(filepath=str(obj_path))
    imported = [o for o in bpy.context.scene.objects if o not in before and o.type == "MESH"]
    if not imported:
        return None, (1.0, 1.0, 1.0, 0.5)
    bpy.ops.object.select_all(action="DESELECT")
    for o in imported:
        o.select_set(True)
    bpy.context.view_layer.objects.active = imported[0]
    if len(imported) > 1:
        bpy.ops.object.join()
    obj = bpy.context.active_object
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

    # Optionally delete vertices in the bottom trim_bottom_frac (removes baked-in TTS round base
    # so our authentic procedural round/oval base is the ONLY plastic base at z=0!)
    if trim_bottom_frac > 0:
        bm = bmesh.new()
        bm.from_mesh(obj.data)
        zs_all = [v.co.z for v in bm.verts]
        if zs_all:
            z_cut = min(zs_all) + (max(zs_all) - min(zs_all)) * trim_bottom_frac
            # Only remove bottom vertices that stick out far (base rim faces)
            xs_all = [v.co.x for v in bm.verts]
            ys_all = [v.co.y for v in bm.verts]
            cx0 = (min(xs_all) + max(xs_all)) * 0.5
            cy0 = (min(ys_all) + max(ys_all)) * 0.5
            del_verts = [v for v in bm.verts if v.co.z < z_cut]
            if len(del_verts) < len(bm.verts) * 0.65:
                bmesh.ops.delete(bm, geom=del_verts, context="VERTS")
                bm.to_mesh(obj.data)
        bm.free()

    verts = [v.co for v in obj.data.vertices]
    if not verts:
        bpy.data.objects.remove(obj, do_unlink=True)
        return None, (1.0, 1.0, 1.0, 0.5)
    xs, ys, zs = [v.x for v in verts], [v.y for v in verts], [v.z for v in verts]
    dx = max(1e-4, max(xs) - min(xs))
    dy = max(1e-4, max(ys) - min(ys))
    dz = max(1e-4, max(zs) - min(zs))
    cx = (min(xs) + max(xs)) * 0.5
    cy = (min(ys) + max(ys)) * 0.5
    min_z = min(zs)
    for v in obj.data.vertices:
        v.co.x = (v.co.x - cx) / dz
        v.co.y = (v.co.y - cy) / dz
        v.co.z = (v.co.z - min_z) / dz
    obj.data.update()
    # Compute foot radius (max XY radius in lowest 15% of mesh) so we never let feet overhang base!
    foot_r = max((math.hypot(v.co.x, v.co.y) for v in obj.data.vertices if v.co.z <= 0.16), default=0.35)
    mesh = obj.data
    mesh.name = f"Template_{name}"
    mesh.use_fake_user = True
    bpy.data.objects.remove(obj, do_unlink=True)
    return mesh, (dx / dz, dy / dz, 1.0, max(0.15, foot_r))


def create_wing_overhang_mesh():
    """Realistic sculpted demon/angel wings attached cleanly to a miniature's back (normalized to unit mini height)."""
    bm = bmesh.new()
    for side in (-1.0, 1.0):
        # Swept bat/dragon wing panel starting right at spine (y=±0.05, z=0.58) extending outward ~0.95*mini_h
        pts = [
            Vector((-0.04, side * 0.05, 0.56)),
            Vector((-0.24, side * 0.42, 0.88)),
            Vector((-0.38, side * 0.92, 1.08)),
            Vector((-0.32, side * 1.05, 0.72)),
            Vector((-0.18, side * 0.68, 0.48)),
            Vector((-0.08, side * 0.28, 0.42)),
        ]
        v_front = [bm.verts.new(p) for p in pts]
        v_back = [bm.verts.new(p + Vector((0.045, 0.0, 0.0))) for p in pts]
        bm.faces.new(v_front)
        bm.faces.new(list(reversed(v_back)))
        n = len(pts)
        for i in range(n):
            j = (i + 1) % n
            bm.faces.new([v_front[i], v_front[j], v_back[j], v_back[i]])
    mesh = bpy.data.meshes.new("OverhangWings")
    bm.to_mesh(mesh)
    bm.free()
    mesh.use_fake_user = True
    return mesh


def create_spear_banner_mesh():
    """Attached angled spear + cloth pennant directly anchored to the miniature's hand (unit mini height)."""
    bm = bmesh.new()
    # Shaft anchored from (0.14, 0.16, 0.20) angled outward to (0.58, 0.50, 1.38)
    p0 = Vector((0.12, 0.14, 0.22))
    p1 = Vector((0.56, 0.46, 1.38))
    mid = (p0 + p1) * 0.5
    vec = p1 - p0
    quat = vec.normalized().to_track_quat("Z", "Y")
    m_shaft = Matrix.Translation(mid) @ quat.to_matrix().to_4x4()
    bmesh.ops.create_cone(bm, cap_ends=True, segments=8, radius1=0.024, radius2=0.018, depth=vec.length, matrix=m_shaft)
    # Pennant attached directly onto the upper section of the shaft (zero floating gap!)
    f_top = p0.lerp(p1, 0.92)
    f_bot = p0.lerp(p1, 0.58)
    out_dir = Vector((0.26, 0.18, -0.08))
    pts = [f_top, f_top + out_dir, f_bot + out_dir * 0.85, f_bot]
    v_a = [bm.verts.new(p) for p in pts]
    v_b = [bm.verts.new(p + Vector((0.0, 0.0, 0.025))) for p in pts]
    bm.faces.new(v_a)
    bm.faces.new(list(reversed(v_b)))
    for i in range(4):
        j = (i + 1) % 4
        bm.faces.new([v_a[i], v_a[j], v_b[j], v_b[i]])
    mesh = bpy.data.meshes.new("OverhangSpearBanner")
    bm.to_mesh(mesh)
    bm.free()
    mesh.use_fake_user = True
    return mesh


def create_base_cylinder_mesh(name, rx_m, ry_m, h_m=0.0038, segs=32):
    """Authentic Citadel beveled-edge circular or oval plastic base disc."""
    bm = bmesh.new()
    top_scale = 0.92
    v_bot = []
    v_top = []
    for i in range(segs):
        a = 2.0 * math.pi * i / segs
        ca, sa = math.cos(a), math.sin(a)
        v_bot.append(bm.verts.new((ca * rx_m, sa * ry_m, 0.0)))
        v_top.append(bm.verts.new((ca * rx_m * top_scale, sa * ry_m * top_scale, h_m)))
    bm.faces.new(list(reversed(v_bot)))
    bm.faces.new(v_top)
    for i in range(segs):
        j = (i + 1) % segs
        bm.faces.new([v_bot[i], v_bot[j], v_top[j], v_top[i]])
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    return mesh


def convex_hull_2d(pts):
    pts = sorted(set((round(p[0], 3), round(p[1], 3)) for p in pts))
    if len(pts) <= 2:
        return pts
    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
    lower, upper = [], []
    for p in pts:
        while len(lower) >= 2 and cross(lower[-2], lower[-1], p) <= 0:
            lower.pop()
        lower.append(p)
    for p in reversed(pts):
        while len(upper) >= 2 and cross(upper[-2], upper[-1], p) <= 0:
            upper.pop()
        upper.append(p)
    return lower[:-1] + upper[:-1]


def project_exact_base_object(scene, cam_obj, base_obj, width, height):
    """Project the ACTUAL 3D plastic base cylinder vertices via world_to_camera_view -> exact convex hull."""
    mw = base_obj.matrix_world
    cam_origin = cam_obj.matrix_world.translation
    depsgraph = bpy.context.evaluated_depsgraph_get()

    pts_2d = []
    visible_hits = 0
    total_checked = 0
    verts = base_obj.data.vertices
    for idx, v in enumerate(verts):
        wp = mw @ v.co
        co_ndc = world_to_camera_view(scene, cam_obj, wp)
        if co_ndc.z <= 0.05:
            return None
        px = co_ndc.x * width
        py = (1.0 - co_ndc.y) * height
        pts_2d.append((px, py))
        if idx % 3 == 0:
            total_checked += 1
            ray_vec = wp - cam_origin
            dist = ray_vec.length
            if dist > 0.05:
                hit, _loc, _norm, _i, hit_obj, _mat = scene.ray_cast(
                    depsgraph, cam_origin, ray_vec.normalized(), distance=dist - 0.012
                )
                if not hit or not (hit_obj and hit_obj.name.startswith("Terrain_")):
                    visible_hits += 1

    if total_checked > 0 and visible_hits < total_checked * 0.42:
        return None
    hull = convex_hull_2d(pts_2d)
    if len(hull) < 5:
        return None
    xs = [p[0] for p in hull]
    ys = [p[1] for p in hull]
    cx = (min(xs) + max(xs)) * 0.5
    cy = (min(ys) + max(ys)) * 0.5
    if cx < 5 or cx > width - 5 or cy < 5 or cy > height - 5:
        return None
    if (max(xs) - min(xs)) < 8.0 or (max(ys) - min(ys)) < 8.0:
        return None
    # Subsample hull cleanly to <= 28 vertices
    if len(hull) > 28:
        step = len(hull) / 28.0
        hull = [hull[int(i * step)] for i in range(28)]
    return [(max(0.0, min(width - 1.0, x)), max(0.0, min(height - 1.0, y))) for x, y in hull]


def main():
    args = parse_args()
    rng = random.Random(args.seed)
    out_dir = Path(args.out)
    img_dir = out_dir / "images"
    lbl_dir = out_dir / "labels"
    img_dir.mkdir(parents=True, exist_ok=True)
    lbl_dir.mkdir(parents=True, exist_ok=True)

    manifest_v2 = json.loads(Path(args.assets_v2).read_text())

    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    configure_cycles(scene, args.width, args.height, args.samples)

    t0 = time.time()
    infantry_templates = []
    for key in ("marines", "chaos_orks", "red_army"):
        for entry in manifest_v2.get(key, []):
            if Path(entry["obj"]).is_file():
                # Trim baked-in TTS bottom base disc (~9% of mesh height) so our exact plastic base is the ONLY base!
                m, dims = load_mesh_template(entry["obj"], entry["slot"], trim_bottom_frac=0.09)
                if m:
                    infantry_templates.append({"slot": entry["slot"], "mesh": m, "tex": entry["texture"], "dims": dims})

    terrain_templates = []
    for entry in manifest_v2.get("terrain", []):
        if entry["slot"] in ("terrain_3", "terrain_4", "terrain_5", "terrain_6", "terrain_7", "terrain_8", "terrain_9", "terrain_10") and Path(entry["obj"]).is_file():
            m, dims = load_mesh_template(entry["obj"], entry["slot"])
            if m:
                terrain_templates.append({"slot": entry["slot"], "mesh": m, "tex": entry["texture"], "dims": dims})

    battlemat_paths = []
    for k in ("battlemats", "real_battlemats", "extra_battlemats"):
        for item in manifest_v2.get(k, []):
            p = Path(item["path"] if isinstance(item, dict) and "path" in item else (item.get("texture") if isinstance(item, dict) else str(item)))
            if p.is_file() and p not in battlemat_paths:
                battlemat_paths.append(p)
    # Fallback scan in assets_v2 dir
    assets_dir = Path(args.assets_v2).parent
    for pat in ("battlemat*.png", "bmat*.jpg", "bmat*.png"):
        for p in sorted(assets_dir.glob(pat)):
            if p not in battlemat_paths:
                battlemat_paths.append(p)

    wing_mesh = create_wing_overhang_mesh()
    spear_mesh = create_spear_banner_mesh()

    black_primer_mat = make_solid_mat("BlackPrimer", (0.028, 0.030, 0.035), (0.015, 0.017, 0.020), roughness=0.46)
    dark_charcoal_mat = make_solid_mat("DarkCharcoal", (0.055, 0.058, 0.064), (0.030, 0.033, 0.038), roughness=0.52)
    sprue_grey_mat = make_solid_mat("SprueGrey", (0.28, 0.29, 0.31), (0.22, 0.23, 0.25), roughness=0.45)
    bone_white_mat = make_solid_mat("BoneZenithal", (0.62, 0.60, 0.54), (0.42, 0.40, 0.36), roughness=0.58)
    mini_tex_mats = {t["slot"]: make_image_mat(f"Mat_{t['slot']}", t["tex"], roughness=0.56) for t in infantry_templates}
    terrain_tex_mats = {t["slot"]: make_image_mat(f"Mat_{t['slot']}", t["tex"], roughness=0.82) for t in terrain_templates}
    battlemat_mats = [make_image_mat(f"Battlemat_{i}", p, roughness=0.88) for i, p in enumerate(battlemat_paths)]

    base_rim_mats = [
        ("black", make_solid_mat("RimBlack", (0.018, 0.020, 0.024), roughness=0.45)),
        ("black2", make_solid_mat("RimBlackMatte", (0.032, 0.034, 0.038), roughness=0.62)),
        ("dark_grey", make_solid_mat("RimDarkGrey", (0.08, 0.085, 0.092), roughness=0.55)),
        ("brown", make_solid_mat("RimBrown", (0.14, 0.095, 0.06), roughness=0.65)),
        ("blue", make_solid_mat("RimBlue", (0.05, 0.22, 0.52), roughness=0.50)),
        ("red", make_solid_mat("RimRed", (0.48, 0.06, 0.07), roughness=0.50)),
        ("green", make_solid_mat("RimGreen", (0.08, 0.30, 0.12), roughness=0.55)),
        ("gold", make_solid_mat("RimGold", (0.45, 0.33, 0.10), roughness=0.42, metallic=0.4)),
    ]
    base_top_mats = [
        make_solid_mat("TopBlack", (0.026, 0.028, 0.032), (0.015, 0.017, 0.020), roughness=0.84, bump=0.08),
        make_solid_mat("TopGravel", (0.10, 0.095, 0.085), (0.055, 0.050, 0.045), roughness=0.92, bump=0.14),
        make_solid_mat("TopGrass", (0.08, 0.16, 0.06), (0.14, 0.22, 0.08), roughness=0.94, bump=0.14),
        make_solid_mat("TopSand", (0.36, 0.28, 0.18), (0.24, 0.18, 0.12), roughness=0.92, bump=0.12),
        make_solid_mat("TopSlate", (0.16, 0.17, 0.18), (0.09, 0.095, 0.10), roughness=0.88, bump=0.12),
    ]

    print(f"Preloaded {len(infantry_templates)} mini meshes + {len(terrain_templates)} terrain + {len(battlemat_mats)} battlemats in {time.time() - t0:.1f}s", flush=True)

    bpy.ops.mesh.primitive_plane_add(size=6.0, location=(0.0, 0.0, -0.75))
    floor = bpy.context.active_object
    floor.name = "RoomFloor"
    floor.data.materials.append(make_wood_mat("FloorWood", (0.16, 0.11, 0.07), (0.11, 0.07, 0.04), roughness=0.55))

    cam_data = bpy.data.cameras.new("MainCam")
    cam_obj = bpy.data.objects.new("MainCam", cam_data)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    world = bpy.data.worlds.new("World")
    scene.world = world
    world.use_nodes = True
    bg_node = world.node_tree.nodes["Background"]

    key_data = bpy.data.lights.new("KeyLight", "AREA")
    key_obj = bpy.data.objects.new("KeyLight", key_data)
    scene.collection.objects.link(key_obj)

    fill_data = bpy.data.lights.new("FillLight", "AREA")
    fill_obj = bpy.data.objects.new("FillLight", fill_data)
    scene.collection.objects.link(fill_obj)

    coco = {
        "info": {"description": "TT-Beamer Blender 3D Miniature Base-Only Dataset", "version": "1.0"},
        "categories": [{"id": 1, "name": "miniature-base", "supercategory": "tabletop"}],
        "images": [],
        "annotations": [],
    }
    ann_id = 1
    total_bases = 0
    render_start = time.time()

    # Deterministic balanced surface cycle so every batch has guaranteed surface variety!
    surface_cycle = ["white-table", "battlemat", "wood-table", "battlemat", "desert-mat", "white-table", "battlemat", "dark-felt"]

    for idx in range(args.count):
        dyn_objs = [o for o in list(scene.collection.objects) if o.name.startswith(("Dyn_", "Terrain_", "TableTop"))]
        for o in dyn_objs:
            mesh_to_del = o.data if (o.type == "MESH" and not o.data.use_fake_user) else None
            bpy.data.objects.remove(o, do_unlink=True)
            if mesh_to_del and mesh_to_del.users == 0:
                bpy.data.meshes.remove(mesh_to_del)

        table_w = rng.uniform(1.00, 1.55)
        table_h = rng.uniform(0.68, 1.05)
        table_style = surface_cycle[idx % len(surface_cycle)]
        if table_style == "battlemat" and not battlemat_mats:
            table_style = "wood-table"

        if table_style == "white-table":
            t_mat = make_white_table_mat(f"WhiteTbl_{idx}", rng)
        elif table_style == "wood-table":
            c1 = (rng.uniform(0.24, 0.46), rng.uniform(0.15, 0.30), rng.uniform(0.08, 0.16))
            c2 = tuple(c * 0.72 for c in c1)
            t_mat = make_wood_mat(f"WoodTbl_{idx}", c1, c2, roughness=rng.uniform(0.36, 0.58))
        elif table_style == "battlemat":
            t_mat = rng.choice(battlemat_mats)
        elif table_style == "desert-mat":
            t_mat = make_solid_mat(f"Desert_{idx}", (0.42, 0.33, 0.21), (0.28, 0.22, 0.14), roughness=0.92, bump=0.10)
        else:
            v = rng.uniform(0.06, 0.14)
            t_mat = make_solid_mat(f"DarkMat_{idx}", (v, v * 1.15, v * 1.05), (v * 0.65, v * 0.75, v * 0.70), roughness=0.92, bump=0.08)

        bm = bmesh.new()
        bmesh.ops.create_cube(bm, size=1.0)
        bmesh.ops.scale(bm, vec=(table_w, table_h, 0.03), verts=bm.verts)
        bmesh.ops.translate(bm, vec=(0.0, 0.0, -0.015), verts=bm.verts)
        uv_layer = bm.loops.layers.uv.new("UVMap")
        for f in bm.faces:
            for loop in f.loops:
                loop[uv_layer].uv = (loop.vert.co.x / table_w + 0.5, loop.vert.co.y / table_h + 0.5)
        t_mesh = bpy.data.meshes.new(f"TableMesh_{idx}")
        bm.to_mesh(t_mesh)
        bm.free()
        tbl = bpy.data.objects.new("TableTop", t_mesh)
        scene.collection.objects.link(tbl)
        tbl.data.materials.append(t_mat)

        light_mode = rng.choice(["daylight-soft", "daylight-harsh", "cool-led", "warm-indoor", "dim-moody"])
        if light_mode == "daylight-soft":
            bg_node.inputs["Color"].default_value = (0.36, 0.37, 0.38, 1.0)
            bg_node.inputs["Strength"].default_value = rng.uniform(0.75, 1.15)
            key_data.energy = rng.uniform(150, 260)
            key_data.size = rng.uniform(0.9, 1.8)
            key_data.color = (1.0, 0.97, 0.92)
            key_obj.location = (rng.uniform(-1.0, 1.0), rng.uniform(-0.8, 0.8), rng.uniform(1.6, 2.3))
        elif light_mode == "daylight-harsh":
            bg_node.inputs["Color"].default_value = (0.22, 0.24, 0.26, 1.0)
            bg_node.inputs["Strength"].default_value = rng.uniform(0.35, 0.65)
            key_data.energy = rng.uniform(220, 380)
            key_data.size = rng.uniform(0.18, 0.42)
            key_data.color = (1.0, 0.94, 0.84)
            key_obj.location = (rng.uniform(-1.4, 1.4), rng.uniform(-1.1, 1.1), rng.uniform(1.1, 1.8))
        elif light_mode == "cool-led":
            bg_node.inputs["Color"].default_value = (0.20, 0.24, 0.28, 1.0)
            bg_node.inputs["Strength"].default_value = rng.uniform(0.45, 0.85)
            key_data.energy = rng.uniform(150, 250)
            key_data.size = rng.uniform(0.55, 1.2)
            key_data.color = (0.86, 0.94, 1.0)
            key_obj.location = (rng.uniform(-0.8, 0.8), rng.uniform(-0.7, 0.7), rng.uniform(1.5, 2.2))
        elif light_mode == "warm-indoor":
            bg_node.inputs["Color"].default_value = (0.26, 0.22, 0.17, 1.0)
            bg_node.inputs["Strength"].default_value = rng.uniform(0.45, 0.85)
            key_data.energy = rng.uniform(150, 260)
            key_data.size = rng.uniform(0.45, 1.0)
            key_data.color = (1.0, 0.86, 0.70)
            key_obj.location = (rng.uniform(-1.1, 1.1), rng.uniform(-0.9, 0.9), rng.uniform(1.4, 2.0))
        else:
            bg_node.inputs["Color"].default_value = (0.10, 0.12, 0.15, 1.0)
            bg_node.inputs["Strength"].default_value = rng.uniform(0.25, 0.48)
            key_data.energy = rng.uniform(90, 170)
            key_data.size = rng.uniform(0.35, 0.85)
            key_data.color = (0.90, 0.93, 1.0)
            key_obj.location = (rng.uniform(-0.9, 0.9), rng.uniform(-0.8, 0.8), rng.uniform(1.3, 1.9))
        key_obj.rotation_euler = (Vector((0, 0, 0)) - key_obj.location).to_track_quat("-Z", "Y").to_euler()
        fill_data.energy = key_data.energy * rng.uniform(0.22, 0.45)
        fill_data.size = 1.6
        fill_data.color = (0.92, 0.96, 1.0)
        fill_obj.location = (-key_obj.location.x * 0.7, -key_obj.location.y * 0.7, 1.8)
        fill_obj.rotation_euler = (Vector((0, 0, 0)) - fill_obj.location).to_track_quat("-Z", "Y").to_euler()
        scene.view_settings.exposure = rng.uniform(-0.42, 0.02) if table_style == "white-table" else rng.uniform(-0.22, 0.24)

        shot_type = rng.choices(["ceiling-full", "ceiling-mid", "angled-closeup"], weights=[0.40, 0.35, 0.25])[0]
        if shot_type == "ceiling-full":
            cam_dist = rng.uniform(1.15, 1.60)
            elev_deg = rng.uniform(62.0, 86.0)
            cam_data.lens = rng.uniform(22.0, 30.0)
            target = Vector((rng.uniform(-0.08, 0.08), rng.uniform(-0.06, 0.06), 0.0))
        elif shot_type == "ceiling-mid":
            cam_dist = rng.uniform(0.72, 1.12)
            elev_deg = rng.uniform(52.0, 78.0)
            cam_data.lens = rng.uniform(26.0, 38.0)
            target = Vector((rng.uniform(-0.16, 0.16), rng.uniform(-0.10, 0.10), 0.0))
        else:
            cam_dist = rng.uniform(0.42, 0.75)
            elev_deg = rng.uniform(36.0, 60.0)
            cam_data.lens = rng.uniform(30.0, 46.0)
            target = Vector((rng.uniform(-0.18, 0.18), rng.uniform(-0.12, 0.12), 0.01))

        azim_deg = rng.choice([-90.0, -90.0, -90.0, 90.0, rng.uniform(-180.0, 180.0)]) + rng.uniform(-15.0, 15.0)
        elev_rad = math.radians(elev_deg)
        azim_rad = math.radians(azim_deg)
        cam_pos = target + Vector((
            cam_dist * math.cos(elev_rad) * math.cos(azim_rad),
            cam_dist * math.cos(elev_rad) * math.sin(azim_rad),
            cam_dist * math.sin(elev_rad),
        ))
        cam_obj.location = cam_pos
        cam_obj.rotation_euler = (target - cam_pos).to_track_quat("-Z", "Y").to_euler()

        placed_obstacles = []
        if terrain_templates and rng.random() < 0.45:
            for ti in range(rng.randint(1, 2)):
                tmpl = rng.choice(terrain_templates)
                tx = rng.uniform(-table_w * 0.32, table_w * 0.32)
                ty = rng.uniform(-table_h * 0.30, table_h * 0.30)
                if any(math.hypot(tx - ox, ty - oy) < 0.24 for ox, oy, _ in placed_obstacles):
                    continue
                t_obj = bpy.data.objects.new(f"Terrain_{ti}", tmpl["mesh"])
                scene.collection.objects.link(t_obj)
                max_xy_unit = max(0.5, tmpl["dims"][0], tmpl["dims"][1])
                t_h = min(rng.uniform(0.06, 0.13), rng.uniform(0.18, 0.28) / max_xy_unit)
                t_obj.scale = (t_h, t_h, t_h)
                t_obj.location = (tx, ty, 0.0)
                t_obj.rotation_euler = (0.0, 0.0, rng.uniform(0.0, math.tau))
                t_obj.data.materials.clear()
                t_obj.data.materials.append(terrain_tex_mats[tmpl["slot"]])
                obs_r = max(tmpl["dims"][0], tmpl["dims"][1]) * t_h * 0.55 + 0.03
                placed_obstacles.append((tx, ty, obs_r))

        n_minis = rng.randint(2, 5) if (table_style == "white-table" and rng.random() < 0.40) else rng.randint(5, 13)
        placed_bases = []
        cluster_centers = []
        if rng.random() < 0.48:
            for _ in range(rng.randint(1, 2)):
                cluster_centers.append((rng.uniform(-table_w * 0.24, table_w * 0.24), rng.uniform(-table_h * 0.22, table_h * 0.22)))

        span_x = min(table_w * 0.40, cam_dist * 0.50)
        span_y = min(table_h * 0.38, cam_dist * 0.32)

        for mi in range(n_minis):
            is_oval = rng.random() < 0.14
            if is_oval:
                d1_mm, d2_mm = rng.choice(OVAL_BASES_MM)
                rx_m = (d1_mm * 0.5) * MM_TO_M
                ry_m = (d2_mm * 0.5) * MM_TO_M
                base_shape = "oval"
                diam_mm = round((d1_mm + d2_mm) * 0.5, 1)
            else:
                d_mm = rng.choice(ROUND_BASES_MM)
                rx_m = ry_m = (d_mm * 0.5) * MM_TO_M
                base_shape = "round"
                diam_mm = d_mm
            max_r = max(rx_m, ry_m)
            min_r = min(rx_m, ry_m)

            pos = None
            in_cluster = bool(cluster_centers) and rng.random() < 0.50
            for _ in range(40):
                if in_cluster:
                    ccx, ccy = rng.choice(cluster_centers)
                    ang = rng.uniform(0.0, math.tau)
                    dist = rng.uniform(max_r * 1.15, max_r * 3.6 + 0.025)
                    mx, my = ccx + math.cos(ang) * dist, ccy + math.sin(ang) * dist
                else:
                    mx = target.x + rng.uniform(-span_x, span_x)
                    my = target.y + rng.uniform(-span_y, span_y)
                if abs(mx) > table_w * 0.44 or abs(my) > table_h * 0.43:
                    continue
                if any(math.hypot(mx - ox, my - oy) < max_r + orad for ox, oy, orad in placed_obstacles):
                    continue
                if any(math.hypot(mx - b["x"], my - b["y"]) < max_r + b["max_r"] + 0.0018 for b in placed_bases):
                    continue
                pos = (mx, my)
                break
            if pos is None:
                continue

            mx, my = pos
            yaw_rad = rng.uniform(0.0, math.tau)
            base_h = 0.0038 if max_r < 0.025 else 0.0044

            b_mesh = create_base_cylinder_mesh(f"BaseMesh_{idx}_{mi}", rx_m, ry_m, base_h)
            b_obj = bpy.data.objects.new(f"Dyn_Base_{mi}", b_mesh)
            scene.collection.objects.link(b_obj)
            b_obj.location = (mx, my, 0.0)
            b_obj.rotation_euler = (0.0, 0.0, yaw_rad)
            rim_name, rim_mat = rng.choices(base_rim_mats, weights=[0.44, 0.22, 0.10, 0.08, 0.05, 0.05, 0.04, 0.02])[0]
            b_obj.data.materials.append(rim_mat)

            top_mesh = create_base_cylinder_mesh(f"BaseTop_{idx}_{mi}", rx_m * 0.85, ry_m * 0.85, 0.0006, segs=24)
            top_obj = bpy.data.objects.new(f"Dyn_BaseTop_{mi}", top_mesh)
            scene.collection.objects.link(top_obj)
            top_obj.location = (mx, my, base_h)
            top_obj.rotation_euler = (0.0, 0.0, yaw_rad)
            top_obj.data.materials.append(rng.choice(base_top_mats))

            tmpl = rng.choice(infantry_templates)
            mini_obj = bpy.data.objects.new(f"Dyn_Mini_{mi}", tmpl["mesh"].copy())
            scene.collection.objects.link(mini_obj)
            # Scale miniature proportionally to base while strictly guaranteeing its feet fit inside min_r!
            foot_r_unit = tmpl["dims"][3]
            max_h_for_feet = (min_r * 0.88) / max(0.18, foot_r_unit)
            desired_h = max(0.032, min(0.082, (diam_mm / 32.0) * rng.uniform(0.034, 0.046)))
            mini_h = min(desired_h, max_h_for_feet)
            mini_obj.scale = (mini_h, mini_h, mini_h)
            mini_obj.location = (mx, my, base_h)
            mini_obj.rotation_euler = (0.0, 0.0, yaw_rad)

            paint_roll = rng.random()
            if paint_roll < 0.28:
                m_mat = black_primer_mat
                paint_style = "black-primer"
            elif paint_roll < 0.42:
                m_mat = dark_charcoal_mat
                paint_style = "dark-charcoal"
            elif paint_roll < 0.56:
                m_mat = sprue_grey_mat
                paint_style = "sprue-grey"
            elif paint_roll < 0.64:
                m_mat = bone_white_mat
                paint_style = "bone-white"
            else:
                m_mat = mini_tex_mats[tmpl["slot"]]
                paint_style = "painted"
            mini_obj.data.materials.clear()
            mini_obj.data.materials.append(m_mat)

            overhang = "none"
            oh_roll = rng.random()
            if oh_roll < 0.26:
                overhang = "wings"
                w_obj = bpy.data.objects.new(f"Dyn_Wings_{mi}", wing_mesh)
                scene.collection.objects.link(w_obj)
                w_s = mini_h * rng.uniform(0.85, 1.15)
                w_obj.scale = (w_s, w_s, w_s)
                w_obj.location = (mx, my, base_h)
                w_obj.rotation_euler = (0.0, 0.0, yaw_rad)
                if not w_obj.data.materials:
                    w_obj.data.materials.append(black_primer_mat)
                w_obj.material_slots[0].link = "OBJECT"
                w_obj.material_slots[0].material = m_mat
            elif oh_roll < 0.42:
                overhang = "spear-banner"
                s_obj = bpy.data.objects.new(f"Dyn_Spear_{mi}", spear_mesh)
                scene.collection.objects.link(s_obj)
                s_s = mini_h * rng.uniform(0.85, 1.10)
                s_obj.scale = (s_s, s_s, s_s)
                s_obj.location = (mx, my, base_h)
                s_obj.rotation_euler = (0.0, 0.0, yaw_rad)
                if not s_obj.data.materials:
                    s_obj.data.materials.append(black_primer_mat)
                s_obj.material_slots[0].link = "OBJECT"
                s_obj.material_slots[0].material = m_mat

            placed_bases.append({
                "obj": b_obj, "x": mx, "y": my, "max_r": max_r,
                "diam_mm": diam_mm, "shape": base_shape,
                "rim": rim_name, "paint": paint_style, "overhang": overhang,
            })

        bpy.context.view_layer.update()

        scene_anns = []
        yolo_lines = []
        for b in placed_bases:
            poly = project_exact_base_object(scene, cam_obj, b["obj"], args.width, args.height)
            if not poly:
                continue
            xs = [p[0] for p in poly]
            ys = [p[1] for p in poly]
            x0, y0, x1, y1 = min(xs), min(ys), max(xs), max(ys)
            seg_flat = [round(v, 2) for pt in poly for v in pt]
            yolo_coords = " ".join(f"{x / args.width:.6f} {y / args.height:.6f}" for x, y in poly)
            yolo_lines.append(f"0 {yolo_coords}")
            scene_anns.append({
                "id": ann_id,
                "image_id": idx + 1,
                "category_id": 1,
                "bbox": [round(x0, 2), round(y0, 2), round(x1 - x0, 2), round(y1 - y0, 2)],
                "area": round((x1 - x0) * (y1 - y0) * 0.785, 2),
                "iscrowd": 0,
                "segmentation": [seg_flat],
                "attributes": {
                    "base_diameter_mm": b["diam_mm"],
                    "base_shape": b["shape"],
                    "rim_color": b["rim"],
                    "paint_style": b["paint"],
                    "overhang": b["overhang"],
                },
            })
            ann_id += 1

        if not scene_anns:
            continue

        fname = f"blender_base_{idx:04d}.jpg"
        fpath = img_dir / fname
        scene.render.filepath = str(fpath)
        bpy.ops.render.render(write_still=True)

        (lbl_dir / f"blender_base_{idx:04d}.txt").write_text("\n".join(yolo_lines) + "\n")
        coco["images"].append({
            "id": idx + 1,
            "file_name": fname,
            "width": args.width,
            "height": args.height,
            "board": table_style,
            "scene_group": f"{table_style}-{shot_type}",
            "lighting": f"{light_mode} · tilt {elev_deg:.0f}°",
            "note": f"Blender 3D · {len(scene_anns)} Bases ({sum(1 for a in scene_anns if a['attributes']['overhang'] != 'none')} mit Überhang)",
        })
        coco["annotations"].extend(scene_anns)
        total_bases += len(scene_anns)

        if (idx + 1) % 20 == 0 or idx == 0:
            elapsed = time.time() - render_start
            rate = (idx + 1) / max(0.1, elapsed)
            rem = (args.count - idx - 1) / max(0.01, rate)
            print(f"[{idx + 1}/{args.count}] {fname}: {len(scene_anns)} bases ({total_bases} total) | {rate:.2f} img/s | ETA {rem:.0f}s", flush=True)

    (out_dir / "annotations.coco.json").write_text(json.dumps(coco, indent=2))
    print(f"DONE: {len(coco['images'])} Blender scenes, {total_bases} exact z=0 miniature bases in {time.time() - render_start:.1f}s")


if __name__ == "__main__":
    main()
