"""
GVHMR result (SMPL-X body params in a y-up world) -> BVH.

The skeleton is SMPL's 22 body joints with the person's own bone lengths (from the predicted betas), named like Mixamo so
Unity's Humanoid auto-maps every bone. SMPL rest pose is a T-pose with all joint frames aligned to the world, so the
SMPL local axis-angle rotations go into the BVH as they are (ZXY euler, intrinsic: R = Rz*Rx*Ry).

The clip is placed for a game: the hero starts at the origin facing +Z, and the soles touch y=0.
"""
from pathlib import Path

import numpy as np
import torch
from scipy.spatial.transform import Rotation as R

NAMES = ["Hips", "LeftUpLeg", "RightUpLeg", "Spine", "LeftLeg", "RightLeg", "Spine1", "LeftFoot", "RightFoot", "Spine2",
         "LeftToeBase", "RightToeBase", "Neck", "LeftShoulder", "RightShoulder", "Head", "LeftArm", "RightArm",
         "LeftForeArm", "RightForeArm", "LeftHand", "RightHand"]
PARENTS = [-1, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 9, 9, 12, 13, 14, 16, 17, 18, 19]
# End-site offsets (metres) for the leaf bones: head top, finger tips, toe tips.
END_SITES = {15: (0.0, 0.18, 0.02), 20: (0.16, 0.0, 0.0), 21: (-0.16, 0.0, 0.0), 10: (0.0, -0.02, 0.06),
             11: (0.0, -0.02, 0.06)}


def _smplx_model():
    from hmr4d.utils.smplx_utils import make_smplx
    return make_smplx("supermotion")


def load_motion(result_path: Path):
    pred = torch.load(result_path, map_location="cpu")
    p = {k: v.float() for k, v in pred["smpl_params_global"].items()}
    L = p["body_pose"].shape[0]
    betas = p["betas"].mean(0, keepdim=True)  # one body for the whole clip
    bm = _smplx_model()
    with torch.no_grad():
        rest = bm(betas=betas, global_orient=torch.zeros(1, 3), body_pose=torch.zeros(1, 63), transl=torch.zeros(1, 3))
        rest_j = rest.joints[0, :22].numpy()
        # Per-frame mesh, for the floor height and nothing else.
        out = bm(betas=betas.expand(L, -1), global_orient=p["global_orient"], body_pose=p["body_pose"],
                 transl=p["transl"])
        low = out.vertices[..., 1].min(dim=1).values.numpy()  # lowest vertex per frame
    orient = p["global_orient"].numpy()
    body = p["body_pose"].numpy().reshape(L, 21, 3)
    transl = p["transl"].numpy()
    return rest_j, orient, body, transl, low


def floor_track(low: np.ndarray, fps: int, window_s: float = 1.5) -> np.ndarray:
    """Per-frame floor height under the soles. GVHMR's world height drifts slowly over a long clip (the feet float up
    10-20 cm in 10 s), so the floor follows the lowest vertex: a rolling minimum over window_s (a jump shorter than that
    keeps its height, the grounded frames around it set the floor), then a moving average so the hips never pop."""
    L = len(low)
    half = max(1, int(window_s * fps / 2))
    rolling_min = np.array([low[max(0, i - half):i + half + 1].min() for i in range(L)])
    k = np.ones(2 * half + 1) / (2 * half + 1)
    padded = np.pad(rolling_min, half, mode="edge")
    return np.convolve(padded, k, mode="valid")


def write_bvh(result_path: Path, bvh_path: Path, fps: int = 30):
    rest_j, orient, body, transl, low = load_motion(result_path)
    L = orient.shape[0]

    # Face +Z at the first frame: yaw the whole clip around the vertical axis.
    fwd = R.from_rotvec(orient[0]).apply([0.0, 0.0, 1.0])
    yaw = np.arctan2(fwd[0], fwd[2])
    turn = R.from_euler("y", -yaw)
    root_rot = (turn * R.from_rotvec(orient)).as_rotvec()
    hips = turn.apply(transl + rest_j[0])  # SMPL rotates around the pelvis joint, then adds transl
    hips[:, [0, 2]] -= hips[0, [0, 2]]  # start at the origin
    hips[:, 1] -= floor_track(low, fps)

    local = np.concatenate([root_rot[:, None], body], axis=1)  # (L, 22, 3)
    euler = R.from_rotvec(local.reshape(-1, 3)).as_euler("ZXY", degrees=True).reshape(L, 22, 3)

    children = {i: [c for c, p in enumerate(PARENTS) if p == i] for i in range(22)}
    lines = ["HIERARCHY"]

    def joint(i, depth):
        pad = "  " * depth
        off = (0.0, 0.0, 0.0) if PARENTS[i] < 0 else rest_j[i] - rest_j[PARENTS[i]]
        head = "ROOT" if PARENTS[i] < 0 else "JOINT"
        lines.append(f"{pad}{head} {NAMES[i]}")
        lines.append(f"{pad}{{")
        lines.append(f"{pad}  OFFSET {off[0]:.6f} {off[1]:.6f} {off[2]:.6f}")
        if PARENTS[i] < 0:
            lines.append(f"{pad}  CHANNELS 6 Xposition Yposition Zposition Zrotation Xrotation Yrotation")
        else:
            lines.append(f"{pad}  CHANNELS 3 Zrotation Xrotation Yrotation")
        for c in children[i]:
            joint(c, depth + 1)
        if not children[i]:
            e = END_SITES.get(i, (0.0, 0.05, 0.0))
            lines.append(f"{pad}  End Site")
            lines.append(f"{pad}  {{")
            lines.append(f"{pad}    OFFSET {e[0]:.6f} {e[1]:.6f} {e[2]:.6f}")
            lines.append(f"{pad}  }}")
        lines.append(f"{pad}}}")

    joint(0, 0)
    order = []

    def walk(i):
        order.append(i)
        for c in children[i]:
            walk(c)

    walk(0)
    lines += ["MOTION", f"Frames: {L}", f"Frame Time: {1.0 / fps:.6f}"]
    for f in range(L):
        vals = [f"{hips[f, 0]:.6f}", f"{hips[f, 1]:.6f}", f"{hips[f, 2]:.6f}"]
        for i in order:
            z, x, y = euler[f, i]
            vals += [f"{z:.4f}", f"{x:.4f}", f"{y:.4f}"]
        lines.append(" ".join(vals))
    bvh_path.parent.mkdir(parents=True, exist_ok=True)
    bvh_path.write_text("\n".join(lines) + "\n")
    return bvh_path
