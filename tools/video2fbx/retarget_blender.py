"""
Blender (headless): put the GVHMR motion (BVH, SMPL skeleton) onto YOUR character's skeleton and export an FBX whose
bones, hierarchy and rest pose are exactly the character's — so in Unity it imports with
Avatar Definition = Copy From Other Avatar (the hero's avatar), no retarget setup.

    blender -b --factory-startup --python retarget_blender.py -- motion.bvh target_rig.fbx out.fbx [hands.npz]

How: the target's bones are matched to the 22 SMPL bones by name (Synty / Mixamo / Polytope / Biped / Unity-style
names are recognised). A "reference pose" of the target is built first: each mapped bone is swung so that it points
where the SMPL rest-pose bone points (this removes A-pose vs T-pose differences). Then every frame each mapped bone
gets the SMPL bone's world rotation change since rest, applied on top of the reference pose. Unmapped bones (fingers,
twist, root, props) keep their rest pose. The hips travel is scaled by the leg-length ratio, so feet do not slide on a
shorter or taller character.

Fingers (optional hands.npz from hands_extract.py): GVHMR has no fingers, so the bend of each finger joint seen by
MediaPipe is added on top: every joint of the thumb, index and the other fingers is turned about its hinge axis
(across the finger, towards the palm) by the seen bend minus the bend the rig already has at rest.
"""
import math
import re
import sys
from pathlib import Path

import bpy
from mathutils import Matrix, Quaternion, Vector

argv = sys.argv[sys.argv.index("--") + 1:]
bvh_path, rig_path, out_path = Path(argv[0]), Path(argv[1]), Path(argv[2])
hands_path = Path(argv[3]) if len(argv) > 3 and argv[3] else None

# SMPL bone -> name patterns of the same bone in common rigs (matched case-insensitively against the whole name,
# after stripping namespaces like "mixamorig:" and "Bip001 ").
SIDE = {"L": r"(l|left)", "R": r"(r|right)"}


def pats(core, side=None):
    if side is None:
        return [rf"^{core}$"]
    s = SIDE[side]
    return [rf"^{s}[_ .]?{core}$", rf"^{core}[_ .]?{s}$"]


MAP = {
    "Hips": pats(r"(hips|pelvis|hip)"),
    "Spine": pats(r"(spine|spine_?0?1|spine1)"),
    "Spine1": pats(r"(spine_?0?2|spine2|chest)"),
    "Spine2": pats(r"(spine_?0?3|spine3|upper_?chest)"),
    "Neck": pats(r"(neck|neck_?0?1|neck1)"),
    "Head": pats(r"head"),
}
for S in ("L", "R"):
    MAP[f"{'Left' if S == 'L' else 'Right'}Shoulder"] = pats(r"(clavicle|shoulder|collar)", S)
    MAP[f"{'Left' if S == 'L' else 'Right'}Arm"] = pats(r"(upper_?arm|arm|shoulder)", S)
    MAP[f"{'Left' if S == 'L' else 'Right'}ForeArm"] = pats(r"(fore_?arm|lower_?arm|elbow)", S)
    MAP[f"{'Left' if S == 'L' else 'Right'}Hand"] = pats(r"(hand|wrist)", S)
    MAP[f"{'Left' if S == 'L' else 'Right'}UpLeg"] = pats(r"(up_?leg|upper_?leg|thigh|hip)", S)
    MAP[f"{'Left' if S == 'L' else 'Right'}Leg"] = pats(r"(leg|lower_?leg|calf|knee|shin)", S)
    MAP[f"{'Left' if S == 'L' else 'Right'}Foot"] = pats(r"(foot|ankle)", S)
    MAP[f"{'Left' if S == 'L' else 'Right'}ToeBase"] = pats(r"(toe_?base|toes?|ball)", S)

# Order matters where one pattern could catch two bones (Synty "Shoulder_L" is the upper arm, "Clavicle_L" the shoulder).
ORDER = ["Hips", "Spine", "Spine1", "Spine2", "Neck", "Head",
         "LeftShoulder", "LeftArm", "LeftForeArm", "LeftHand", "RightShoulder", "RightArm", "RightForeArm", "RightHand",
         "LeftUpLeg", "LeftLeg", "LeftFoot", "LeftToeBase", "RightUpLeg", "RightLeg", "RightFoot", "RightToeBase"]


def clean(name):
    n = name.split(":")[-1]
    n = re.sub(r"^(bip0?0?1|bip01|b)[ _]", "", n, flags=re.I)
    return n.strip().lower()


def auto_map(arm):
    names = [b.name for b in arm.data.bones]
    used, result = set(), {}
    # Clavicles first so "Shoulder_L" (Synty upper arm) is not taken by LeftShoulder when a Clavicle exists.
    has_clav = any(re.search(r"clavicle|collar", clean(n)) for n in names)
    for smpl in ORDER:
        patterns = MAP[smpl]
        if has_clav and smpl.endswith("Shoulder"):
            patterns = [p.replace("(clavicle|shoulder|collar)", "(clavicle|collar)") for p in patterns]
        if smpl in ("LeftUpLeg", "RightUpLeg"):
            patterns = [p.replace("|hip)", ")") for p in patterns] + patterns
        for p in patterns:
            hit = next((n for n in names if n not in used and re.match(p, clean(n), re.I)), None)
            if hit:
                result[smpl] = hit
                used.add(hit)
                break
    return result


# ---------- scene ----------
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.fbx(filepath=str(rig_path), automatic_bone_orientation=False, ignore_leaf_bones=False)
tgt = next(o for o in bpy.context.scene.objects if o.type == "ARMATURE")
for o in list(bpy.context.scene.objects):  # keep only the skeleton: the FBX we write carries bones + animation only
    if o is not tgt and o.parent is not tgt:
        pass
if tgt.animation_data:
    tgt.animation_data_clear()
before = set(bpy.context.scene.objects)
bpy.ops.import_anim.bvh(filepath=str(bvh_path), axis_forward="-Z", axis_up="Y", global_scale=1.0, rotate_mode="NATIVE",
                        use_fps_scale=False, update_scene_fps=True, update_scene_duration=True)
src = next(o for o in bpy.context.scene.objects if o not in before and o.type == "ARMATURE")
scene = bpy.context.scene
# The BVH importer only ever lengthens the scene (the empty scene is 250 frames): a shorter clip would be baked with a
# frozen tail. Take the range from the motion itself.
scene.frame_start, scene.frame_end = (int(round(x)) for x in src.animation_data.action.frame_range)

bone_map = auto_map(tgt)
missing = [s for s in ORDER if s not in bone_map]
print("[retarget] map:", ", ".join(f"{k}->{v}" for k, v in bone_map.items()))
if missing:
    print("[retarget] not found on the target (kept at rest):", ", ".join(missing))
for must in ("Hips", "LeftUpLeg", "RightUpLeg", "LeftLeg", "RightLeg"):
    if must not in bone_map:
        sys.exit(f"[retarget] the target rig has no recognisable {must}; bones are: {[b.name for b in tgt.data.bones]}")

# World-space rest matrices.
W_src, W_tgt = src.matrix_world, tgt.matrix_world


def rest_world(obj, bone):
    return obj.matrix_world @ bone.matrix_local


def quat(m):
    return m.to_quaternion().normalized()


# Reference pose of the target: swing every mapped bone (parents first) so it points like the SMPL rest bone.
child_of = {}
for smpl, name in bone_map.items():
    child_of[name] = smpl
tgt_bones = [b for b in tgt.data.bones]  # Blender lists bones parents-first
src_dir = {}
for b in src.data.bones:
    h, t = W_src @ b.head_local, W_src @ b.tail_local
    src_dir[b.name] = (t - h).normalized()

# The SMPL bone "direction" for alignment is towards its (first) mapped child, else its own head->tail.
SMPL_NEXT = {"Hips": "Spine", "Spine": "Spine1", "Spine1": "Spine2", "Spine2": "Neck", "Neck": "Head",
             "LeftShoulder": "LeftArm", "LeftArm": "LeftForeArm", "LeftForeArm": "LeftHand",
             "RightShoulder": "RightArm", "RightArm": "RightForeArm", "RightForeArm": "RightHand",
             "LeftUpLeg": "LeftLeg", "LeftLeg": "LeftFoot", "LeftFoot": "LeftToeBase",
             "RightUpLeg": "RightLeg", "RightLeg": "RightFoot", "RightFoot": "RightToeBase"}


def head_w(obj, name):
    return obj.matrix_world @ obj.data.bones[name].head_local


ref_q = {}      # target bone name -> world rotation in the reference pose
accum = {}      # target bone name -> world swing applied so far (inherited by children)
for b in tgt_bones:
    parent_swing = accum.get(b.parent.name, Quaternion()) if b.parent else Quaternion()
    rest_q = quat(rest_world(tgt, b))
    q = parent_swing @ rest_q
    smpl = child_of.get(b.name)
    swing = parent_swing
    if smpl and smpl in SMPL_NEXT and SMPL_NEXT[smpl] in bone_map and smpl != "Hips":
        nxt = bone_map[SMPL_NEXT[smpl]]
        # current (already parent-swung) direction of the target segment
        p0 = head_w(tgt, b.name)
        p1 = head_w(tgt, nxt)
        piv = head_w(tgt, b.name)
        cur = parent_swing @ (p1 - p0)
        want = head_w(src, SMPL_NEXT[smpl]) - head_w(src, smpl)
        if cur.length > 1e-6 and want.length > 1e-6:
            extra = cur.normalized().rotation_difference(want.normalized())
            swing = extra @ parent_swing
            q = extra @ q
    ref_q[b.name] = q
    accum[b.name] = swing

# Leg length ratio for the hips travel.
def leg_len(obj, up, low, foot):
    return (head_w(obj, up) - head_w(obj, low)).length + (head_w(obj, low) - head_w(obj, foot)).length


ratio = leg_len(tgt, bone_map["LeftUpLeg"], bone_map["LeftLeg"], bone_map.get("LeftFoot", bone_map["LeftLeg"])) / \
        max(1e-6, leg_len(src, "LeftUpLeg", "LeftLeg", "LeftFoot"))
src_hips_rest = head_w(src, "Hips")
tgt_hips_rest = head_w(tgt, bone_map["Hips"])
print(f"[retarget] leg ratio {ratio:.3f}")

# ---------- fingers ----------
DOWN = Vector((0.0, 0.0, -1.0))  # palm side: rigs are authored in T/A-pose with palms down (Blender world, Z up)


def finger_chains(hand_name):
    """{'thumb'|'index'|'rest': [[bone names of one finger, base -> tip], ...]} under the hand bone."""
    out = {"thumb": [], "index": [], "rest": []}
    for c in tgt.data.bones[hand_name].children:
        n = clean(c.name)
        kind = "thumb" if "thumb" in n else "index" if "index" in n else             "rest" if re.search(r"middle|ring|pinky|little|finger", n) else None
        if not kind:
            continue
        chain, b = [], c
        while b is not None and len(chain) < 4:
            chain.append(b.name)
            b = b.children[0] if len(b.children) == 1 else next(
                (k for k in b.children if re.sub(r"\d", "", clean(k.name)) == re.sub(r"\d", "", clean(b.name))), None)
        out[kind].append(chain)
    return out


finger_joint = {}  # bone -> (side 0/1, column in the 9 hand angles, rest bend, hinge axis in the reference pose)
hands = None
if hands_path and hands_path.exists():
    import numpy as np
    hands = np.load(hands_path)["angles"]
    for side, key in ((0, "LeftHand"), (1, "RightHand")):
        hand = bone_map.get(key)
        if not hand:
            continue
        chains = finger_chains(hand)
        idx1 = [c[0] for c in chains["index"]]
        rest1 = [c[0] for c in chains["rest"]]
        palm = None
        if idx1 and rest1:
            a, b = head_w(tgt, idx1[0]), head_w(tgt, rest1[0])
            palm = (a + b) / 2 + DOWN * (a - b).length * 0.5
        for kind, col0 in (("thumb", 0), ("index", 3), ("rest", 6)):
            for chain in chains[kind]:
                for j, name in enumerate(chain[:3]):
                    prev = head_w(tgt, hand if j == 0 else chain[j - 1])
                    here = head_w(tgt, name)
                    nxt = head_w(tgt, chain[j + 1]) if j + 1 < len(chain) else None
                    inc = here - prev
                    d = (nxt - here) if nxt is not None else inc
                    rest_bend = inc.angle(d) if nxt is not None and inc.length > 1e-6 and d.length > 1e-6 else 0.0
                    if kind == "thumb" and palm is not None:
                        want = palm - here
                    else:
                        want = DOWN.copy()
                    dn = d.normalized()
                    want = want - dn * want.dot(dn)
                    if want.length < 1e-6:
                        continue
                    axis = dn.cross(want.normalized()).normalized()  # turning d about this axis moves it towards the palm
                    axis_ref = accum.get(hand, Quaternion()) @ axis
                    finger_joint[name] = (side, col0 + j, rest_bend, axis_ref)
    print(f"[retarget] fingers: {len(finger_joint)} joints driven from the video")

# ---------- bake ----------
f0, f1 = scene.frame_start, scene.frame_end
action = bpy.data.actions.new(bvh_path.stem)
tgt.animation_data_create()
tgt.animation_data.action = action
for pb in tgt.pose.bones:
    pb.rotation_mode = "QUATERNION"
src_rest_q = {b.name: quat(rest_world(src, b)) for b in src.data.bones}
inv_tgt_world = W_tgt.inverted()

for f in range(f0, f1 + 1):
    scene.frame_set(f)
    desired_world = {}
    for b in tgt_bones:
        smpl = child_of.get(b.name)
        if smpl:
            src_now = quat(W_src @ src.pose.bones[smpl].matrix)
            delta = src_now @ src_rest_q[smpl].inverted()
            q = delta @ ref_q[b.name]
        else:
            # unmapped: follow the parent rigidly from the reference pose
            if b.parent and b.parent.name in desired_world:
                pq = desired_world[b.parent.name].to_quaternion()
                rp = pq @ ref_q[b.parent.name].inverted()
                q = rp @ ref_q[b.name]
                fj = finger_joint.get(b.name)
                if fj is not None and hands is not None:
                    side, col, rest_bend, axis_ref = fj
                    fi = min(f - f0, len(hands) - 1)
                    bend = max(-0.2, min(1.75, float(hands[fi, side, col]) - rest_bend))
                    q = Quaternion(rp @ axis_ref, bend) @ q
            else:
                q = ref_q[b.name]
        # position: hips from the motion, others from the parent chain (rest offsets)
        if b.parent is None or b.name == bone_map["Hips"] and b.parent.name not in desired_world:
            if b.name == bone_map["Hips"]:
                src_h = W_src @ src.pose.bones["Hips"].head
                pos = src_h * ratio  # the source stands on the floor at the origin; scaled by leg length the target does too
            else:
                pos = W_tgt @ b.head_local
        else:
            P = desired_world[b.parent.name]
            rest_rel = b.parent.matrix_local.inverted() @ b.matrix_local
            # where this bone's head sits given the parent's posed world matrix (rest offset, parent rotation)
            parent_rest_q = quat(rest_world(tgt, b.parent))
            pq = P.to_quaternion()
            offset_world = (W_tgt.to_3x3() @ (b.head_local - b.parent.head_local))
            pos = P.translation + (pq @ parent_rest_q.inverted()) @ offset_world
            if b.name == bone_map["Hips"]:
                src_h = W_src @ src.pose.bones["Hips"].head
                pos = src_h * ratio  # the source stands on the floor at the origin; scaled by leg length the target does too
        desired_world[b.name] = Matrix.Translation(pos) @ q.to_matrix().to_4x4()

    # world -> armature space -> local basis (parents first, so no depsgraph updates are needed)
    pose_arm = {}
    for b in tgt_bones:
        pb = tgt.pose.bones[b.name]
        M = inv_tgt_world @ desired_world[b.name]
        # keep the bone's rest scale (FBX rigs often carry 100x / 0.01 scales)
        M = Matrix.Translation(M.translation) @ M.to_quaternion().to_matrix().to_4x4() @ \
            Matrix.Diagonal(b.matrix_local.to_scale()).to_4x4()
        if b.parent:
            basis = (pose_arm[b.parent.name] @ b.parent.matrix_local.inverted() @ b.matrix_local).inverted() @ M
        else:
            basis = b.matrix_local.inverted() @ M
        pose_arm[b.name] = M
        loc, rot, _ = basis.decompose()
        pb.rotation_quaternion = rot
        pb.location = loc
        pb.keyframe_insert("rotation_quaternion", frame=f, group=b.name)
        if b.name == bone_map["Hips"] or b.parent is None:
            pb.keyframe_insert("location", frame=f, group=b.name)

# ---------- export: the target armature only ----------
# Rigs like Synty name both hands' fingers the same ("Thumb_01"); Blender made the second one "Thumb_01.001", Unity
# calls it "Thumb_01 1" (and so does the hero's avatar). Use Unity's name so Copy From Other Avatar finds every bone.
names = {b.name for b in tgt.data.bones}
for b in list(tgt.data.bones):
    m = re.match(r"^(.*)\.(\d{3})$", b.name)
    if m and m.group(1) in names:
        b.name = f"{m.group(1)} {int(m.group(2))}"
bpy.data.objects.remove(src, do_unlink=True)
for o in list(scene.objects):
    o.select_set(o == tgt)
bpy.context.view_layer.objects.active = tgt
scene.name = bvh_path.stem
out_path.parent.mkdir(parents=True, exist_ok=True)
bpy.ops.export_scene.fbx(filepath=str(out_path), use_selection=True, object_types={"ARMATURE"}, add_leaf_bones=False,
                         bake_anim=True, bake_anim_use_all_actions=False, bake_anim_use_nla_strips=False,
                         bake_anim_simplify_factor=0.0, axis_forward="-Z", axis_up="Y",
                         apply_scale_options="FBX_SCALE_UNITS", primary_bone_axis="Y", secondary_bone_axis="X")
print(f"[retarget] wrote {out_path}")
