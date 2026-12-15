#!/usr/bin/env python3
"""
TableTop Beamer — Realistic Blender 4.2 Synthetic Rig & Wargame Benchmark Renderer.

Renders physically simulated tabletop wargame setups with:
  - Real 3D room, floor (75 cm below tabletop), directional room lighting & cast shadows
  - Diverse virtual tables: rectangular wood, round dining mat, rotated oval felt,
    oversized low-contrast mat, and heavy 3D-ruins battlefield
  - Real angled ceiling Camera AND real angled ceiling Projector (Cycles spotlight gobo
    shader projecting TT-Beamer's exact 9x7 binary-coded calibration dots with true 3D parallax!)
  - Real Tabletop Simulator Warhammer 40k .obj + diffuse-textured miniatures & 3D ruins
  - Exact 3D->2D projected ground truth JSON for automated benchmarking & optimization.

Usage:
  /home/claw/blender-4.2/blender --background --python scripts/blender_benchmark_render.py -- \
      --assets /path/to/assets/manifest.json \
      --out /path/to/output_dir \
      --scenarios all
"""

import argparse
import json
import math
import os
import sys
import time
from pathlib import Path

import bpy
from bpy_extras.object_utils import world_to_camera_view
from mathutils import Euler, Matrix, Vector

INCH_TO_M = 0.0254
FLOOR_Z = -0.75  # 75 cm below tabletop surface (Z = 0)

# Exact match with src/app/runtime/calibration/calibration-math.js
DOT_COLUMNS = 9
DOT_ROWS = 7
DOT_BITS = 6
PROJECTOR_DOTS = [
    {
        "id": i + 1,
        "x": ((i % DOT_COLUMNS) + 0.5) / DOT_COLUMNS,
        "y": ((i // DOT_COLUMNS) + 0.5) / DOT_ROWS,
    }
    for i in range(DOT_COLUMNS * DOT_ROWS)
]


def parse_args():
    argv = sys.argv
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    else:
        argv = []
    parser = argparse.ArgumentParser()
    parser.add_argument("--assets", required=True, help="Path to TTS assets manifest.json")
    parser.add_argument("--out", required=True, help="Output directory for rendered scenarios")
    parser.add_argument("--scenarios", default="all", help="Comma-separated scenario IDs or 'all'")
    parser.add_argument("--width", type=int, default=960)
    parser.add_argument("--height", type=int, default=540)
    parser.add_argument("--samples", type=int, default=20)
    return parser.parse_args(argv)


def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def configure_cycles(scene, width, height, samples):
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = samples
    scene.cycles.use_adaptive_sampling = True
    scene.cycles.adaptive_threshold = 0.03
    scene.cycles.use_denoising = True
    scene.cycles.denoiser = "OPENIMAGEDENOISE"
    scene.cycles.max_bounces = 4
    scene.cycles.diffuse_bounces = 2
    scene.cycles.glossy_bounces = 1
    scene.cycles.transmission_bounces = 0
    scene.cycles.volume_bounces = 0
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    scene.view_settings.view_transform = "Standard"
    scene.view_settings.look = "None"
    scene.view_settings.exposure = 0.0


def make_procedural_material(name, base_rgb, second_rgb=None, roughness=0.72, noise_scale=18.0, wave_scale=0.0):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Roughness"].default_value = roughness
    if "Specular IOR Level" in bsdf.inputs:
        bsdf.inputs["Specular IOR Level"].default_value = 0.25

    if second_rgb is None:
        bsdf.inputs["Base Color"].default_value = (*base_rgb, 1.0)
    else:
        tex_coord = nt.nodes.new("ShaderNodeTexCoord")
        mix = nt.nodes.new("ShaderNodeMix")
        mix.data_type = "RGBA"
        mix.inputs["A"].default_value = (*base_rgb, 1.0)
        mix.inputs["B"].default_value = (*second_rgb, 1.0)
        if wave_scale > 0:
            wave = nt.nodes.new("ShaderNodeTexWave")
            wave.inputs["Scale"].default_value = wave_scale
            wave.inputs["Distortion"].default_value = 6.0
            wave.inputs["Detail"].default_value = 3.0
            nt.links.new(tex_coord.outputs["Object"], wave.inputs["Vector"])
            nt.links.new(wave.outputs["Fac"], mix.inputs["Factor"])
        else:
            noise = nt.nodes.new("ShaderNodeTexNoise")
            noise.inputs["Scale"].default_value = noise_scale
            noise.inputs["Detail"].default_value = 5.0
            nt.links.new(tex_coord.outputs["Object"], noise.inputs["Vector"])
            nt.links.new(noise.outputs["Fac"], mix.inputs["Factor"])
        nt.links.new(mix.outputs["Result"], bsdf.inputs["Base Color"])

    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return mat


def make_textured_material(name, texture_path, tint_rgb=None, tint_strength=0.0, roughness=0.58):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Roughness"].default_value = roughness
    img_node = nt.nodes.new("ShaderNodeTexImage")
    img = bpy.data.images.load(texture_path, check_existing=True)
    img_node.image = img

    if tint_rgb and tint_strength > 0:
        mix = nt.nodes.new("ShaderNodeMix")
        mix.data_type = "RGBA"
        mix.blend_type = "MIX"
        mix.inputs["Factor"].default_value = tint_strength
        mix.inputs["B"].default_value = (*tint_rgb, 1.0)
        nt.links.new(img_node.outputs["Color"], mix.inputs["A"])
        nt.links.new(mix.outputs["Result"], bsdf.inputs["Base Color"])
    else:
        nt.links.new(img_node.outputs["Color"], bsdf.inputs["Base Color"])

    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return mat


def add_room(floor_rgb, floor_rgb2, wall_rgb=(0.05, 0.055, 0.065)):
    # Room floor at Z = FLOOR_Z (-0.75m)
    bpy.ops.mesh.primitive_plane_add(size=7.0, location=(0.0, 0.0, FLOOR_Z))
    floor = bpy.context.active_object
    floor.name = "RoomFloor"
    floor.data.materials.append(
        make_procedural_material("FloorMat", floor_rgb, floor_rgb2, roughness=0.82, noise_scale=12.0, wave_scale=4.0)
    )
    # Dark world ambient
    world = bpy.data.worlds.new("RoomWorld")
    bpy.context.scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    if bg:
        bg.inputs["Color"].default_value = (*wall_rgb, 1.0)
        bg.inputs["Strength"].default_value = 0.25


def add_room_lights(overhead_energy=110.0, side_energy=45.0, harsh_shadows=False):
    # Main ceiling area lamp (slightly off-center to cast natural soft 3D building shadows!)
    if harsh_shadows:
        bpy.ops.object.light_add(type="SPOT", location=(1.25, -0.85, 1.85))
        main_l = bpy.context.active_object
        main_l.name = "RoomMainLight"
        main_l.data.energy = overhead_energy * 3.8
        main_l.data.spot_size = math.radians(85.0)
        main_l.data.spot_blend = 0.25
        main_l.data.shadow_soft_size = 0.06  # Crisp harsh directional 3D shadows!
        main_l.data.color = (1.0, 0.94, 0.85)
    else:
        bpy.ops.object.light_add(type="AREA", location=(0.45, -0.35, 2.35))
        main_l = bpy.context.active_object
        main_l.name = "RoomMainLight"
        main_l.data.energy = overhead_energy
        main_l.data.size = 0.65
        main_l.data.color = (1.0, 0.96, 0.91)
    direction = Vector((0.0, 0.0, 0.0)) - main_l.location
    main_l.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()

    # Subtle cool fill light from opposite side
    bpy.ops.object.light_add(type="AREA", location=(-0.85, 0.65, 2.05))
    fill_l = bpy.context.active_object
    fill_l.name = "RoomFillLight"
    fill_l.data.energy = side_energy * (0.45 if harsh_shadows else 1.0)
    fill_l.data.size = 1.0
    fill_l.data.color = (0.86, 0.92, 1.0)
    direction2 = Vector((0.0, 0.0, 0.0)) - fill_l.location
    fill_l.rotation_euler = direction2.to_track_quat("-Z", "Y").to_euler()
    return [main_l, fill_l]


def add_table(spec):
    """Build realistic 3D tabletop (top face at exact Z = 0.0) + dark apron/legs."""
    shape = spec["shape"]
    w_m = spec["width_in"] * INCH_TO_M
    h_m = spec["height_in"] * INCH_TO_M
    rot_deg = spec.get("rot_deg", 0.0)
    thickness = 0.036

    if shape == "rectangle":
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0.0, 0.0, -thickness / 2.0))
        tbl = bpy.context.active_object
        tbl.scale = (w_m, h_m, thickness)
    else:
        # Round or oval table top (64-segment smooth cylinder)
        bpy.ops.mesh.primitive_cylinder_add(vertices=64, radius=0.5, depth=thickness, location=(0.0, 0.0, -thickness / 2.0))
        tbl = bpy.context.active_object
        tbl.scale = (w_m, h_m, 1.0)

    tbl.name = "TableTop"
    tbl.rotation_euler = Euler((0.0, 0.0, math.radians(rot_deg)), "XYZ")
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)

    mat = make_procedural_material(
        "TableMat",
        spec["table_rgb"],
        spec["table_rgb2"],
        roughness=spec.get("table_roughness", 0.72),
        noise_scale=spec.get("table_noise", 22.0),
        wave_scale=spec.get("table_wave", 0.0),
    )
    tbl.data.materials.append(mat)

    # Dark pedestal / legs underneath
    bpy.ops.mesh.primitive_cylinder_add(vertices=16, radius=min(w_m, h_m) * 0.22, depth=0.71, location=(0.0, 0.0, -0.39))
    ped = bpy.context.active_object
    ped.name = "TablePedestal"
    ped.data.materials.append(make_procedural_material("PedestalMat", (0.04, 0.035, 0.03), roughness=0.8))

    # Return table world-transform helper: board norm (u, v) in [0..1]x[0..1] -> 3D world point on Z=0
    # Note: u=0 is left (-X), u=1 is right (+X); v=0 is top (+Y in Blender top-down!), v=1 is bottom (-Y)
    rot_mat = Matrix.Rotation(math.radians(rot_deg), 4, "Z")

    def board_to_world(u, v, z=0.0):
        lx = (u - 0.5) * w_m
        ly = (0.5 - v) * h_m
        return rot_mat @ Vector((lx, ly, z))

    # Ground-truth table boundary polygon in 3D world space (Z=0)
    if shape == "rectangle":
        contour_world = [
            board_to_world(0.0, 0.0),
            board_to_world(1.0, 0.0),
            board_to_world(1.0, 1.0),
            board_to_world(0.0, 1.0),
        ]
    else:
        contour_world = [
            board_to_world(0.5 + 0.5 * math.cos(2 * math.pi * i / 64), 0.5 + 0.5 * math.sin(2 * math.pi * i / 64))
            for i in range(64)
        ]
    return tbl, board_to_world, contour_world


def setup_camera(name, pos, target=(0.0, 0.0, 0.0), lens_mm=24.0, sensor_w=36.0):
    cam_data = bpy.data.cameras.new(name)
    cam_data.lens = lens_mm
    cam_data.sensor_width = sensor_w
    cam_obj = bpy.data.objects.new(name, cam_data)
    bpy.context.scene.collection.objects.link(cam_obj)
    cam_obj.location = Vector(pos)
    direction = Vector(target) - cam_obj.location
    cam_obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
    return cam_obj


def create_dot_pattern_image(name, points, width=1280, height=720, radius_px=10):
    """Generate a crisp binary-coded dot image in Blender (black background, pure white dots)."""
    img = bpy.data.images.new(name, width=width, height=height, alpha=False)
    buf = [0.0] * (width * height * 4)
    # Alpha = 1 everywhere
    for i in range(3, len(buf), 4):
        buf[i] = 1.0
    r2 = radius_px * radius_px
    for pt in points:
        cx = int(round(pt["x"] * (width - 1)))
        # Blender image Y=0 is bottom; projector y=0 is top -> flip Y!
        cy = int(round((1.0 - pt["y"]) * (height - 1)))
        x0 = max(0, cx - radius_px)
        x1 = min(width - 1, cx + radius_px)
        y0 = max(0, cy - radius_px)
        y1 = min(height - 1, cy + radius_px)
        for y in range(y0, y1 + 1):
            dy2 = (y - cy) * (y - cy)
            row_off = y * width * 4
            for x in range(x0, x1 + 1):
                if (x - cx) * (x - cx) + dy2 <= r2:
                    off = row_off + x * 4
                    buf[off] = 1.0
                    buf[off + 1] = 1.0
                    buf[off + 2] = 1.0
    img.pixels.foreach_set(buf)
    img.pack()
    return img


def setup_projector_rig(pos, target=(0.0, 0.0, 0.0), lens_mm=26.0, proj_w=1280, proj_h=720, energy=1800.0):
    """
    Create BOTH:
      1. A virtual Blender Camera at the exact projector lens (for exact 3D->projector ground truth!), AND
      2. A Cycles SPOT light at the exact same pose with a perspective gobo shader projecting
         16:9 image textures physically onto the 3D scene (casting true 3D shadows & floor parallax!).
    """
    proj_cam = setup_camera("ProjectorCamera", pos, target, lens_mm=lens_mm, sensor_w=36.0)
    aspect = proj_w / proj_h
    # Horizontal & vertical half-tangents matching Blender's camera lens/sensor (AUTO fit = horizontal when W>=H)
    tan_hx = (36.0 * 0.5) / lens_mm
    tan_hy = tan_hx / aspect
    max_half_angle = math.atan(math.hypot(tan_hx, tan_hy))

    light_data = bpy.data.lights.new("ProjectorLamp", type="SPOT")
    light_data.energy = energy
    light_data.shadow_soft_size = 0.002
    light_data.spot_size = min(math.radians(175.0), max_half_angle * 2.08)
    light_data.spot_blend = 0.01
    light_data.use_nodes = True

    light_obj = bpy.data.objects.new("ProjectorLamp", light_data)
    bpy.context.scene.collection.objects.link(light_obj)
    light_obj.location = Vector(pos)
    light_obj.rotation_euler = proj_cam.rotation_euler.copy()

    nt = light_data.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputLight")
    emis = nt.nodes.new("ShaderNodeEmission")
    emis.inputs["Strength"].default_value = 1.0

    # Project light ray normal (in local spot coordinates, -Z forward, +X right, +Y up) -> UV in [0..1]x[0..1]
    geom = nt.nodes.new("ShaderNodeTexCoord")
    sep = nt.nodes.new("ShaderNodeSeparateXYZ")
    nt.links.new(geom.outputs["Normal"], sep.inputs["Vector"])

    # z_pos = max(0.001, -z) — wait: in Cycles Light Normal output, ray points along -Z, so Normal.z is negative!
    # Actually Cycles Light Texture Coordinate "Normal" points along incoming ray (+Z toward lamp -> wait let's handle sign cleanly!)
    # Use Mapping/Math: u = (Normal.x / (Normal.z * 2 * tan_hx)) + 0.5, v = (Normal.y / (Normal.z * 2 * tan_hy)) + 0.5
    # In Cycles SPOT light, Normal = -incoming = points from shading point TOWARD light (so local Z > 0, X = -local_x_ray, Y = -local_y_ray)!
    # Therefore: ray_x / (-ray_z) = (-Normal.x) / Normal.z ; ray_y / (-ray_z) = (-Normal.y) / Normal.z!
    div_x = nt.nodes.new("ShaderNodeMath")
    div_x.operation = "DIVIDE"
    nt.links.new(sep.outputs["X"], div_x.inputs[0])
    nt.links.new(sep.outputs["Z"], div_x.inputs[1])

    div_y = nt.nodes.new("ShaderNodeMath")
    div_y.operation = "DIVIDE"
    nt.links.new(sep.outputs["Y"], div_y.inputs[0])
    nt.links.new(sep.outputs["Z"], div_y.inputs[1])

    map_u = nt.nodes.new("ShaderNodeMath")
    map_u.operation = "MULTIPLY_ADD"
    map_u.inputs[1].default_value = -1.0 / (2.0 * tan_hx)
    map_u.inputs[2].default_value = 0.5
    nt.links.new(div_x.outputs["Value"], map_u.inputs[0])

    map_v = nt.nodes.new("ShaderNodeMath")
    map_v.operation = "MULTIPLY_ADD"
    map_v.inputs[1].default_value = -1.0 / (2.0 * tan_hy)
    map_v.inputs[2].default_value = 0.5
    nt.links.new(div_y.outputs["Value"], map_v.inputs[0])

    comb = nt.nodes.new("ShaderNodeCombineXYZ")
    nt.links.new(map_u.outputs["Value"], comb.inputs["X"])
    nt.links.new(map_v.outputs["Value"], comb.inputs["Y"])

    tex = nt.nodes.new("ShaderNodeTexImage")
    tex.extension = "CLIP"
    tex.interpolation = "Linear"
    nt.links.new(comb.outputs["Vector"], tex.inputs["Vector"])
    nt.links.new(tex.outputs["Color"], emis.inputs["Color"])
    nt.links.new(emis.outputs["Emission"], out.inputs["Surface"])

    light_obj.hide_render = True
    return proj_cam, light_obj, tex


def import_tts_model(asset_entry, name, target_base_diameter_in, world_pos, facing_deg=0.0,
                     team_rgb=None, rim_rgb=None, front_pip=False, target_height_in=None, tint_strength=0.35,
                     unpainted_grey=False, table_rot_deg=0.0):
    """Import a real TTS .obj + diffuse texture, scale to exact tabletop mm/inch scale, place on a physical wargame base."""
    before = set(bpy.context.scene.objects)
    bpy.ops.wm.obj_import(filepath=asset_entry["obj"])
    imported = [o for o in bpy.context.scene.objects if o not in before and o.type == "MESH"]
    if not imported:
        return None

    # Join multi-mesh OBJ cleanly into one object
    bpy.ops.object.select_all(action="DESELECT")
    for o in imported:
        o.select_set(True)
    bpy.context.view_layer.objects.active = imported[0]
    if len(imported) > 1:
        bpy.ops.object.join()
    obj = bpy.context.active_object
    obj.name = name

    # Apply existing import transform so local coords match world axes (Z up!)
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    verts = [v.co for v in obj.data.vertices]
    xs = [v.x for v in verts]
    ys = [v.y for v in verts]
    zs = [v.z for v in verts]
    dx = max(1e-4, max(xs) - min(xs))
    dy = max(1e-4, max(ys) - min(ys))
    dz = max(1e-4, max(zs) - min(zs))
    cx = (min(xs) + max(xs)) * 0.5
    cy = (min(ys) + max(ys)) * 0.5
    min_z = min(zs)

    # Recenter geometry so bottom sits at Z = 0 and XY centered at (0, 0)
    for v in obj.data.vertices:
        v.co.x -= cx
        v.co.y -= cy
        v.co.z -= min_z
    obj.data.update()

    # Scale uniformly to real physical miniature or building size
    if target_height_in is not None:
        scale = (target_height_in * INCH_TO_M) / dz
    else:
        horiz = max(dx, dy)
        scale = (target_base_diameter_in * INCH_TO_M * 0.92) / horiz

    obj.scale = (scale, scale, scale)
    # Apply either unpainted grey plastic OR diffuse texture with subtle faction paint scheme
    if unpainted_grey:
        mat = make_procedural_material(f"{name}_GreyMat", (0.44, 0.45, 0.47), (0.34, 0.35, 0.37), roughness=0.52)
    else:
        mat = make_textured_material(f"{name}_Mat", asset_entry["texture"], tint_rgb=team_rgb, tint_strength=tint_strength)
    obj.data.materials.clear()
    obj.data.materials.append(mat)

    # Rotate around Z so +X matches facing_deg in board coordinates (board +Y is Blender -Y -> angle = table_rot - facing_deg!)
    world_ang = math.radians(table_rot_deg - facing_deg)
    base_h = 0.004 if target_height_in is None else 0.0
    obj.location = Vector((world_pos.x, world_pos.y, world_pos.z + base_h))
    obj.rotation_euler = Euler((0.0, 0.0, world_ang), "XYZ")

    parts = [obj]
    if target_height_in is None:
        # Physical miniature base disk (with optional team rim color & bright white Front-Arc Pip!)
        rad_m = (target_base_diameter_in * 0.5) * INCH_TO_M
        bpy.ops.mesh.primitive_cylinder_add(vertices=32, radius=rad_m, depth=base_h, location=(world_pos.x, world_pos.y, world_pos.z + base_h * 0.5))
        base = bpy.context.active_object
        base.name = f"{name}_Base"
        base.data.materials.append(
            make_procedural_material(f"{name}_BaseMat", rim_rgb or (0.08, 0.08, 0.09), roughness=0.65)
        )
        parts.append(base)

        if front_pip:
            ang = world_ang
            pip_r = max(0.0038, rad_m * 0.24)
            px = world_pos.x + math.cos(ang) * (rad_m * 0.80)
            py = world_pos.y + math.sin(ang) * (rad_m * 0.80)
            bpy.ops.mesh.primitive_cylinder_add(vertices=16, radius=pip_r, depth=0.0018, location=(px, py, world_pos.z + base_h + 0.0006))
            pip = bpy.context.active_object
            pip.name = f"{name}_FrontPip"
            pip.data.materials.append(make_procedural_material(f"{name}_PipMat", (0.98, 0.98, 0.99), roughness=0.35))
            parts.append(pip)
    return parts


def add_procedural_gothic_ruin(name, poly_world, height_in, color_rgb=(0.56, 0.52, 0.46)):
    """Build a crisp realistic 3D gothic L-ruin or bunker extruded from its exact ground-truth polygon."""
    h_m = height_in * INCH_TO_M
    mesh = bpy.data.meshes.new(name)
    n = len(poly_world)
    verts = [(p.x, p.y, 0.0) for p in poly_world] + [(p.x, p.y, h_m) for p in poly_world]
    faces = [list(range(n - 1, -1, -1)), list(range(n, 2 * n))]
    for i in range(n):
        j = (i + 1) % n
        faces.append([i, j, n + j, n + i])
    mesh.from_pydata(verts, [], faces)
    mesh.update()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    obj.data.materials.append(
        make_procedural_material(f"{name}_Mat", color_rgb, tuple(c * 0.72 for c in color_rgb), roughness=0.88, noise_scale=16.0)
    )
    return obj


def add_procedural_tank_mesh(name, length_in, width_in, height_in, world_pos, facing_deg, hull_rgb, barrel_rgb, table_rot_deg=0.0):
    """Build a detailed armored tank with hull, turret & forward protruding cannon barrel (exact facingDeg!)."""
    ang = math.radians(table_rot_deg - facing_deg)
    rot_m = Matrix.Rotation(ang, 4, "Z")
    lm = length_in * INCH_TO_M
    wm = width_in * INCH_TO_M
    hm = height_in * INCH_TO_M
    parts = []

    # Hull
    bpy.ops.mesh.primitive_cube_add(size=1.0)
    hull = bpy.context.active_object
    hull.name = f"{name}_Hull"
    hull.scale = (lm * 0.76, wm, hm * 0.52)
    hull.location = world_pos + rot_m @ Vector((-lm * 0.10, 0.0, hm * 0.26))
    hull.rotation_euler = Euler((0.0, 0.0, ang), "XYZ")
    hull.data.materials.append(make_procedural_material(f"{name}_HullMat", hull_rgb, tuple(c * 0.78 for c in hull_rgb), roughness=0.55))
    parts.append(hull)

    # Turret
    bpy.ops.mesh.primitive_cylinder_add(vertices=12, radius=wm * 0.34, depth=hm * 0.38)
    turret = bpy.context.active_object
    turret.name = f"{name}_Turret"
    turret.location = world_pos + rot_m @ Vector((lm * 0.02, 0.0, hm * 0.68))
    turret.data.materials.append(make_procedural_material(f"{name}_TurMat", hull_rgb, roughness=0.5))
    parts.append(turret)

    # Long forward cannon barrel (+X local!)
    bpy.ops.mesh.primitive_cylinder_add(vertices=12, radius=wm * 0.085, depth=lm * 0.65)
    barrel = bpy.context.active_object
    barrel.name = f"{name}_Barrel"
    barrel.rotation_euler = Euler((0.0, math.radians(90.0), ang), "XYZ")
    barrel.location = world_pos + rot_m @ Vector((lm * 0.38, 0.0, hm * 0.70))
    barrel.data.materials.append(make_procedural_material(f"{name}_BarMat", barrel_rgb, roughness=0.42))
    parts.append(barrel)
    return parts


def project_to_cam_px(scene, cam_obj, world_pt, w, h):
    ndc = world_to_camera_view(scene, cam_obj, world_pt)
    return {"x": round(ndc.x * w, 2), "y": round((1.0 - ndc.y) * h, 2), "z": round(ndc.z, 4)}


def render_to_file(scene, filepath):
    scene.render.filepath = str(filepath)
    bpy.ops.render.render(write_still=True)


SCENARIOS = [
    {
        "id": "rect_wood_angled",
        "shape": "rectangle",
        "expected_kind": "rectangle",
        "width_in": 44.0,
        "height_in": 30.0,
        "rot_deg": 0.0,
        "table_rgb": (0.48, 0.33, 0.19),
        "table_rgb2": (0.36, 0.23, 0.12),
        "table_wave": 6.5,
        "table_roughness": 0.58,
        "floor_rgb": (0.07, 0.08, 0.095),
        "floor_rgb2": (0.05, 0.055, 0.07),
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
        "table_rgb": (0.09, 0.11, 0.14),
        "table_rgb2": (0.065, 0.08, 0.105),
        "table_noise": 32.0,
        "table_roughness": 0.85,
        "floor_rgb": (0.52, 0.41, 0.28),
        "floor_rgb2": (0.42, 0.32, 0.21),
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
        "table_rgb": (0.11, 0.27, 0.16),
        "table_rgb2": (0.085, 0.21, 0.125),
        "table_noise": 28.0,
        "table_roughness": 0.88,
        "floor_rgb": (0.16, 0.11, 0.08),
        "floor_rgb2": (0.11, 0.075, 0.05),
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
        "table_rgb": (0.10, 0.11, 0.13),
        "table_rgb2": (0.08, 0.09, 0.105),
        "table_noise": 26.0,
        "table_roughness": 0.84,
        "floor_rgb": (0.14, 0.145, 0.16),
        "floor_rgb2": (0.11, 0.115, 0.13),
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
        "table_rgb": (0.11, 0.125, 0.15),
        "table_rgb2": (0.085, 0.095, 0.115),
        "table_noise": 30.0,
        "table_roughness": 0.84,
        "floor_rgb": (0.42, 0.31, 0.20),
        "floor_rgb2": (0.33, 0.23, 0.14),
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
        "table_rgb": (0.10, 0.14, 0.12),
        "table_rgb2": (0.075, 0.105, 0.09),
        "table_noise": 32.0,
        "table_roughness": 0.86,
        "floor_rgb": (0.48, 0.38, 0.26),
        "floor_rgb2": (0.38, 0.29, 0.19),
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
        "table_rgb": (0.46, 0.38, 0.26),
        "table_rgb2": (0.37, 0.30, 0.19),
        "table_noise": 24.0,
        "table_roughness": 0.88,
        "floor_rgb": (0.10, 0.10, 0.11),
        "floor_rgb2": (0.07, 0.075, 0.085),
        "cam_pos": (-0.12, -0.62, 1.44),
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
        "table_rgb": (0.28, 0.18, 0.11),
        "table_rgb2": (0.21, 0.13, 0.08),
        "table_wave": 5.5,
        "table_roughness": 0.62,
        "floor_rgb": (0.58, 0.56, 0.52),
        "floor_rgb2": (0.48, 0.46, 0.42),
        "cam_pos": (0.34, -0.52, 1.54),
        "cam_lens": 21.0,
        "proj_pos": (-0.42, 0.44, 1.56),
        "proj_lens": 21.0,
        "cal_light_scale": 1.0,
        "with_game": "rotated_armored",
    },
]


def render_scenario(spec, manifest, out_root, width, height, samples):
    t0 = time.time()
    sc_dir = Path(out_root) / spec["id"]
    sc_dir.mkdir(parents=True, exist_ok=True)

    clear_scene()
    scene = bpy.context.scene
    configure_cycles(scene, width, height, samples)
    add_room(spec["floor_rgb"], spec["floor_rgb2"])
    room_lights = add_room_lights(overhead_energy=120.0, side_energy=45.0, harsh_shadows=bool(spec.get("harsh_shadows")))
    _, board_to_world, contour_world = add_table(spec)

    cam_obj = setup_camera("BoardCamera", spec["cam_pos"], lens_mm=spec["cam_lens"])
    scene.camera = cam_obj
    proj_w, proj_h = 1280, 720
    proj_cam, proj_light, proj_tex_node = setup_projector_rig(
        spec["proj_pos"], lens_mm=spec["proj_lens"], proj_w=proj_w, proj_h=proj_h, energy=2800.0
    )

    # 1. Unlit empty tabletop photo (at full normal room light for table segmentation & terrain diff reference)
    proj_light.hide_render = True
    render_to_file(scene, sc_dir / "unlit_empty.png")

    # 2. Projector binary-coded calibration sequence (consistent ambient light across dark + lit + bits!)
    cal_light_scale = float(spec.get("cal_light_scale", 0.35))
    for l in room_lights:
        l.data.energy *= cal_light_scale
    scene.cycles.samples = max(12, samples // 2)

    # Projector-off dark reference at the EXACT same ambient lighting as proj_lit & proj_bit_*!
    proj_light.hide_render = True
    render_to_file(scene, sc_dir / "proj_dark.png")

    proj_light.hide_render = False
    lit_img = create_dot_pattern_image("DotsLit", PROJECTOR_DOTS, proj_w, proj_h, radius_px=11)
    proj_tex_node.image = lit_img
    render_to_file(scene, sc_dir / "proj_lit.png")

    for bit in range(DOT_BITS):
        pts = [d for d in PROJECTOR_DOTS if d["id"] & (1 << bit)]
        bit_img = create_dot_pattern_image(f"DotsBit{bit}", pts, proj_w, proj_h, radius_px=11)
        proj_tex_node.image = bit_img
        render_to_file(scene, sc_dir / f"proj_bit_{bit}.png")

    # Restore full room lights and turn projector off for terrain & gameplay captures
    proj_light.hide_render = True
    scene.cycles.samples = samples
    for l in room_lights:
        l.data.energy /= cal_light_scale

    # Ground-truth geometry for table & projector calibration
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

    # 3. Full Wargame Scenarios: 3D Terrain + Real TTS Miniatures (Turn 1 Deploy -> Turn 2 Melee/Occlusion/Reinforcements!)
    game_mode = spec.get("with_game")
    if game_mode:
        table_rot = float(spec.get("rot_deg", 0.0))

        # Select realistic 3D terrain layouts per scenario
        if game_mode == "round_battle":
            terrain_specs = [
                {
                    "id": "round_center_ruin",
                    "name": "Center Bastion",
                    "kind": "blocking",
                    "height_in": 4.6,
                    "poly_norm": [[0.43, 0.36], [0.57, 0.36], [0.57, 0.45], [0.50, 0.45], [0.50, 0.56], [0.43, 0.56]],
                    "rgb": (0.58, 0.54, 0.46),
                },
                {
                    "id": "round_west_cover",
                    "name": "West Crater Wall",
                    "kind": "cover",
                    "height_in": 2.4,
                    "poly_norm": [[0.22, 0.52], [0.34, 0.52], [0.34, 0.63], [0.22, 0.63]],
                    "rgb": (0.46, 0.44, 0.39),
                },
            ]
            tts_accent = (0.28, 0.575, 1)
        elif game_mode == "touching_grey_rims":
            terrain_specs = [
                {
                    "id": "desert_monolith",
                    "name": "Desert Tower",
                    "kind": "blocking",
                    "height_in": 5.0,
                    "poly_norm": [[0.44, 0.38], [0.56, 0.38], [0.56, 0.54], [0.44, 0.54]],
                    "rgb": (0.34, 0.32, 0.30),
                },
                {
                    "id": "desert_wall_nw",
                    "name": "Sandstone Wall",
                    "kind": "blocking",
                    "height_in": 3.4,
                    "poly_norm": [[0.14, 0.18], [0.28, 0.18], [0.28, 0.27], [0.14, 0.27]],
                    "rgb": (0.64, 0.52, 0.36),
                },
            ]
            tts_accent = None
        elif game_mode == "rotated_armored":
            terrain_specs = [
                {
                    "id": "factory_hall",
                    "name": "Factory Hall",
                    "kind": "blocking",
                    "height_in": 4.4,
                    "poly_norm": [[0.42, 0.36], [0.58, 0.36], [0.58, 0.52], [0.42, 0.52]],
                    "rgb": (0.56, 0.58, 0.60),
                },
                {
                    "id": "supply_depot",
                    "name": "Supply Depot",
                    "kind": "cover",
                    "height_in": 2.4,
                    "poly_norm": [[0.72, 0.62], [0.86, 0.62], [0.86, 0.76], [0.72, 0.76]],
                    "rgb": (0.48, 0.54, 0.42),
                },
            ]
            tts_accent = (0.79, 0.69, 2)
        else:
            # standard_ruins
            terrain_specs = [
                {
                    "id": "ruin_center",
                    "name": "Center L-Ruin",
                    "kind": "blocking",
                    "height_in": 5.2,
                    "poly_norm": [[0.40, 0.34], [0.58, 0.34], [0.58, 0.42], [0.47, 0.42], [0.47, 0.58], [0.40, 0.58]],
                    "rgb": (0.62, 0.56, 0.47),
                },
                {
                    "id": "bunker_nw",
                    "name": "North Bunker",
                    "kind": "blocking",
                    "height_in": 4.0,
                    "poly_norm": [[0.14, 0.16], [0.27, 0.16], [0.27, 0.28], [0.14, 0.28]],
                    "rgb": (0.50, 0.48, 0.45),
                },
                {
                    "id": "ruin_se",
                    "name": "South-East Ruin",
                    "kind": "cover",
                    "height_in": 2.2,
                    "poly_norm": [[0.70, 0.64], [0.85, 0.64], [0.85, 0.78], [0.70, 0.78]],
                    "rgb": (0.45, 0.52, 0.38),
                },
            ]
            tts_accent = (0.775, 0.71, 0)

        for ts in terrain_specs:
            poly_w = [board_to_world(u, v) for (u, v) in ts["poly_norm"]]
            add_procedural_gothic_ruin(ts["id"], poly_w, ts["height_in"], ts["rgb"])
            gt["terrain"].append({
                "id": ts["id"],
                "name": ts["name"],
                "kind": ts["kind"],
                "heightIn": ts["height_in"],
                "polygonNorm": ts["poly_norm"],
            })

        if tts_accent and manifest.get("terrain_ruin"):
            ru, rv, ridx = tts_accent
            import_tts_model(
                manifest["terrain_ruin"][ridx % len(manifest["terrain_ruin"])],
                "TTS_RuinAccent",
                target_base_diameter_in=4.6,
                world_pos=board_to_world(ru, rv, 0.0),
                facing_deg=15.0,
                target_height_in=2.3,
                tint_strength=0.0,
                table_rot_deg=table_rot,
            )

        render_to_file(scene, sc_dir / "with_terrain.png")

        # Prepare ALL diverse real TTS miniature assets
        blue_inf_asset = manifest["marine_infantry"][0]
        blue_whirlwind = manifest["marine_infantry"][1]
        blue_basilisk = manifest["marine_infantry"][2]
        blue_dread_asset = manifest["vehicle_tank"][1]
        red_arquitor = manifest["ork_chaos_infantry"][0]
        red_caestus = manifest["ork_chaos_infantry"][1]
        red_inf_asset = manifest["ork_chaos_infantry"][2]
        red_dread_asset = manifest["vehicle_tank"][0]
        steam_tank = manifest["vehicle_tank"][2]
        aeldari_asset = manifest["aeldari_infantry"][0]

        blue_rgb = (0.10, 0.36, 0.92)
        blue_rim = (0.06, 0.34, 0.96)
        red_rgb = (0.90, 0.14, 0.18)
        red_rim = (0.94, 0.10, 0.16)

        def spawn_army(fig_defs):
            spawned_objs = []
            for fd in fig_defs:
                wpos = board_to_world(fd["pos"][0], fd["pos"][1], 0.0)
                unpainted = bool(fd.get("unpaintedGrey"))
                if fd["model"] == "blue_tank":
                    objs = add_procedural_tank_mesh(
                        fd["id"], 4.4, 2.5, 2.2, wpos, fd["facingDeg"],
                        hull_rgb=(0.12, 0.38, 0.86), barrel_rgb=(0.65, 0.74, 0.88), table_rot_deg=table_rot,
                    )
                elif fd["model"] == "red_tank":
                    objs = add_procedural_tank_mesh(
                        fd["id"], 4.2, 2.4, 2.1, wpos, fd["facingDeg"],
                        hull_rgb=(0.82, 0.14, 0.18), barrel_rgb=(0.86, 0.55, 0.25), table_rot_deg=table_rot,
                    )
                else:
                    asset_map = {
                        "blue_inf": (blue_inf_asset, blue_rgb, blue_rim, 1.55),
                        "blue_aeldari": (aeldari_asset, blue_rgb, blue_rim, 1.55),
                        "blue_dread": (blue_dread_asset, blue_rgb, blue_rim, 2.45),
                        "blue_whirlwind": (blue_whirlwind, blue_rgb, blue_rim, 2.85),
                        "blue_basilisk": (blue_basilisk, blue_rgb, blue_rim, 3.10),
                        "red_inf": (red_inf_asset, red_rgb, red_rim, 1.55),
                        "red_dread": (red_dread_asset, red_rgb, red_rim, 2.45),
                        "red_arquitor": (red_arquitor, red_rgb, red_rim, 2.85),
                        "red_caestus": (red_caestus, red_rgb, red_rim, 3.00),
                        "red_steamtank": (steam_tank, red_rgb, red_rim, 2.90),
                    }
                    asset, trgb, rrgb, diam = asset_map[fd["model"]]
                    objs = import_tts_model(
                        asset,
                        fd["id"],
                        target_base_diameter_in=diam,
                        world_pos=wpos,
                        facing_deg=fd["facingDeg"],
                        team_rgb=trgb,
                        rim_rgb=rrgb,
                        front_pip=fd.get("frontPip", False),
                        tint_strength=0.48,
                        unpainted_grey=unpainted,
                        table_rot_deg=table_rot,
                    )
                if objs:
                    spawned_objs.extend(objs)
            return spawned_objs

        if game_mode == "round_battle":
            turn1_defs = [
                {"id": "blue_m1", "team": "blue", "model": "blue_aeldari", "pos": [0.30, 0.34], "facingDeg": 25.0, "frontPip": True},
                {"id": "blue_m2", "team": "blue", "model": "blue_inf", "pos": [0.49, 0.25], "facingDeg": 180.0, "frontPip": True},
                {"id": "blue_m3", "team": "blue", "model": "blue_whirlwind", "pos": [0.34, 0.72], "facingDeg": 350.0, "frontPip": False},
                {"id": "red_c1", "team": "red", "model": "red_inf", "pos": [0.39, 0.34], "facingDeg": 195.0, "frontPip": True},
                {"id": "red_c2", "team": "red", "model": "red_caestus", "pos": [0.68, 0.42], "facingDeg": 165.0, "frontPip": False},
                {"id": "red_tank", "team": "red", "model": "red_tank", "pos": [0.64, 0.68], "facingDeg": 215.0, "frontPip": False},
            ]
            turn2_defs = [
                {"id": "blue_m1", "team": "blue", "model": "blue_aeldari", "pos": [0.39, 0.34], "facingDeg": 10.0, "frontPip": True, "event": "melee-crossover"},
                {"id": "red_c1", "team": "red", "model": "red_inf", "pos": [0.30, 0.34], "facingDeg": 185.0, "frontPip": True, "event": "melee-crossover"},
                # blue_m2 steps right behind the tall Center Bastion (camera blind spot!)
                {"id": "blue_m2", "team": "blue", "model": "blue_inf", "pos": [0.49, 0.31], "facingDeg": 270.0, "frontPip": True, "event": "near-blind-spot"},
                {"id": "blue_m3", "team": "blue", "model": "blue_whirlwind", "pos": [0.44, 0.72], "facingDeg": 0.0, "frontPip": False, "event": "moved-east"},
                {"id": "red_c2", "team": "red", "model": "red_caestus", "pos": [0.64, 0.46], "facingDeg": 170.0, "frontPip": False},
                {"id": "red_tank", "team": "red", "model": "red_tank", "pos": [0.60, 0.66], "facingDeg": 200.0, "frontPip": False},
                {"id": "blue_reinf", "team": "blue", "model": "blue_inf", "pos": [0.22, 0.42], "facingDeg": 30.0, "frontPip": True, "event": "reinforcement"},
            ]
        elif game_mode == "touching_grey_rims":
            # Unpainted grey minis differentiated ONLY by colored team base rims + tight 1.75" touching melee pairs + harsh shadows!
            turn1_defs = [
                {"id": "blue_m1", "team": "blue", "model": "blue_inf", "pos": [0.24, 0.50], "facingDeg": 0.0, "frontPip": True, "unpaintedGrey": True},
                {"id": "red_c1", "team": "red", "model": "red_inf", "pos": [0.285, 0.50], "facingDeg": 180.0, "frontPip": True, "unpaintedGrey": True},
                {"id": "blue_m2", "team": "blue", "model": "blue_inf", "pos": [0.50, 0.28], "facingDeg": 90.0, "frontPip": True, "unpaintedGrey": True},
                {"id": "blue_m3", "team": "blue", "model": "blue_inf", "pos": [0.18, 0.72], "facingDeg": 0.0, "frontPip": False, "unpaintedGrey": True},
                {"id": "red_c2", "team": "red", "model": "red_inf", "pos": [0.74, 0.46], "facingDeg": 200.0, "frontPip": True, "unpaintedGrey": True},
                {"id": "red_c3", "team": "red", "model": "red_inf", "pos": [0.785, 0.46], "facingDeg": 170.0, "frontPip": True, "unpaintedGrey": True},
                {"id": "blue_tank", "team": "blue", "model": "blue_tank", "pos": [0.28, 0.80], "facingDeg": 345.0, "frontPip": False},
                {"id": "red_tank", "team": "red", "model": "red_tank", "pos": [0.72, 0.22], "facingDeg": 155.0, "frontPip": False},
            ]
            turn2_defs = [
                # Tightly engaged melee crossover of unpainted grey minis!
                {"id": "blue_m1", "team": "blue", "model": "blue_inf", "pos": [0.30, 0.50], "facingDeg": 10.0, "frontPip": True, "unpaintedGrey": True, "event": "melee-crossover"},
                {"id": "red_c1", "team": "red", "model": "red_inf", "pos": [0.23, 0.50], "facingDeg": 185.0, "frontPip": True, "unpaintedGrey": True, "event": "melee-crossover"},
                # blue_m2 steps behind Desert Tower blind spot!
                {"id": "blue_m2", "team": "blue", "model": "blue_inf", "pos": [0.50, 0.34], "facingDeg": 90.0, "frontPip": True, "unpaintedGrey": True, "event": "near-blind-spot"},
                {"id": "blue_m3", "team": "blue", "model": "blue_inf", "pos": [0.32, 0.72], "facingDeg": 0.0, "frontPip": False, "unpaintedGrey": True, "event": "moved-east"},
                {"id": "red_c2", "team": "red", "model": "red_inf", "pos": [0.70, 0.50], "facingDeg": 190.0, "frontPip": True, "unpaintedGrey": True},
                {"id": "red_c3", "team": "red", "model": "red_inf", "pos": [0.76, 0.50], "facingDeg": 175.0, "frontPip": True, "unpaintedGrey": True},
                {"id": "blue_tank", "team": "blue", "model": "blue_tank", "pos": [0.34, 0.78], "facingDeg": 340.0, "frontPip": False},
                {"id": "red_tank", "team": "red", "model": "red_tank", "pos": [0.68, 0.24], "facingDeg": 165.0, "frontPip": False},
                {"id": "blue_reinf", "team": "blue", "model": "blue_inf", "pos": [0.14, 0.52], "facingDeg": 15.0, "frontPip": True, "unpaintedGrey": True, "event": "reinforcement"},
                {"id": "red_reinf", "team": "red", "model": "red_inf", "pos": [0.86, 0.56], "facingDeg": 180.0, "frontPip": True, "unpaintedGrey": True, "event": "reinforcement"},
            ]
        elif game_mode == "rotated_armored":
            turn1_defs = [
                {"id": "blue_m1", "team": "blue", "model": "blue_inf", "pos": [0.24, 0.44], "facingDeg": 15.0, "frontPip": True},
                {"id": "red_c1", "team": "red", "model": "red_inf", "pos": [0.34, 0.44], "facingDeg": 195.0, "frontPip": True},
                {"id": "blue_m2", "team": "blue", "model": "blue_inf", "pos": [0.50, 0.25], "facingDeg": 270.0, "frontPip": True},
                {"id": "blue_m3", "team": "blue", "model": "blue_inf", "pos": [0.18, 0.66], "facingDeg": 0.0, "frontPip": False},
                {"id": "blue_tank", "team": "blue", "model": "blue_tank", "pos": [0.24, 0.80], "facingDeg": 25.0, "frontPip": False},
                {"id": "blue_basilisk", "team": "blue", "model": "blue_basilisk", "pos": [0.16, 0.24], "facingDeg": 40.0, "frontPip": False},
                {"id": "red_arquitor", "team": "red", "model": "red_arquitor", "pos": [0.78, 0.28], "facingDeg": 160.0, "frontPip": False},
                {"id": "red_tank", "team": "red", "model": "red_tank", "pos": [0.68, 0.20], "facingDeg": 150.0, "frontPip": False},
            ]
            turn2_defs = [
                {"id": "blue_m1", "team": "blue", "model": "blue_inf", "pos": [0.34, 0.44], "facingDeg": 10.0, "frontPip": True, "event": "melee-crossover"},
                {"id": "red_c1", "team": "red", "model": "red_inf", "pos": [0.24, 0.44], "facingDeg": 190.0, "frontPip": True, "event": "melee-crossover"},
                {"id": "blue_m2", "team": "blue", "model": "blue_inf", "pos": [0.50, 0.32], "facingDeg": 270.0, "frontPip": True, "event": "near-blind-spot"},
                {"id": "blue_m3", "team": "blue", "model": "blue_inf", "pos": [0.31, 0.66], "facingDeg": 0.0, "frontPip": False, "event": "moved-east"},
                {"id": "blue_tank", "team": "blue", "model": "blue_tank", "pos": [0.29, 0.78], "facingDeg": 340.0, "frontPip": False},
                {"id": "blue_basilisk", "team": "blue", "model": "blue_basilisk", "pos": [0.20, 0.26], "facingDeg": 35.0, "frontPip": False},
                {"id": "red_arquitor", "team": "red", "model": "red_arquitor", "pos": [0.74, 0.30], "facingDeg": 170.0, "frontPip": False},
                {"id": "red_tank", "team": "red", "model": "red_tank", "pos": [0.64, 0.22], "facingDeg": 170.0, "frontPip": False},
                {"id": "red_reinf", "team": "red", "model": "red_steamtank", "pos": [0.85, 0.44], "facingDeg": 180.0, "frontPip": False, "event": "reinforcement"},
            ]
        else:
            # standard_ruins (note blue_m2 starts just north of Center L-Ruin so it realistically steps into blind spot in Turn 2!)
            turn1_defs = [
                {"id": "blue_m1", "team": "blue", "model": "blue_inf", "pos": [0.24, 0.48], "facingDeg": 20.0, "frontPip": True},
                {"id": "blue_m2", "team": "blue", "model": "blue_inf", "pos": [0.49, 0.23], "facingDeg": 270.0, "frontPip": True},
                {"id": "blue_m3", "team": "blue", "model": "blue_inf", "pos": [0.16, 0.60], "facingDeg": 0.0, "frontPip": False},
                {"id": "blue_tank", "team": "blue", "model": "blue_tank", "pos": [0.22, 0.84], "facingDeg": 35.0, "frontPip": False},
                {"id": "red_c1", "team": "red", "model": "red_inf", "pos": [0.34, 0.48], "facingDeg": 180.0, "frontPip": True},
                {"id": "red_c2", "team": "red", "model": "red_inf", "pos": [0.74, 0.42], "facingDeg": 210.0, "frontPip": True},
                {"id": "red_dread", "team": "red", "model": "red_dread", "pos": [0.80, 0.24], "facingDeg": 160.0, "frontPip": False},
                {"id": "red_tank", "team": "red", "model": "red_tank", "pos": [0.64, 0.20], "facingDeg": 145.0, "frontPip": False},
            ]
            turn2_defs = [
                {"id": "blue_m1", "team": "blue", "model": "blue_inf", "pos": [0.35, 0.48], "facingDeg": 15.0, "frontPip": True, "event": "melee-crossover"},
                {"id": "red_c1", "team": "red", "model": "red_inf", "pos": [0.23, 0.48], "facingDeg": 185.0, "frontPip": True, "event": "melee-crossover"},
                {"id": "blue_m2", "team": "blue", "model": "blue_inf", "pos": [0.49, 0.30], "facingDeg": 270.0, "frontPip": True, "event": "near-blind-spot"},
                {"id": "blue_m3", "team": "blue", "model": "blue_inf", "pos": [0.30, 0.62], "facingDeg": 8.0, "frontPip": False, "event": "moved-east"},
                {"id": "blue_tank", "team": "blue", "model": "blue_tank", "pos": [0.26, 0.80], "facingDeg": 325.0, "frontPip": False},
                {"id": "red_c2", "team": "red", "model": "red_inf", "pos": [0.68, 0.46], "facingDeg": 165.0, "frontPip": True},
                {"id": "red_dread", "team": "red", "model": "red_dread", "pos": [0.76, 0.28], "facingDeg": 140.0, "frontPip": False},
                {"id": "red_tank", "team": "red", "model": "red_tank", "pos": [0.62, 0.22], "facingDeg": 170.0, "frontPip": False},
                {"id": "blue_reinf", "team": "blue", "model": "blue_dread", "pos": [0.15, 0.82], "facingDeg": 45.0, "frontPip": False, "event": "reinforcement"},
                {"id": "red_reinf", "team": "red", "model": "red_inf", "pos": [0.86, 0.50], "facingDeg": 180.0, "frontPip": True, "event": "reinforcement"},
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
    print(f"[blender-bench] Rendered '{spec['id']}' in {time.time() - t0:.1f}s -> {sc_dir}", flush=True)


def main():
    args = parse_args()
    manifest = json.loads(Path(args.assets).read_text(encoding="utf-8"))
    selected = SCENARIOS if args.scenarios == "all" else [
        s for s in SCENARIOS if s["id"] in {x.strip() for x in args.scenarios.split(",")}
    ]
    Path(args.out).mkdir(parents=True, exist_ok=True)
    for spec in selected:
        render_scenario(spec, manifest, args.out, args.width, args.height, args.samples)


if __name__ == "__main__":
    main()
