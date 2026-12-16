#!/usr/bin/env python3
"""
TableTop Beamer — Photorealistic Blender 4.2 Synthetic-Rig Test & Benchmark Renderer.

Renders physically realistic living-room / gaming-room wargame setups with:
  - Real hardwood parquet / slate tile / woven carpet room floors (zero wavy zebra stripes!)
  - Beveled solid wood dining tables & real 4K Warhammer 40k battlemat textures
  - Real high-poly Tabletop Simulator Warhammer 40k 3D terrain meshes (Gothic Arched L-Ruins,
    Imperial Armored Bunker, Rubble Ruins, 3D Sculpted Craters — ZERO procedural cubes!)
  - Real high-poly Tabletop Simulator Warhammer 40k tanks & miniatures (Ultramarines Kratos,
    Saber Strike, Whirlwind, Basilisk, Deimos Predator, Sicaran Punisher, Space Wolves Terminators,
    World Eaters & Deredeo Dreadnoughts, Traitor Guardsmen, Chaos Marines — ZERO box tanks!)
  - Physically accurate spotlight gobo projector casting binary-coded 9x7 calibration dots
    with true 3D tabletop-vs-floor parallax
  - Exact 3D-mesh-derived ground_truth.json footprints, corners, poses & miniature facings

Usage:
  /home/claw/blender-4.2/blender --background --python scripts/blender_benchmark_render.py -- \
    --assets /path/to/assets/manifest.json \
    --assets-v2 /path/to/assets_v2/manifest_v2.json \
    --out /path/to/renders \
    --width 1440 --height 810 --samples 28
"""

import argparse
import json
import math
import sys
import time
from pathlib import Path

import bmesh
import bpy
from bpy_extras.object_utils import world_to_camera_view
from mathutils import Euler, Matrix, Vector

INCH_TO_M = 0.0254
DOT_COLS = 9
DOT_ROWS = 7
DOT_BITS = 6
PROJECTOR_DOTS = [
    {"id": idx + 1, "x": (idx % DOT_COLS + 0.5) / DOT_COLS, "y": (idx // DOT_COLS + 0.5) / DOT_ROWS}
    for idx in range(DOT_COLS * DOT_ROWS)
]


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    p = argparse.ArgumentParser()
    p.add_argument("--assets", required=True, help="Path to original assets/manifest.json")
    p.add_argument("--assets-v2", required=True, help="Path to high-poly assets_v2/manifest_v2.json")
    p.add_argument("--out", required=True, help="Output directory for rendered scenarios")
    p.add_argument("--width", type=int, default=1440)
    p.add_argument("--height", type=int, default=810)
    p.add_argument("--samples", type=int, default=28)
    p.add_argument("--scenarios", default="all", help="Comma-separated scenario IDs or 'all'")
    return p.parse_args(argv)


def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def configure_cycles(scene, width, height, samples):
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = samples
    scene.cycles.use_denoising = True
    scene.cycles.denoising_input_passes = "RGB_ALBEDO_NORMAL"
    scene.cycles.max_bounces = 6
    scene.cycles.diffuse_bounces = 3
    scene.cycles.glossy_bounces = 3
    scene.cycles.transparent_max_bounces = 4
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    # Natural photorealistic filmic / AgX tone mapping
    try:
        scene.view_settings.view_transform = "AgX"
        scene.view_settings.look = "AgX - Medium High Contrast"
    except Exception:
        scene.view_settings.view_transform = "Filmic"
    scene.view_settings.exposure = 0.05


# ---------------------------------------------------------------------------
# Photorealistic Materials (Hardwood Parquet, Slate Tile, Carpet, Battlemat)
# ---------------------------------------------------------------------------

def make_wood_plank_material(name, col_a, col_b, mortar_col=None,
                             scale=4.5, roughness=0.44, bump_strength=0.08, rot_z=0.0):
    """Photorealistic staggered hardwood plank floor or solid oak/walnut dining table."""
    if mortar_col is None:
        mortar_col = tuple(max(0.015, c * 0.42) for c in col_b)
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nodes = nt.nodes
    links = nt.links
    bsdf = nodes["Principled BSDF"]

    tex_coord = nodes.new("ShaderNodeTexCoord")
    mapping = nodes.new("ShaderNodeMapping")
    mapping.inputs["Rotation"].default_value = (0.0, 0.0, rot_z)
    links.new(tex_coord.outputs["Object"], mapping.inputs["Vector"])

    # Staggered wood planks via Brick texture (soft subtle natural seams, NOT heavy black CAD lines)
    brick = nodes.new("ShaderNodeTexBrick")
    brick.offset = 0.5
    brick.inputs["Scale"].default_value = scale
    brick.inputs["Brick Width"].default_value = 1.65
    brick.inputs["Row Height"].default_value = 0.24
    brick.inputs["Mortar Size"].default_value = 0.0045
    brick.inputs["Mortar Smooth"].default_value = 0.65
    brick.inputs["Bias"].default_value = 0.0
    brick.inputs["Color1"].default_value = (*col_a, 1.0)
    brick.inputs["Color2"].default_value = (*col_b, 1.0)
    brick.inputs["Mortar"].default_value = (*mortar_col, 1.0)
    links.new(mapping.outputs["Vector"], brick.inputs["Vector"])

    # Fine elongated wood-fiber grain along plank length (organic wood fibers, ZERO zebra stripes!)
    grain_map = nodes.new("ShaderNodeMapping")
    grain_map.inputs["Scale"].default_value = (1.4, 15.0, 1.4)
    links.new(mapping.outputs["Vector"], grain_map.inputs["Vector"])

    noise = nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = 14.0
    noise.inputs["Detail"].default_value = 11.0
    noise.inputs["Roughness"].default_value = 0.68
    noise.inputs["Distortion"].default_value = 0.45
    links.new(grain_map.outputs["Vector"], noise.inputs["Vector"])

    # Blend subtle organic wood grain over planks
    grain_col = nodes.new("ShaderNodeMix")
    grain_col.data_type = "RGBA"
    grain_col.blend_type = "MULTIPLY"
    grain_col.inputs["Factor"].default_value = 0.28
    links.new(brick.outputs["Color"], grain_col.inputs[6])
    links.new(noise.outputs["Fac"], grain_col.inputs[7])
    links.new(grain_col.outputs[2], bsdf.inputs["Base Color"])

    # Subtle roughness variation across wood fibers
    rough_map = nodes.new("ShaderNodeMapRange")
    rough_map.inputs["To Min"].default_value = max(0.18, roughness - 0.10)
    rough_map.inputs["To Max"].default_value = min(0.92, roughness + 0.12)
    links.new(noise.outputs["Fac"], rough_map.inputs["Value"])
    links.new(rough_map.outputs["Result"], bsdf.inputs["Roughness"])

    # Subtle bump from plank seams + micro-grain
    bump_mix = nodes.new("ShaderNodeMath")
    bump_mix.operation = "ADD"
    links.new(brick.outputs["Fac"], bump_mix.inputs[0])
    links.new(noise.outputs["Fac"], bump_mix.inputs[1])

    bump = nodes.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = bump_strength
    bump.inputs["Distance"].default_value = 0.004
    links.new(bump_mix.outputs["Value"], bump.inputs["Height"])
    links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])
    return mat


def make_woven_carpet_or_felt_material(name, col_a, col_b, roughness=0.88, scale=85.0, bump_strength=0.10):
    """Realistic fine woven carpet, neoprene gaming mat, or billiard felt."""
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nodes = nt.nodes
    links = nt.links
    bsdf = nodes["Principled BSDF"]
    bsdf.inputs["Roughness"].default_value = roughness

    tex_coord = nodes.new("ShaderNodeTexCoord")
    noise_fine = nodes.new("ShaderNodeTexNoise")
    noise_fine.inputs["Scale"].default_value = scale
    noise_fine.inputs["Detail"].default_value = 12.0
    noise_fine.inputs["Roughness"].default_value = 0.72
    links.new(tex_coord.outputs["Object"], noise_fine.inputs["Vector"])

    noise_macro = nodes.new("ShaderNodeTexNoise")
    noise_macro.inputs["Scale"].default_value = 6.5
    noise_macro.inputs["Detail"].default_value = 5.0
    links.new(tex_coord.outputs["Object"], noise_macro.inputs["Vector"])

    mix_fac = nodes.new("ShaderNodeMath")
    mix_fac.operation = "MULTIPLY"
    links.new(noise_fine.outputs["Fac"], mix_fac.inputs[0])
    links.new(noise_macro.outputs["Fac"], mix_fac.inputs[1])

    mix = nodes.new("ShaderNodeMix")
    mix.data_type = "RGBA"
    mix.inputs[6].default_value = (*col_a, 1.0)
    mix.inputs[7].default_value = (*col_b, 1.0)
    links.new(mix_fac.outputs["Value"], mix.inputs["Factor"])
    links.new(mix.outputs[2], bsdf.inputs["Base Color"])

    bump = nodes.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = bump_strength
    bump.inputs["Distance"].default_value = 0.002
    links.new(noise_fine.outputs["Fac"], bump.inputs["Height"])
    links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])
    return mat


def make_desert_wasteland_mat(name):
    """Photorealistic cracked arid sand/wasteland tabletop battlemat."""
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nodes = nt.nodes
    links = nt.links
    bsdf = nodes["Principled BSDF"]
    bsdf.inputs["Roughness"].default_value = 0.90

    tc = nodes.new("ShaderNodeTexCoord")
    noise1 = nodes.new("ShaderNodeTexNoise")
    noise1.inputs["Scale"].default_value = 9.0
    noise1.inputs["Detail"].default_value = 10.0
    noise1.inputs["Roughness"].default_value = 0.68
    links.new(tc.outputs["Object"], noise1.inputs["Vector"])

    vor = nodes.new("ShaderNodeTexVoronoi")
    vor.feature = "DISTANCE_TO_EDGE"
    vor.inputs["Scale"].default_value = 14.0
    links.new(tc.outputs["Object"], vor.inputs["Vector"])

    ramp = nodes.new("ShaderNodeValToRGB")
    ramp.color_ramp.elements[0].position = 0.0
    ramp.color_ramp.elements[0].color = (0.28, 0.21, 0.13, 1.0)
    ramp.color_ramp.elements[1].position = 0.07
    ramp.color_ramp.elements[1].color = (0.48, 0.39, 0.27, 1.0)
    links.new(vor.outputs["Distance"], ramp.inputs["Fac"])

    mix = nodes.new("ShaderNodeMix")
    mix.data_type = "RGBA"
    mix.inputs["Factor"].default_value = 0.48
    links.new(ramp.outputs["Color"], mix.inputs[6])
    sand2 = nodes.new("ShaderNodeValToRGB")
    sand2.color_ramp.elements[0].color = (0.36, 0.28, 0.18, 1.0)
    sand2.color_ramp.elements[1].color = (0.55, 0.45, 0.31, 1.0)
    links.new(noise1.outputs["Fac"], sand2.inputs["Fac"])
    links.new(sand2.outputs["Color"], mix.inputs[7])
    links.new(mix.outputs[2], bsdf.inputs["Base Color"])

    bump = nodes.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = 0.14
    bump.inputs["Distance"].default_value = 0.003
    links.new(noise1.outputs["Fac"], bump.inputs["Height"])
    links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])
    return mat


def make_image_battlemat_material(name, img_path, roughness=0.86, brightness_scale=0.92):
    """Real 4K Warhammer 40k neoprene battlemat image mapped cleanly onto top UV face."""
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nodes = nt.nodes
    links = nt.links
    bsdf = nodes["Principled BSDF"]
    bsdf.inputs["Roughness"].default_value = roughness

    tc = nodes.new("ShaderNodeTexCoord")
    tex = nodes.new("ShaderNodeTexImage")
    tex.image = bpy.data.images.load(str(img_path), check_existing=True)
    tex.extension = "EXTEND"
    links.new(tc.outputs["UV"], tex.inputs["Vector"])

    # Slight brightness calibration so real dark neoprene mat prints look realistic under ceiling lamps
    bc = nodes.new("ShaderNodeBrightContrast")
    bc.inputs["Bright"].default_value = brightness_scale - 1.0
    bc.inputs["Contrast"].default_value = 0.04
    links.new(tex.outputs["Color"], bc.inputs["Color"])
    links.new(bc.outputs["Color"], bsdf.inputs["Base Color"])

    # Subtle fabric weave micro-bump
    noise = nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = 120.0
    noise.inputs["Detail"].default_value = 6.0
    links.new(tc.outputs["Object"], noise.inputs["Vector"])
    bump = nodes.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = 0.05
    bump.inputs["Distance"].default_value = 0.001
    links.new(noise.outputs["Fac"], bump.inputs["Height"])
    links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])
    return mat


def make_textured_model_material(name, texture_path, tint_rgb=None, tint_strength=0.0, roughness=0.58, bump_strength=0.12):
    """Real diffuse-textured Warhammer mesh shader with micro-bump derived from texture luminance."""
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nodes = nt.nodes
    links = nt.links
    bsdf = nodes["Principled BSDF"]
    bsdf.inputs["Roughness"].default_value = roughness

    tex = nodes.new("ShaderNodeTexImage")
    tex.image = bpy.data.images.load(str(texture_path), check_existing=True)

    if tint_rgb is not None and tint_strength > 0.0:
        # MULTIPLY preserves weathered metallic grime, rivets, washes & panel lines (zero pastel washout!)
        mix = nodes.new("ShaderNodeMix")
        mix.data_type = "RGBA"
        mix.blend_type = "MULTIPLY"
        mix.inputs["Factor"].default_value = tint_strength
        links.new(tex.outputs["Color"], mix.inputs[6])
        mix.inputs[7].default_value = (*tint_rgb, 1.0)
        links.new(mix.outputs[2], bsdf.inputs["Base Color"])
    else:
        links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])

    if bump_strength > 0.0:
        bump = nodes.new("ShaderNodeBump")
        bump.inputs["Strength"].default_value = bump_strength
        bump.inputs["Distance"].default_value = 0.002
        links.new(tex.outputs["Color"], bump.inputs["Height"])
        links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])
    return mat


def make_solid_plastic_material(name, rgb, rgb2=None, roughness=0.46):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nodes = nt.nodes
    links = nt.links
    bsdf = nodes["Principled BSDF"]
    bsdf.inputs["Roughness"].default_value = roughness
    if rgb2 is None:
        bsdf.inputs["Base Color"].default_value = (*rgb, 1.0)
    else:
        noise = nodes.new("ShaderNodeTexNoise")
        noise.inputs["Scale"].default_value = 35.0
        noise.inputs["Detail"].default_value = 6.0
        mix = nodes.new("ShaderNodeMix")
        mix.data_type = "RGBA"
        mix.inputs[6].default_value = (*rgb, 1.0)
        mix.inputs[7].default_value = (*rgb2, 1.0)
        links.new(noise.outputs["Fac"], mix.inputs["Factor"])
        links.new(mix.outputs[2], bsdf.inputs["Base Color"])
    return mat


# ---------------------------------------------------------------------------
# Photorealistic Room, Lights & Beveled Tables
# ---------------------------------------------------------------------------

def add_room(floor_style, floor_rgb, floor_rgb2, wall_rgb=(0.06, 0.065, 0.08)):
    """Real living-room floor 75cm below tabletop (Z = -0.75m) with parquet planks or woven carpet."""
    bpy.ops.mesh.primitive_plane_add(size=7.0, location=(0.0, 0.0, -0.75))
    floor = bpy.context.active_object
    floor.name = "RoomFloor"
    if floor_style == "parquet":
        mat = make_wood_plank_material("FloorParquet", floor_rgb, floor_rgb2, scale=3.2, roughness=0.46, bump_strength=0.07)
    elif floor_style == "tile":
        mat = make_wood_plank_material("FloorTile", floor_rgb, floor_rgb2, mortar_col=(0.08, 0.08, 0.09), scale=2.6, roughness=0.52, bump_strength=0.06)
        # Square tiles instead of long planks
        for n in mat.node_tree.nodes:
            if n.type == "TEX_BRICK":
                n.inputs["Brick Width"].default_value = 0.55
                n.inputs["Row Height"].default_value = 0.55
                n.offset = 0.0
    else:
        mat = make_woven_carpet_or_felt_material("FloorCarpet", floor_rgb, floor_rgb2, roughness=0.92, scale=95.0, bump_strength=0.14)
    floor.data.materials.append(mat)

    world = bpy.data.worlds.new("RoomWorld")
    bpy.context.scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    if bg:
        bg.inputs["Color"].default_value = (*wall_rgb, 1.0)
        bg.inputs["Strength"].default_value = 0.30


def add_room_lights(overhead_energy=145.0, side_energy=55.0, harsh_shadows=False):
    if harsh_shadows:
        bpy.ops.object.light_add(type="SPOT", location=(1.25, -0.85, 1.85))
        main_l = bpy.context.active_object
        main_l.name = "RoomMainLight"
        main_l.data.energy = overhead_energy * 3.6
        main_l.data.spot_size = math.radians(88.0)
        main_l.data.spot_blend = 0.22
        main_l.data.shadow_soft_size = 0.055
        main_l.data.color = (1.0, 0.94, 0.85)
    else:
        bpy.ops.object.light_add(type="AREA", location=(0.45, -0.35, 2.35))
        main_l = bpy.context.active_object
        main_l.name = "RoomMainLight"
        main_l.data.energy = overhead_energy
        main_l.data.size = 0.72
        main_l.data.color = (1.0, 0.96, 0.91)
    main_l.rotation_euler = (Vector((0.0, 0.0, 0.0)) - main_l.location).to_track_quat("-Z", "Y").to_euler()

    bpy.ops.object.light_add(type="AREA", location=(-0.85, 0.65, 2.05))
    fill_l = bpy.context.active_object
    fill_l.name = "RoomFillLight"
    fill_l.data.energy = side_energy * (0.48 if harsh_shadows else 1.0)
    fill_l.data.size = 1.1
    fill_l.data.color = (0.86, 0.92, 1.0)
    fill_l.rotation_euler = (Vector((0.0, 0.0, 0.0)) - fill_l.location).to_track_quat("-Z", "Y").to_euler()
    return [main_l, fill_l]


def add_realistic_table(spec, mat_files):
    """Build a realistic beveled tabletop (top face at exact Z = 0.0) with wooden apron & legs."""
    shape = spec["shape"]
    w_m = spec["width_in"] * INCH_TO_M
    h_m = spec["height_in"] * INCH_TO_M
    rot_deg = spec.get("rot_deg", 0.0)
    thickness = 0.036

    if shape == "rectangle":
        # Clean UV-mapped beveled wooden tabletop box so battlemat images map 1:1 to top face!
        mesh = bpy.data.meshes.new("TableTopMesh")
        bm = bmesh.new()
        bmesh.ops.create_cube(bm, size=1.0)
        bmesh.ops.scale(bm, vec=(w_m, h_m, thickness), verts=bm.verts)
        bmesh.ops.translate(bm, vec=(0.0, 0.0, -thickness * 0.5), verts=bm.verts)
        uv_layer = bm.loops.layers.uv.new("UVMap")
        for f in bm.faces:
            for loop in f.loops:
                u = loop.vert.co.x / w_m + 0.5
                v = loop.vert.co.y / h_m + 0.5
                loop[uv_layer].uv = (u, v)
        bm.to_mesh(mesh)
        bm.free()
        tbl = bpy.data.objects.new("TableTop", mesh)
        bpy.context.scene.collection.objects.link(tbl)
        # Subtle beveled edge modifier for realistic wood highlight
        bev = tbl.modifiers.new("EdgeBevel", "BEVEL")
        bev.width = 0.004
        bev.segments = 2
    else:
        bpy.ops.mesh.primitive_cylinder_add(vertices=72, radius=0.5, depth=thickness, location=(0.0, 0.0, -thickness / 2.0))
        tbl = bpy.context.active_object
        tbl.name = "TableTop"
        tbl.scale = (w_m, h_m, 1.0)
        bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
        # Clean top-down planar UV projection for round/oval mats
        bm = bmesh.new()
        bm.from_mesh(tbl.data)
        uv_layer = bm.loops.layers.uv.verify()
        for f in bm.faces:
            for loop in f.loops:
                loop[uv_layer].uv = (loop.vert.co.x / w_m + 0.5, loop.vert.co.y / h_m + 0.5)
        bm.to_mesh(tbl.data)
        bm.free()

    tbl.rotation_euler = Euler((0.0, 0.0, math.radians(rot_deg)), "XYZ")

    # Select photorealistic tabletop material
    tstyle = spec.get("table_style", "felt")
    if tstyle == "wood":
        mat = make_wood_plank_material(
            "TableWoodMat", spec["table_rgb"], spec["table_rgb2"],
            scale=spec.get("table_scale", 2.8), roughness=spec.get("table_roughness", 0.42), bump_strength=0.06,
        )
    elif tstyle == "battlemat" and spec.get("battlemat_key") in mat_files:
        mat = make_image_battlemat_material(
            "TableBattlemat", mat_files[spec["battlemat_key"]],
            roughness=0.86, brightness_scale=spec.get("mat_brightness", 0.94),
        )
    elif tstyle == "desert":
        mat = make_desert_wasteland_mat("TableDesertMat")
    else:
        mat = make_woven_carpet_or_felt_material(
            "TableFeltMat", spec["table_rgb"], spec["table_rgb2"],
            roughness=spec.get("table_roughness", 0.88), scale=70.0, bump_strength=0.09,
        )
    tbl.data.materials.append(mat)
    # Give battlemat/felt/desert tables a realistic solid dark oak slab edge on vertical side faces!
    if tstyle != "wood":
        edge_mat = make_wood_plank_material("TableEdgeOak", (0.17, 0.11, 0.06), (0.12, 0.075, 0.04), scale=4.0, roughness=0.48)
        tbl.data.materials.append(edge_mat)
        for poly in tbl.data.polygons:
            if poly.normal.z < 0.5:
                poly.material_index = 1

    # Realistic recessed dark-wood apron & 4 legs underneath (visible at table edges in angled camera views!)
    rot_mat = Matrix.Rotation(math.radians(rot_deg), 4, "Z")
    wood_leg_mat = make_wood_plank_material("TableLegWood", (0.14, 0.09, 0.05), (0.10, 0.06, 0.035), scale=4.0, roughness=0.52)
    if shape == "rectangle":
        for sx in (-1, 1):
            for sy in (-1, 1):
                lpos = rot_mat @ Vector((sx * (w_m * 0.44), sy * (h_m * 0.43), -0.39))
                bpy.ops.mesh.primitive_cube_add(size=1.0, location=lpos)
                leg = bpy.context.active_object
                leg.scale = (0.055, 0.055, 0.72)
                leg.rotation_euler = Euler((0.0, 0.0, math.radians(rot_deg)), "XYZ")
                leg.data.materials.append(wood_leg_mat)
    else:
        bpy.ops.mesh.primitive_cylinder_add(vertices=24, radius=min(w_m, h_m) * 0.16, depth=0.71, location=(0.0, 0.0, -0.39))
        ped = bpy.context.active_object
        ped.data.materials.append(wood_leg_mat)

    def board_to_world(u, v, z=0.0):
        lx = (u - 0.5) * w_m
        ly = (0.5 - v) * h_m
        return rot_mat @ Vector((lx, ly, z))

    inv_rot = rot_mat.inverted()

    def world_to_board_uv(wpt):
        lp = inv_rot @ wpt
        u = lp.x / w_m + 0.5
        v = 0.5 - lp.y / h_m
        return (u, v)

    if shape == "rectangle":
        contour_world = [board_to_world(u, v) for (u, v) in [(0, 0), (1, 0), (1, 1), (0, 1)]]
    else:
        contour_world = [
            board_to_world(0.5 + 0.5 * math.cos(2 * math.pi * i / 64), 0.5 + 0.5 * math.sin(2 * math.pi * i / 64))
            for i in range(64)
        ]
    return tbl, board_to_world, world_to_board_uv, contour_world


# ---------------------------------------------------------------------------
# Camera & Physical Spotlight Gobo Projector
# ---------------------------------------------------------------------------

def setup_camera(name, pos, target=(0.0, 0.0, 0.0), lens_mm=24.0, sensor_w=36.0):
    cam_data = bpy.data.cameras.new(name)
    cam_data.lens = lens_mm
    cam_data.sensor_width = sensor_w
    cam_obj = bpy.data.objects.new(name, cam_data)
    bpy.context.scene.collection.objects.link(cam_obj)
    cam_obj.location = Vector(pos)
    cam_obj.rotation_euler = (Vector(target) - cam_obj.location).to_track_quat("-Z", "Y").to_euler()
    return cam_obj


def create_dot_pattern_image(name, points, width=1280, height=720, radius_px=11):
    img = bpy.data.images.new(name, width=width, height=height, alpha=False)
    buf = [0.0] * (width * height * 4)
    for i in range(3, len(buf), 4):
        buf[i] = 1.0
    r2 = radius_px * radius_px
    for pt in points:
        cx = int(round(pt["x"] * (width - 1)))
        cy = int(round((1.0 - pt["y"]) * (height - 1)))
        for y in range(max(0, cy - radius_px), min(height - 1, cy + radius_px) + 1):
            dy2 = (y - cy) * (y - cy)
            row_off = y * width * 4
            for x in range(max(0, cx - radius_px), min(width - 1, cx + radius_px) + 1):
                if (x - cx) * (x - cx) + dy2 <= r2:
                    off = row_off + x * 4
                    buf[off] = buf[off + 1] = buf[off + 2] = 1.0
    img.pixels.foreach_set(buf)
    img.pack()
    return img


def setup_projector_rig(pos, target=(0.0, 0.0, 0.0), lens_mm=22.0, proj_w=1280, proj_h=720, energy=3200.0):
    sensor_w = 36.0
    proj_cam = setup_camera("ProjectorVirtualCam", pos, target, lens_mm=lens_mm, sensor_w=sensor_w)
    aspect = proj_w / proj_h
    sensor_h = sensor_w / aspect
    fx = lens_mm / sensor_w
    fy = lens_mm / sensor_h

    light_data = bpy.data.lights.new("ProjectorGoboLight", type="SPOT")
    light_data.energy = energy
    light_data.shadow_soft_size = 0.004
    light_data.spot_size = math.radians(115.0)
    light_data.spot_blend = 0.0
    light_data.use_nodes = True

    nt = light_data.node_tree
    nodes = nt.nodes
    links = nt.links
    nodes.clear()

    out_node = nodes.new("ShaderNodeOutputLight")
    emit = nodes.new("ShaderNodeEmission")
    emit.inputs["Strength"].default_value = 1.0
    tex = nodes.new("ShaderNodeTexImage")
    tex.extension = "CLIP"
    tex.interpolation = "Closest"

    geom = nodes.new("ShaderNodeNewGeometry")
    vec_trans = nodes.new("ShaderNodeVectorTransform")
    vec_trans.vector_type = "NORMAL"
    vec_trans.convert_from = "WORLD"
    vec_trans.convert_to = "OBJECT"

    sep = nodes.new("ShaderNodeSeparateXYZ")
    neg_z = nodes.new("ShaderNodeMath"); neg_z.operation = "MULTIPLY"; neg_z.inputs[1].default_value = -1.0
    max_z = nodes.new("ShaderNodeMath"); max_z.operation = "MAXIMUM"; max_z.inputs[1].default_value = 0.001
    div_x = nodes.new("ShaderNodeMath"); div_x.operation = "DIVIDE"
    div_y = nodes.new("ShaderNodeMath"); div_y.operation = "DIVIDE"
    mul_x = nodes.new("ShaderNodeMath"); mul_x.operation = "MULTIPLY"; mul_x.inputs[1].default_value = fx
    mul_y = nodes.new("ShaderNodeMath"); mul_y.operation = "MULTIPLY"; mul_y.inputs[1].default_value = fy
    add_x = nodes.new("ShaderNodeMath"); add_x.operation = "ADD"; add_x.inputs[1].default_value = 0.5
    add_y = nodes.new("ShaderNodeMath"); add_y.operation = "ADD"; add_y.inputs[1].default_value = 0.5
    comb = nodes.new("ShaderNodeCombineXYZ")

    links.new(geom.outputs["Incoming"], vec_trans.inputs["Vector"])
    links.new(vec_trans.outputs["Vector"], sep.inputs["Vector"])
    links.new(sep.outputs["Z"], neg_z.inputs[0])
    links.new(neg_z.outputs["Value"], max_z.inputs[0])
    links.new(sep.outputs["X"], div_x.inputs[0]); links.new(max_z.outputs["Value"], div_x.inputs[1])
    links.new(sep.outputs["Y"], div_y.inputs[0]); links.new(max_z.outputs["Value"], div_y.inputs[1])
    links.new(div_x.outputs["Value"], mul_x.inputs[0]); links.new(mul_x.outputs["Value"], add_x.inputs[0])
    links.new(div_y.outputs["Value"], mul_y.inputs[0]); links.new(mul_y.outputs["Value"], add_y.inputs[0])
    links.new(add_x.outputs["Value"], comb.inputs["X"]); links.new(add_y.outputs["Value"], comb.inputs["Y"])
    links.new(comb.outputs["Vector"], tex.inputs["Vector"])
    links.new(tex.outputs["Color"], emit.inputs["Color"])
    links.new(emit.outputs["Emission"], out_node.inputs["Surface"])

    light_obj = bpy.data.objects.new("ProjectorGoboLight", light_data)
    bpy.context.scene.collection.objects.link(light_obj)
    light_obj.location = proj_cam.location.copy()
    light_obj.rotation_euler = proj_cam.rotation_euler.copy()
    return proj_cam, light_obj, tex


# ---------------------------------------------------------------------------
# Exact 2D Footprint Extraction from Real 3D Terrain Meshes (Concave-Aware!)
# ---------------------------------------------------------------------------

def convex_hull_2d(pts):
    pts = sorted(set((round(x, 5), round(y, 5)) for x, y in pts))
    if len(pts) < 3:
        return pts
    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
    lower = []
    for p in pts:
        while len(lower) >= 2 and cross(lower[-2], lower[-1], p) <= 0:
            lower.pop()
        lower.append(p)
    upper = []
    for p in reversed(pts):
        while len(upper) >= 2 and cross(upper[-2], upper[-1], p) <= 0:
            upper.pop()
        upper.append(p)
    return lower[:-1] + upper[:-1]


def extract_mesh_ground_footprint_norm(obj, world_to_board_uv, concave_grid=48):
    """Compute exact 2D board-normalized footprint polygon directly from a real 3D mesh's vertices!"""
    mw = obj.matrix_world
    uvs = []
    for v in obj.data.vertices:
        wpt = mw @ v.co
        u, vv = world_to_board_uv(wpt)
        uvs.append((u, vv))
    if len(uvs) < 3:
        return []

    us = [p[0] for p in uvs]
    vs = [p[1] for p in uvs]
    u0, u1 = min(us), max(us)
    v0, v1 = min(vs), max(vs)
    du = max(1e-5, u1 - u0)
    dv = max(1e-5, v1 - v0)

    # Rasterize mesh triangles onto a fine local grid so L-shaped gothic ruins preserve their exact L-shape!
    G = concave_grid
    grid = [[0] * (G + 2) for _ in range(G + 2)]
    for poly in obj.data.polygons:
        pts_uv = [world_to_board_uv(mw @ obj.data.vertices[vi].co) for vi in poly.vertices]
        p_us = [p[0] for p in pts_uv]
        p_vs = [p[1] for p in pts_uv]
        gx0 = max(1, min(G, int((min(p_us) - u0) / du * (G - 1)) + 1))
        gx1 = max(1, min(G, int((max(p_us) - u0) / du * (G - 1)) + 1))
        gy0 = max(1, min(G, int((min(p_vs) - v0) / dv * (G - 1)) + 1))
        gy1 = max(1, min(G, int((max(p_vs) - v0) / dv * (G - 1)) + 1))
        for gy in range(gy0, gy1 + 1):
            for gx in range(gx0, gx1 + 1):
                grid[gy][gx] = 1

    # 1-cell morphological closing to bridge thin doorway gaps inside a ruin footprint
    closed = [[0] * (G + 2) for _ in range(G + 2)]
    for y in range(1, G + 1):
        for x in range(1, G + 1):
            if any(grid[y + dy][x + dx] for dy in (-1, 0, 1) for dx in (-1, 0, 1)):
                closed[y][x] = 1
    eroded = [[0] * (G + 2) for _ in range(G + 2)]
    for y in range(1, G + 1):
        for x in range(1, G + 1):
            if all(closed[y + dy][x + dx] for dy in (-1, 0, 1) for dx in (-1, 0, 1)):
                eroded[y][x] = 1

    # Trace Moore-neighbor outer boundary of the real 3D footprint
    sx = sy = -1
    for y in range(1, G + 1):
        for x in range(1, G + 1):
            if eroded[y][x]:
                sx, sy = x, y
                break
        if sx >= 0:
            break
    if sx < 0:
        hull = convex_hull_2d(uvs)
        return [[round(max(0.0, min(1.0, x)), 5), round(max(0.0, min(1.0, y)), 5)] for x, y in hull]

    dx8 = [-1, -1, 0, 1, 1, 1, 0, -1]
    dy8 = [0, -1, -1, -1, 0, 1, 1, 1]
    boundary = [(sx, sy)]
    cx, cy, back = sx, sy, 0
    for _ in range(G * G * 2):
        moved = False
        for k in range(8):
            d = (back + k) % 8
            nx, ny = cx + dx8[d], cy + dy8[d]
            if eroded[ny][nx]:
                if nx == sx and ny == sy and len(boundary) > 3:
                    moved = False
                    break
                boundary.append((nx, ny))
                cx, cy = nx, ny
                back = (d + 5) % 8
                moved = True
                break
        if not moved:
            break

    # Subsample boundary cleanly to ~24-32 points
    step = max(1, len(boundary) // 28)
    pts = [
        [
            round(max(0.0, min(1.0, u0 + ((bx - 1) / (G - 1)) * du)), 5),
            round(max(0.0, min(1.0, v0 + ((by - 1) / (G - 1)) * dv)), 5),
        ]
        for bx, by in boundary[::step]
    ]
    return pts if len(pts) >= 3 else [[round(x, 5), round(y, 5)] for x, y in convex_hull_2d(uvs)]


# ---------------------------------------------------------------------------
# Real High-Poly Warhammer 40k Terrain, Tank & Miniature Importer
# ---------------------------------------------------------------------------

def import_real_tts_mesh(asset_entry, name, *, target_span_in, world_pos, facing_deg=0.0,
                         mesh_forward_offset_deg=0.0, table_rot_deg=0.0,
                         tint_rgb=None, tint_strength=0.0, roughness=0.58,
                         unpainted_grey=False, add_base=False, base_diameter_in=1.55,
                         rim_rgb=None, front_pip=False, target_height_in=None,
                         scale_axis="max_horiz"):
    """Import a real TTS Warhammer 40k .obj + 2K/4K diffuse texture onto the tabletop."""
    before = set(bpy.context.scene.objects)
    bpy.ops.wm.obj_import(filepath=asset_entry["obj"])
    imported = [o for o in bpy.context.scene.objects if o not in before and o.type == "MESH"]
    if not imported:
        return None, []

    bpy.ops.object.select_all(action="DESELECT")
    for o in imported:
        o.select_set(True)
    bpy.context.view_layer.objects.active = imported[0]
    if len(imported) > 1:
        bpy.ops.object.join()
    obj = bpy.context.active_object
    obj.name = name

    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    verts = [v.co for v in obj.data.vertices]
    xs, ys, zs = [v.x for v in verts], [v.y for v in verts], [v.z for v in verts]
    dx = max(1e-4, max(xs) - min(xs))
    dy = max(1e-4, max(ys) - min(ys))
    dz = max(1e-4, max(zs) - min(zs))
    cx = (min(xs) + max(xs)) * 0.5
    cy = (min(ys) + max(ys)) * 0.5
    min_z = min(zs)

    for v in obj.data.vertices:
        v.co.x -= cx
        v.co.y -= cy
        v.co.z -= min_z
    obj.data.update()

    if target_height_in is not None:
        scale = (target_height_in * INCH_TO_M) / dz
    elif scale_axis == "max_horiz":
        scale = (target_span_in * INCH_TO_M) / max(dx, dy)
    else:
        scale = (target_span_in * INCH_TO_M) / max(dx, dy, dz)

    obj.scale = (scale, scale, scale)
    if unpainted_grey:
        mat = make_solid_plastic_material(f"{name}_SprueGrey", (0.37, 0.38, 0.40), (0.31, 0.32, 0.34), roughness=0.44)
    else:
        mat = make_textured_model_material(
            f"{name}_Mat", asset_entry["texture"],
            tint_rgb=tint_rgb, tint_strength=tint_strength, roughness=roughness,
        )
    obj.data.materials.clear()
    obj.data.materials.append(mat)

    # Rotate cleanly around Z: board +Y is Blender -Y -> world_ang = table_rot_deg - facing_deg + mesh_forward_offset_deg
    world_ang = math.radians(table_rot_deg - facing_deg + mesh_forward_offset_deg)
    base_h = 0.0038 if add_base else 0.0
    obj.location = Vector((world_pos.x, world_pos.y, world_pos.z + base_h))
    obj.rotation_euler = Euler((0.0, 0.0, world_ang), "XYZ")
    bpy.context.view_layer.update()

    parts = [obj]
    if add_base:
        rad_m = (base_diameter_in * 0.5) * INCH_TO_M
        # Authentic two-tone Citadel wargaming base: team-colored outer bevel rim + dark textured gravel top!
        bpy.ops.mesh.primitive_cylinder_add(vertices=36, radius=rad_m, depth=base_h,
                                            location=(world_pos.x, world_pos.y, world_pos.z + base_h * 0.5))
        base = bpy.context.active_object
        base.name = f"{name}_Base"
        base.data.materials.append(
            make_solid_plastic_material(f"{name}_RimMat", rim_rgb or (0.07, 0.075, 0.085), roughness=0.52)
        )
        parts.append(base)

        # Dark textured wargaming gravel/slate top inset (leaves crisp 28% outer team rim ring visible!)
        bpy.ops.mesh.primitive_cylinder_add(vertices=32, radius=rad_m * 0.72, depth=0.0008,
                                            location=(world_pos.x, world_pos.y, world_pos.z + base_h + 0.0002))
        base_top = bpy.context.active_object
        base_top.name = f"{name}_BaseTop"
        base_top.data.materials.append(
            make_solid_plastic_material(f"{name}_BaseDirtMat", (0.085, 0.080, 0.072), (0.052, 0.048, 0.044), roughness=0.90)
        )
        parts.append(base_top)

        if front_pip:
            pip_ang = math.radians(table_rot_deg - facing_deg)
            pip_r = max(0.0038, rad_m * 0.21)
            px = world_pos.x + math.cos(pip_ang) * (rad_m * 0.84)
            py = world_pos.y + math.sin(pip_ang) * (rad_m * 0.84)
            bpy.ops.mesh.primitive_cylinder_add(vertices=18, radius=pip_r, depth=0.0018,
                                                location=(px, py, world_pos.z + base_h + 0.0007))
            pip = bpy.context.active_object
            pip.name = f"{name}_FrontPip"
            pip.data.materials.append(make_solid_plastic_material(f"{name}_PipMat", (0.98, 0.98, 0.99), roughness=0.30))
            parts.append(pip)

    actual_h_in = (dz * scale) / INCH_TO_M
    return obj, parts, actual_h_in


def project_to_cam_px(scene, cam_obj, world_pt, w, h):
    ndc = world_to_camera_view(scene, cam_obj, world_pt)
    return {"x": round(ndc.x * w, 2), "y": round((1.0 - ndc.y) * h, 2), "z": round(ndc.z, 4)}


def render_to_file(scene, filepath):
    scene.render.filepath = str(filepath)
    bpy.ops.render.render(write_still=True)


# ---------------------------------------------------------------------------
# 8 Realistic Scenarios (Photorealistic Living Rooms + Real 40k Meshes!)
# ---------------------------------------------------------------------------

SCENARIOS = [
    {
        "id": "rect_wood_angled",
        "shape": "rectangle",
        "expected_kind": "rectangle",
        "width_in": 44.0,
        "height_in": 30.0,
        "rot_deg": 0.0,
        "table_style": "wood",
        "table_rgb": (0.42, 0.27, 0.14),
        "table_rgb2": (0.31, 0.19, 0.095),
        "table_roughness": 0.40,
        "floor_style": "carpet",
        "floor_rgb": (0.065, 0.072, 0.085),
        "floor_rgb2": (0.045, 0.052, 0.064),
        "cam_pos": (0.10, -0.38, 1.56),
        "cam_lens": 22.0,
        "proj_pos": (-0.08, 0.30, 1.66),
        "proj_lens": 22.0,
        "with_game": False,
    },
    {
        "id": "round_dining_mat",
        "shape": "circle",
        "expected_kind": "circle",
        "width_in": 42.0,
        "height_in": 42.0,
        "rot_deg": 0.0,
        "table_style": "felt",
        "table_rgb": (0.085, 0.11, 0.145),
        "table_rgb2": (0.06, 0.08, 0.105),
        "table_roughness": 0.88,
        "floor_style": "parquet",
        "floor_rgb": (0.46, 0.34, 0.21),
        "floor_rgb2": (0.36, 0.25, 0.14),
        "cam_pos": (-0.18, -0.46, 1.54),
        "cam_lens": 21.0,
        "proj_pos": (0.10, 0.28, 1.68),
        "proj_lens": 21.0,
        "with_game": False,
    },
    {
        "id": "oval_rotated_steep",
        "shape": "oval",
        "expected_kind": "oval",
        "width_in": 50.0,
        "height_in": 32.0,
        "rot_deg": 16.0,
        "table_style": "felt",
        "table_rgb": (0.09, 0.25, 0.145),
        "table_rgb2": (0.065, 0.19, 0.105),
        "table_roughness": 0.90,
        "floor_style": "parquet",
        "floor_rgb": (0.18, 0.12, 0.075),
        "floor_rgb2": (0.13, 0.085, 0.05),
        "cam_pos": (0.20, -0.52, 1.52),
        "cam_lens": 21.0,
        "proj_pos": (-0.12, 0.34, 1.66),
        "proj_lens": 21.0,
        "with_game": False,
    },
    {
        "id": "oversized_darkmat_lowcontrast",
        "shape": "rectangle",
        "expected_kind": "rectangle",
        "width_in": 64.0,
        "height_in": 46.0,
        "rot_deg": 0.0,
        "table_style": "felt",
        "table_rgb": (0.095, 0.105, 0.125),
        "table_rgb2": (0.075, 0.085, 0.10),
        "table_roughness": 0.86,
        "floor_style": "tile",
        "floor_rgb": (0.15, 0.155, 0.17),
        "floor_rgb2": (0.125, 0.13, 0.145),
        "cam_pos": (0.0, -0.36, 1.52),
        "cam_lens": 20.0,
        "proj_pos": (0.0, 0.22, 1.38),
        "proj_lens": 28.0,
        "with_game": False,
    },
    {
        "id": "wargame_ruins_melee_occlusion",
        "shape": "rectangle",
        "expected_kind": "rectangle",
        "width_in": 44.0,
        "height_in": 30.0,
        "rot_deg": 0.0,
        "table_style": "battlemat",
        "battlemat_key": "warzone",
        "mat_brightness": 0.92,
        "floor_style": "parquet",
        "floor_rgb": (0.44, 0.32, 0.20),
        "floor_rgb2": (0.34, 0.23, 0.135),
        "cam_pos": (0.06, -0.46, 1.52),
        "cam_lens": 22.0,
        "proj_pos": (-0.06, 0.34, 1.62),
        "proj_lens": 22.0,
        "with_game": "standard_ruins",
    },
    {
        "id": "round_table_full_battle",
        "shape": "circle",
        "expected_kind": "circle",
        "width_in": 42.0,
        "height_in": 42.0,
        "rot_deg": 0.0,
        "table_style": "felt",
        "table_rgb": (0.095, 0.135, 0.115),
        "table_rgb2": (0.072, 0.105, 0.088),
        "table_roughness": 0.88,
        "floor_style": "parquet",
        "floor_rgb": (0.48, 0.36, 0.24),
        "floor_rgb2": (0.38, 0.28, 0.175),
        "cam_pos": (-0.14, -0.48, 1.56),
        "cam_lens": 21.0,
        "proj_pos": (0.12, 0.30, 1.68),
        "proj_lens": 21.0,
        "with_game": "round_battle",
    },
    {
        "id": "melee_touching_harsh_shadows",
        "shape": "rectangle",
        "expected_kind": "rectangle",
        "width_in": 44.0,
        "height_in": 30.0,
        "rot_deg": 0.0,
        "table_style": "desert",
        "floor_style": "carpet",
        "floor_rgb": (0.085, 0.09, 0.10),
        "floor_rgb2": (0.062, 0.068, 0.078),
        "cam_pos": (-0.12, -0.60, 1.46),
        "cam_lens": 22.0,
        "proj_pos": (0.10, 0.38, 1.62),
        "proj_lens": 22.0,
        "harsh_shadows": True,
        "with_game": "touching_grey_rims",
    },
    {
        "id": "extreme_offaxis_bright_room",
        "shape": "rectangle",
        "expected_kind": "rectangle",
        "width_in": 48.0,
        "height_in": 34.0,
        "rot_deg": 9.0,
        "table_style": "wood",
        "table_rgb": (0.32, 0.21, 0.125),
        "table_rgb2": (0.23, 0.145, 0.085),
        "table_roughness": 0.42,
        "floor_style": "tile",
        "floor_rgb": (0.56, 0.54, 0.50),
        "floor_rgb2": (0.48, 0.46, 0.42),
        "cam_pos": (0.32, -0.50, 1.54),
        "cam_lens": 21.0,
        "proj_pos": (-0.40, 0.42, 1.56),
        "proj_lens": 21.0,
        "cal_light_scale": 1.0,
        "with_game": "rotated_armored",
    },
]


def render_scenario(spec, manifest_v1, manifest_v2, out_root, width, height, samples):
    t0 = time.time()
    sc_dir = Path(out_root) / spec["id"]
    sc_dir.mkdir(parents=True, exist_ok=True)

    # Index downloaded real 4K battlemats
    mat_files = {}
    for bm in manifest_v2.get("extra_battlemats", []) + manifest_v2.get("real_battlemats", []):
        if "2091" in bm.get("nickname", "") or "2091" in bm.get("source", ""):
            mat_files["warzone"] = bm["path"]
        elif "12438" in bm.get("nickname", "") or "12438" in bm.get("source", ""):
            mat_files["industrial"] = bm["path"]

    clear_scene()
    scene = bpy.context.scene
    configure_cycles(scene, width, height, samples)
    add_room(spec.get("floor_style", "parquet"), spec["floor_rgb"], spec["floor_rgb2"])
    room_lights = add_room_lights(overhead_energy=145.0, side_energy=55.0, harsh_shadows=bool(spec.get("harsh_shadows")))
    _, board_to_world, world_to_board_uv, contour_world = add_realistic_table(spec, mat_files)

    cam_obj = setup_camera("BoardCamera", spec["cam_pos"], lens_mm=spec["cam_lens"])
    scene.camera = cam_obj
    proj_w, proj_h = 1280, 720
    proj_cam, proj_light, proj_tex_node = setup_projector_rig(
        spec["proj_pos"], lens_mm=spec["proj_lens"], proj_w=proj_w, proj_h=proj_h, energy=3200.0
    )

    # 1. Unlit empty tabletop photo (full room light)
    proj_light.hide_render = True
    render_to_file(scene, sc_dir / "unlit_empty.png")

    # 2. Projector binary-coded dot calibration frames (consistent ambient lighting across dark/lit/bits!)
    cal_light_scale = float(spec.get("cal_light_scale", 0.35))
    for l in room_lights:
        l.data.energy *= cal_light_scale
    scene.cycles.samples = max(12, samples // 2)

    proj_light.hide_render = True
    render_to_file(scene, sc_dir / "proj_dark.png")

    proj_light.hide_render = False
    proj_tex_node.image = create_dot_pattern_image("DotsLit", PROJECTOR_DOTS, proj_w, proj_h, radius_px=11)
    render_to_file(scene, sc_dir / "proj_lit.png")

    for bit in range(DOT_BITS):
        pts = [d for d in PROJECTOR_DOTS if d["id"] & (1 << bit)]
        proj_tex_node.image = create_dot_pattern_image(f"DotsBit{bit}", pts, proj_w, proj_h, radius_px=11)
        render_to_file(scene, sc_dir / f"proj_bit_{bit}.png")

    # Restore full room lights for terrain & gameplay captures
    proj_light.hide_render = True
    scene.cycles.samples = samples
    for l in room_lights:
        l.data.energy /= cal_light_scale

    gt = {
        "scenarioId": spec["id"],
        "shape": spec["shape"],
        "expectedKind": spec["expected_kind"],
        "widthIn": spec["width_in"],
        "heightIn": spec["height_in"],
        "aspectRatio": round(spec["width_in"] / spec["height_in"], 4),
        "rotDeg": spec["rot_deg"],
        "cameraSize": {"width": width, "height": height},
        "projectorSize": {"width": proj_w, "height": proj_h},
        "cameraPose": {"pos": list(spec["cam_pos"]), "lensMm": spec["cam_lens"]},
        "projectorPose": {"pos": list(spec["proj_pos"]), "lensMm": spec["proj_lens"]},
        "tableContourCam": [project_to_cam_px(scene, cam_obj, p, width, height) for p in contour_world],
        "tableCornersCam": [
            project_to_cam_px(scene, cam_obj, board_to_world(u, v), width, height)
            for (u, v) in [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)]
        ],
        "tableCornersProj": [
            project_to_cam_px(scene, proj_cam, board_to_world(u, v), proj_w, proj_h)
            for (u, v) in [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)]
        ],
        "terrain": [],
        "turn1Figures": [],
        "turn2Figures": [],
    }

    # Lookup tables for ALL real high-poly Warhammer 40k meshes (v2 + v1!)
    v2_terrain = {x["slot"]: x for x in manifest_v2.get("terrain", [])}
    v2_tanks = {x["slot"]: x for x in manifest_v2.get("tanks", [])}
    v2_marines = {x["slot"]: x for x in manifest_v2.get("marines", [])}
    v2_chaos = {x["slot"]: x for x in manifest_v2.get("chaos_orks", [])}
    v2_red = {x["slot"]: x for x in manifest_v2.get("red_army", [])}

    game_mode = spec.get("with_game")
    if game_mode:
        table_rot = float(spec.get("rot_deg", 0.0))

        # 3a. Place REAL 3D WARHAMMER 40K TERRAIN MESHES (Gothic L-Ruins, Armored Bunkers, Craters, Rubble Ruins!)
        if game_mode == "round_battle":
            terrain_defs = [
                {"id": "gothic_l_ruin", "name": "Gothic Arched L-Ruin", "kind": "blocking", "slot": "terrain_6",
                 "pos": [0.50, 0.46], "span_in": 8.4, "rot": 0.0},
                {"id": "imperial_bunker", "name": "Imperial Bunker", "kind": "blocking", "slot": "terrain_5",
                 "pos": [0.27, 0.56], "span_in": 6.4, "rot": 20.0},
            ]
        elif game_mode == "touching_grey_rims":
            terrain_defs = [
                {"id": "desert_bunker", "name": "Armored Outpost Bunker", "kind": "blocking", "slot": "terrain_5",
                 "pos": [0.50, 0.46], "span_in": 7.6, "rot": 15.0},
                {"id": "desert_gothic_ruin", "name": "Ruined Bastion Corner", "kind": "blocking", "slot": "terrain_7",
                 "pos": [0.21, 0.23], "span_in": 7.2, "rot": 180.0},
            ]
        elif game_mode == "rotated_armored":
            terrain_defs = [
                {"id": "bunker_center", "name": "Command Bunker", "kind": "blocking", "slot": "terrain_5",
                 "pos": [0.50, 0.44], "span_in": 7.8, "rot": 0.0},
                {"id": "rubble_se", "name": "Ruined Sector Corner", "kind": "blocking", "slot": "terrain_6",
                 "pos": [0.78, 0.69], "span_in": 7.4, "rot": 180.0},
            ]
        else:
            # standard_ruins — Iconic 40k battlefield: Center Gothic L-Ruin + NW Armored Bunker + SE Sculpted Rubble Ruin!
            terrain_defs = [
                {"id": "ruin_center", "name": "Gothic Cathedral L-Ruin", "kind": "blocking", "slot": "terrain_6",
                 "pos": [0.49, 0.45], "span_in": 9.2, "rot": 0.0},
                {"id": "bunker_nw", "name": "North Armored Bunker", "kind": "blocking", "slot": "terrain_5",
                 "pos": [0.20, 0.22], "span_in": 7.0, "rot": 12.0},
                {"id": "ruin_se", "name": "South-East Rubble Ruin", "kind": "cover", "slot": "terrain_7",
                 "pos": [0.77, 0.71], "span_in": 7.2, "rot": 195.0},
            ]

        for td in terrain_defs:
            asset = v2_terrain[td["slot"]]
            wpos = board_to_world(td["pos"][0], td["pos"][1], 0.0)
            obj, _, actual_h = import_real_tts_mesh(
                asset, td["id"],
                target_span_in=td["span_in"],
                world_pos=wpos,
                facing_deg=td["rot"],
                table_rot_deg=table_rot,
                roughness=0.78,
                add_base=False,
            )
            poly_norm = extract_mesh_ground_footprint_norm(obj, world_to_board_uv)
            gt["terrain"].append({
                "id": td["id"],
                "name": td["name"],
                "kind": td["kind"],
                "heightIn": round(actual_h, 2),
                "polygonNorm": poly_norm,
            })

        render_to_file(scene, sc_dir / "with_terrain.png")

        # 3b. Spawn REAL 3D WARHAMMER 40K TANKS & MINIATURES (NO procedural box tanks!)
        # Note: All 4 real tanks (tank_2 Saber, tank_3 Kratos, tank_6 Sicaran, tank_8 Predator)
        # have their forward barrel pointing along -Y in OBJ space -> mesh_forward_offset_deg = +90.0 aligns cannon to +X!
        blue_rim = (0.035, 0.20, 0.76)
        red_rim = (0.64, 0.045, 0.055)
        crimson_tint = (0.78, 0.14, 0.14)

        MODEL_CATALOG = {
            # Blue Imperium Army (Ultramarines + Space Wolves Terminators!)
            "blue_inf":     (v2_marines["marine_1"], 1.55, 90.0, None, 0.0, blue_rim, True),
            "blue_inf2":    (v2_marines["marine_2"], 1.55, 90.0, None, 0.0, blue_rim, True),
            "blue_inf3":    (v2_marines["marine_3"], 1.55, 90.0, None, 0.0, blue_rim, True),
            "blue_marine":  (manifest_v1["marine_infantry"][0], 1.55, 90.0, None, 0.0, blue_rim, True),
            "blue_dread":   (manifest_v1["vehicle_tank"][1], 2.55, 90.0, None, 0.0, blue_rim, True),
            "blue_whirl":   (manifest_v1["marine_infantry"][1], 3.10, 90.0, None, 0.0, blue_rim, False),
            "blue_basilisk":(manifest_v1["marine_infantry"][2], 3.30, 90.0, None, 0.0, blue_rim, False),
            "blue_tank":    (v2_tanks["tank_3"], 4.80, 90.0, None, 0.0, None, False),     # Real Ultramarines Kratos Heavy Tank!
            "blue_saber":   (v2_tanks["tank_2"], 4.20, 90.0, None, 0.0, None, False),     # Real Ultramarines Saber Strike Tank!
            # Red Chaos / Crimson Army (Traitor Guardsmen + Chaos Marines + World Eaters Dread + Khorne Crimson Tanks!)
            "red_inf":      (v2_chaos["chaos_2"], 1.55, 90.0, crimson_tint, 0.55, red_rim, True),
            "red_inf2":     (v2_chaos["chaos_3"], 1.55, 90.0, crimson_tint, 0.55, red_rim, True),
            "red_champ":    (v2_red["red_army_3"], 1.65, 90.0, crimson_tint, 0.55, red_rim, True),
            "red_dread":    (manifest_v1["vehicle_tank"][0], 2.55, 90.0, None, 0.0, red_rim, True),
            "red_arquitor": (manifest_v1["ork_chaos_infantry"][0], 3.10, 90.0, crimson_tint, 0.60, None, False),
            "red_caestus":  (manifest_v1["ork_chaos_infantry"][1], 3.40, 90.0, crimson_tint, 0.60, None, False),
            "red_tank":     (v2_tanks["tank_8"], 4.60, 90.0, crimson_tint, 0.85, None, False),  # Real Khorne Deimos Predator Tank!
            "red_sicaran":  (v2_tanks["tank_6"], 4.60, 90.0, crimson_tint, 0.85, None, False),  # Real Khorne Sicaran Punisher Tank!
        }

        def spawn_army(fig_defs):
            spawned = []
            for fd in fig_defs:
                asset, span_in, fwd_off, tint_c, tint_s, rrgb, use_base = MODEL_CATALOG[fd["model"]]
                unpainted = bool(fd.get("unpaintedGrey"))
                wpos = board_to_world(fd["pos"][0], fd["pos"][1], 0.0)
                _, parts, _ = import_real_tts_mesh(
                    asset, fd["id"],
                    target_span_in=span_in,
                    world_pos=wpos,
                    facing_deg=fd["facingDeg"],
                    mesh_forward_offset_deg=fwd_off,
                    table_rot_deg=table_rot,
                    tint_rgb=None if unpainted else tint_c,
                    tint_strength=0.0 if unpainted else tint_s,
                    roughness=0.52,
                    unpainted_grey=unpainted,
                    add_base=use_base,
                    base_diameter_in=span_in,
                    rim_rgb=rrgb,
                    front_pip=bool(fd.get("frontPip")),
                )
                spawned.extend(parts)
            return spawned

        if game_mode == "round_battle":
            turn1_defs = [
                {"id": "blue_m1", "team": "blue", "model": "blue_inf", "pos": [0.30, 0.34], "facingDeg": 25.0, "frontPip": True},
                {"id": "blue_m2", "team": "blue", "model": "blue_marine", "pos": [0.49, 0.26], "facingDeg": 180.0, "frontPip": True},
                {"id": "blue_m3", "team": "blue", "model": "blue_whirl", "pos": [0.35, 0.72], "facingDeg": 350.0, "frontPip": False},
                {"id": "red_c1", "team": "red", "model": "red_inf", "pos": [0.39, 0.34], "facingDeg": 195.0, "frontPip": True},
                {"id": "red_c2", "team": "red", "model": "red_caestus", "pos": [0.69, 0.42], "facingDeg": 165.0, "frontPip": False},
                {"id": "red_tank", "team": "red", "model": "red_tank", "pos": [0.64, 0.68], "facingDeg": 215.0, "frontPip": False},
            ]
            turn2_defs = [
                {"id": "blue_m1", "team": "blue", "model": "blue_inf", "pos": [0.39, 0.34], "facingDeg": 10.0, "frontPip": True, "event": "melee-crossover"},
                {"id": "red_c1", "team": "red", "model": "red_inf", "pos": [0.30, 0.34], "facingDeg": 185.0, "frontPip": True, "event": "melee-crossover"},
                {"id": "blue_m2", "team": "blue", "model": "blue_marine", "pos": [0.49, 0.32], "facingDeg": 270.0, "frontPip": True, "event": "near-blind-spot"},
                {"id": "blue_m3", "team": "blue", "model": "blue_whirl", "pos": [0.45, 0.72], "facingDeg": 0.0, "frontPip": False, "event": "moved-east"},
                {"id": "red_c2", "team": "red", "model": "red_caestus", "pos": [0.65, 0.46], "facingDeg": 170.0, "frontPip": False},
                {"id": "red_tank", "team": "red", "model": "red_tank", "pos": [0.60, 0.66], "facingDeg": 200.0, "frontPip": False},
                {"id": "blue_reinf", "team": "blue", "model": "blue_inf2", "pos": [0.22, 0.42], "facingDeg": 30.0, "frontPip": True, "event": "reinforcement"},
            ]
        elif game_mode == "touching_grey_rims":
            turn1_defs = [
                {"id": "blue_m1", "team": "blue", "model": "blue_inf", "pos": [0.23, 0.50], "facingDeg": 0.0, "frontPip": True, "unpaintedGrey": True},
                {"id": "red_c1", "team": "red", "model": "red_champ", "pos": [0.278, 0.50], "facingDeg": 180.0, "frontPip": True, "unpaintedGrey": True},
                {"id": "blue_m2", "team": "blue", "model": "blue_inf2", "pos": [0.50, 0.25], "facingDeg": 90.0, "frontPip": True, "unpaintedGrey": True},
                {"id": "blue_m3", "team": "blue", "model": "blue_inf3", "pos": [0.16, 0.72], "facingDeg": 0.0, "frontPip": False, "unpaintedGrey": True},
                {"id": "red_c2", "team": "red", "model": "red_inf", "pos": [0.73, 0.48], "facingDeg": 200.0, "frontPip": True, "unpaintedGrey": True},
                {"id": "red_c3", "team": "red", "model": "red_inf2", "pos": [0.778, 0.48], "facingDeg": 170.0, "frontPip": True, "unpaintedGrey": True},
                {"id": "blue_tank", "team": "blue", "model": "blue_saber", "pos": [0.28, 0.82], "facingDeg": 345.0, "frontPip": False},
                {"id": "red_tank", "team": "red", "model": "red_sicaran", "pos": [0.74, 0.20], "facingDeg": 155.0, "frontPip": False},
            ]
            turn2_defs = [
                {"id": "blue_m1", "team": "blue", "model": "blue_inf", "pos": [0.295, 0.50], "facingDeg": 10.0, "frontPip": True, "unpaintedGrey": True, "event": "melee-crossover"},
                {"id": "red_c1", "team": "red", "model": "red_champ", "pos": [0.22, 0.50], "facingDeg": 185.0, "frontPip": True, "unpaintedGrey": True, "event": "melee-crossover"},
                {"id": "blue_m2", "team": "blue", "model": "blue_inf2", "pos": [0.50, 0.34], "facingDeg": 90.0, "frontPip": True, "unpaintedGrey": True, "event": "near-blind-spot"},
                {"id": "blue_m3", "team": "blue", "model": "blue_inf3", "pos": [0.30, 0.66], "facingDeg": 340.0, "frontPip": False, "unpaintedGrey": True, "event": "moved-east"},
                {"id": "red_c2", "team": "red", "model": "red_inf", "pos": [0.69, 0.51], "facingDeg": 190.0, "frontPip": True, "unpaintedGrey": True},
                {"id": "red_c3", "team": "red", "model": "red_inf2", "pos": [0.755, 0.51], "facingDeg": 175.0, "frontPip": True, "unpaintedGrey": True},
                {"id": "blue_tank", "team": "blue", "model": "blue_saber", "pos": [0.36, 0.80], "facingDeg": 340.0, "frontPip": False},
                {"id": "red_tank", "team": "red", "model": "red_sicaran", "pos": [0.69, 0.22], "facingDeg": 165.0, "frontPip": False},
                {"id": "blue_reinf", "team": "blue", "model": "blue_inf", "pos": [0.13, 0.52], "facingDeg": 15.0, "frontPip": True, "unpaintedGrey": True, "event": "reinforcement"},
                {"id": "red_reinf", "team": "red", "model": "red_inf", "pos": [0.87, 0.56], "facingDeg": 180.0, "frontPip": True, "unpaintedGrey": True, "event": "reinforcement"},
            ]
        elif game_mode == "rotated_armored":
            turn1_defs = [
                {"id": "blue_m1", "team": "blue", "model": "blue_inf", "pos": [0.23, 0.44], "facingDeg": 15.0, "frontPip": True},
                {"id": "red_c1", "team": "red", "model": "red_inf", "pos": [0.33, 0.44], "facingDeg": 195.0, "frontPip": True},
                {"id": "blue_m2", "team": "blue", "model": "blue_marine", "pos": [0.50, 0.22], "facingDeg": 270.0, "frontPip": True},
                {"id": "blue_m3", "team": "blue", "model": "blue_inf2", "pos": [0.17, 0.66], "facingDeg": 0.0, "frontPip": False},
                {"id": "blue_tank", "team": "blue", "model": "blue_tank", "pos": [0.24, 0.80], "facingDeg": 25.0, "frontPip": False},
                {"id": "blue_basilisk", "team": "blue", "model": "blue_basilisk", "pos": [0.15, 0.23], "facingDeg": 40.0, "frontPip": False},
                {"id": "red_arquitor", "team": "red", "model": "red_arquitor", "pos": [0.80, 0.28], "facingDeg": 160.0, "frontPip": False},
                {"id": "red_tank", "team": "red", "model": "red_tank", "pos": [0.68, 0.19], "facingDeg": 150.0, "frontPip": False},
            ]
            turn2_defs = [
                {"id": "blue_m1", "team": "blue", "model": "blue_inf", "pos": [0.33, 0.44], "facingDeg": 10.0, "frontPip": True, "event": "melee-crossover"},
                {"id": "red_c1", "team": "red", "model": "red_inf", "pos": [0.23, 0.44], "facingDeg": 190.0, "frontPip": True, "event": "melee-crossover"},
                {"id": "blue_m2", "team": "blue", "model": "blue_marine", "pos": [0.50, 0.30], "facingDeg": 270.0, "frontPip": True, "event": "near-blind-spot"},
                {"id": "blue_m3", "team": "blue", "model": "blue_inf2", "pos": [0.30, 0.66], "facingDeg": 0.0, "frontPip": False, "event": "moved-east"},
                {"id": "blue_tank", "team": "blue", "model": "blue_tank", "pos": [0.29, 0.78], "facingDeg": 340.0, "frontPip": False},
                {"id": "blue_basilisk", "team": "blue", "model": "blue_basilisk", "pos": [0.19, 0.25], "facingDeg": 35.0, "frontPip": False},
                {"id": "red_arquitor", "team": "red", "model": "red_arquitor", "pos": [0.76, 0.30], "facingDeg": 170.0, "frontPip": False},
                {"id": "red_tank", "team": "red", "model": "red_tank", "pos": [0.64, 0.21], "facingDeg": 170.0, "frontPip": False},
                {"id": "red_reinf", "team": "red", "model": "red_dread", "pos": [0.86, 0.44], "facingDeg": 180.0, "frontPip": False, "event": "reinforcement"},
            ]
        else:
            # standard_ruins — Iconic 4K Grimdark Warzone Battlemat + Real Gothic L-Ruin + Bunker + Real Kratos & Predator Tanks!
            turn1_defs = [
                {"id": "blue_m1", "team": "blue", "model": "blue_inf", "pos": [0.23, 0.49], "facingDeg": 20.0, "frontPip": True},
                {"id": "blue_m2", "team": "blue", "model": "blue_marine", "pos": [0.49, 0.22], "facingDeg": 270.0, "frontPip": True},
                {"id": "blue_m3", "team": "blue", "model": "blue_inf2", "pos": [0.15, 0.63], "facingDeg": 0.0, "frontPip": False},
                {"id": "blue_tank", "team": "blue", "model": "blue_tank", "pos": [0.24, 0.83], "facingDeg": 35.0, "frontPip": False},
                {"id": "red_c1", "team": "red", "model": "red_inf", "pos": [0.34, 0.49], "facingDeg": 180.0, "frontPip": True},
                {"id": "red_c2", "team": "red", "model": "red_inf2", "pos": [0.74, 0.42], "facingDeg": 210.0, "frontPip": True},
                {"id": "red_dread", "team": "red", "model": "red_dread", "pos": [0.82, 0.23], "facingDeg": 160.0, "frontPip": False},
                {"id": "red_tank", "team": "red", "model": "red_tank", "pos": [0.65, 0.19], "facingDeg": 145.0, "frontPip": False},
            ]
            turn2_defs = [
                {"id": "blue_m1", "team": "blue", "model": "blue_inf", "pos": [0.34, 0.49], "facingDeg": 15.0, "frontPip": True, "event": "melee-crossover"},
                {"id": "red_c1", "team": "red", "model": "red_inf", "pos": [0.22, 0.49], "facingDeg": 185.0, "frontPip": True, "event": "melee-crossover"},
                {"id": "blue_m2", "team": "blue", "model": "blue_marine", "pos": [0.49, 0.30], "facingDeg": 270.0, "frontPip": True, "event": "near-blind-spot"},
                {"id": "blue_m3", "team": "blue", "model": "blue_inf2", "pos": [0.29, 0.64], "facingDeg": 4.0, "frontPip": False, "event": "moved-east"},
                {"id": "blue_tank", "team": "blue", "model": "blue_tank", "pos": [0.28, 0.80], "facingDeg": 330.0, "frontPip": False},
                {"id": "red_c2", "team": "red", "model": "red_inf2", "pos": [0.69, 0.46], "facingDeg": 165.0, "frontPip": True},
                {"id": "red_dread", "team": "red", "model": "red_dread", "pos": [0.78, 0.27], "facingDeg": 140.0, "frontPip": False},
                {"id": "red_tank", "team": "red", "model": "red_tank", "pos": [0.63, 0.21], "facingDeg": 165.0, "frontPip": False},
                {"id": "blue_reinf", "team": "blue", "model": "blue_dread", "pos": [0.13, 0.83], "facingDeg": 45.0, "frontPip": False, "event": "reinforcement"},
                {"id": "red_reinf", "team": "red", "model": "red_champ", "pos": [0.87, 0.50], "facingDeg": 180.0, "frontPip": True, "event": "reinforcement"},
            ]

        t1_objs = spawn_army(turn1_defs)
        render_to_file(scene, sc_dir / "turn1_deploy.png")
        gt["turn1Figures"] = turn1_defs

        for o in t1_objs:
            bpy.data.objects.remove(o, do_unlink=True)

        spawn_army(turn2_defs)
        render_to_file(scene, sc_dir / "turn2_melee.png")
        gt["turn2Figures"] = turn2_defs

    (sc_dir / "ground_truth.json").write_text(json.dumps(gt, indent=2), encoding="utf-8")
    print(f"[blender-bench] Rendered '{spec['id']}' ({width}x{height}) in {time.time() - t0:.1f}s -> {sc_dir}", flush=True)


def main():
    args = parse_args()
    m1 = json.loads(Path(args.assets).read_text(encoding="utf-8"))
    m2 = json.loads(Path(args.assets_v2).read_text(encoding="utf-8"))
    selected = SCENARIOS if args.scenarios == "all" else [
        s for s in SCENARIOS if s["id"] in {x.strip() for x in args.scenarios.split(",")}
    ]
    Path(args.out).mkdir(parents=True, exist_ok=True)
    for spec in selected:
        render_scenario(spec, m1, m2, args.out, args.width, args.height, args.samples)


if __name__ == "__main__":
    main()
