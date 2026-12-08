"""
Blender (headless): BVH -> FBX for Unity.   blender -b --factory-startup --python bvh_to_fbx_blender.py -- in.bvh out.fbx

Armature only, no leaf bones, one baked take named after the file. Axes: Y up, -Z forward on both sides, so the BVH's
+Z-facing hero faces Unity's +Z (forward) after import.
"""
import sys
from pathlib import Path

import bpy

argv = sys.argv[sys.argv.index("--") + 1:]
src, dst = Path(argv[0]), Path(argv[1])

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_anim.bvh(filepath=str(src), axis_forward="-Z", axis_up="Y", global_scale=1.0, rotate_mode="NATIVE",
                        use_fps_scale=False, update_scene_fps=True, update_scene_duration=True)
arm = next(o for o in bpy.context.scene.objects if o.type == "ARMATURE")
arm.name = "Armature"
if arm.animation_data and arm.animation_data.action:
    arm.animation_data.action.name = src.stem
bpy.context.scene.name = src.stem  # the FBX take (Unity's clip name) is the scene's name
# The BVH importer only lengthens the scene (default 250 frames): set it from the motion, or short clips get a frozen tail.
if arm.animation_data and arm.animation_data.action:
    bpy.context.scene.frame_start, bpy.context.scene.frame_end = (int(round(x)) for x in arm.animation_data.action.frame_range)

dst.parent.mkdir(parents=True, exist_ok=True)
bpy.ops.export_scene.fbx(filepath=str(dst), object_types={"ARMATURE"}, add_leaf_bones=False, use_armature_deform_only=False,
                         bake_anim=True, bake_anim_use_all_actions=False, bake_anim_use_nla_strips=False,
                         bake_anim_simplify_factor=0.0, axis_forward="-Z", axis_up="Y",
                         apply_scale_options="FBX_SCALE_UNITS", primary_bone_axis="Y", secondary_bone_axis="X")
print(f"[blender] wrote {dst}")
