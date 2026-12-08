"""
Finger bends from the video with MediaPipe Hands (runs in its own env, .venv-hands — no torch there).

    .venv-hands\\Scripts\\python.exe hands_extract.py video30.mp4 arm_kp.npy out.npz

arm_kp.npy: (F, 4, 3) image points x, y, confidence of [left elbow, left wrist, right elbow, right wrist] from ViTPose
(the person's left/right). For every frame each hand is cut out around its wrist (extended along the forearm),
upscaled and given to the hand landmarker, so the hand is known by which wrist it came from and small hands in
wide shots are still found.

out.npz:
  angles (F, 2, 9) float32, radians — [left, right] x [thumb 1..3, index 1..3, rest-of-fingers 1..3]: the bend at
         each joint (angle between the bone coming in and the bone going out; 0 = straight). "Rest of fingers" is
         the mean of middle, ring and little finger (Synty heroes have one bone chain for the three).
  found  (F, 2) bool — the landmarker saw that hand in that frame.
Frames without a hand: short gaps are interpolated, long ones ease to a relaxed hand; then everything is smoothed.
"""
import sys
from pathlib import Path

import cv2
import numpy as np
from mediapipe import Image, ImageFormat
from mediapipe.tasks.python import BaseOptions, vision

ROOT = Path(__file__).resolve().parents[2]
MODEL = ROOT / "inputs" / "checkpoints" / "mediapipe" / "hand_landmarker.task"
CROP = 256          # px the hand crop is scaled to
MAX_GAP = 8         # frames: gaps up to this are interpolated, longer ones ease to the relaxed hand
SMOOTH = 5          # frames, centred moving average

# Joint triples (a, b, c): bend at b. MediaPipe: 0 wrist, thumb 1-4, index 5-8, middle 9-12, ring 13-16, little 17-20.
THUMB = [(0, 1, 2), (1, 2, 3), (2, 3, 4)]
INDEX = [(0, 5, 6), (5, 6, 7), (6, 7, 8)]
REST = [[(0, 9, 10), (9, 10, 11), (10, 11, 12)],
        [(0, 13, 14), (13, 14, 15), (14, 15, 16)],
        [(0, 17, 18), (17, 18, 19), (18, 19, 20)]]
# A relaxed hand, used where the hand is not seen for long (radians, same layout as the output).
RELAXED = np.radians([35, 15, 10, 20, 30, 15, 25, 35, 20]).astype(np.float32)


def bend(p, a, b, c):
    u, v = p[b] - p[a], p[c] - p[b]
    cos = np.dot(u, v) / max(1e-9, np.linalg.norm(u) * np.linalg.norm(v))
    return float(np.arccos(np.clip(cos, -1.0, 1.0)))


def hand_angles(p):
    out = [bend(p, *t) for t in THUMB] + [bend(p, *t) for t in INDEX]
    out += [float(np.mean([bend(p, *f[j]) for f in REST])) for j in range(3)]
    return out


def crop_box(elbow, wrist, w, h):
    fore = wrist[:2] - elbow[:2]
    length = float(np.linalg.norm(fore))
    centre = wrist[:2] + 0.35 * fore
    side = max(48.0, 1.3 * length)
    x0, y0 = centre - side / 2
    return x0, y0, side


def main():
    video, kp_path, out_path = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
    kp = np.load(kp_path)
    landmarker = vision.HandLandmarker.create_from_options(vision.HandLandmarkerOptions(
        base_options=BaseOptions(model_asset_path=str(MODEL)), running_mode=vision.RunningMode.IMAGE, num_hands=2,
        min_hand_detection_confidence=0.3, min_hand_presence_confidence=0.3))

    cap = cv2.VideoCapture(str(video))
    n = len(kp)
    angles = np.full((n, 2, 9), np.nan, np.float32)
    for f in range(n):
        ok, frame = cap.read()
        if not ok:
            break
        h, w = frame.shape[:2]
        for side in (0, 1):
            elbow, wrist = kp[f, 2 * side], kp[f, 2 * side + 1]
            if min(elbow[2], wrist[2]) < 0.3:
                continue
            x0, y0, s = crop_box(elbow, wrist, w, h)
            M = np.float32([[CROP / s, 0, -x0 * CROP / s], [0, CROP / s, -y0 * CROP / s]])
            crop = cv2.warpAffine(frame, M, (CROP, CROP), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT)
            res = landmarker.detect(Image(image_format=ImageFormat.SRGB, data=cv2.cvtColor(crop, cv2.COLOR_BGR2RGB)))
            if not res.hand_landmarks:
                continue
            # The hand whose wrist landmark is nearest this arm's wrist (the other hand may be in the crop too).
            wx, wy = (wrist[0] - x0) * CROP / s / CROP, (wrist[1] - y0) * CROP / s / CROP
            best = min(range(len(res.hand_landmarks)),
                       key=lambda i: (res.hand_landmarks[i][0].x - wx) ** 2 + (res.hand_landmarks[i][0].y - wy) ** 2)
            pts = np.array([[q.x, q.y, q.z] for q in res.hand_world_landmarks[best]], np.float32)
            angles[f, side] = hand_angles(pts)
        if f % 15 == 0 or f == n - 1:
            print(f"Кисти: {100 * (f + 1) // n}%|", flush=True)  # tqdm-like line: the web UI shows it as a percentage
    cap.release()

    found = ~np.isnan(angles[..., 0])
    for side in (0, 1):
        a = angles[:, side]
        idx = np.flatnonzero(found[:, side])
        if len(idx) == 0:
            a[:] = RELAXED
            continue
        # interpolate short gaps, relax long ones (and the ends)
        t = np.arange(n)
        filled = np.stack([np.interp(t, idx, a[idx, j]) for j in range(9)], 1)
        gap_long = np.zeros(n, bool)
        prev = -10 ** 9
        for i in list(idx) + [n + MAX_GAP + 1]:
            if i - prev - 1 > MAX_GAP:
                gap_long[max(0, prev + 1):min(n, i)] = True
            prev = i
        filled[gap_long] = RELAXED
        a[:] = filled
    k = np.ones(SMOOTH, np.float32) / SMOOTH
    pad = SMOOTH // 2
    for side in (0, 1):
        for j in range(9):
            col = np.pad(angles[:, side, j], pad, mode="edge")
            angles[:, side, j] = np.convolve(col, k, mode="valid")
    np.savez(out_path, angles=angles, found=found)
    print(f"[hands] seen: left {found[:, 0].mean():.0%}, right {found[:, 1].mean():.0%} of frames", flush=True)


if __name__ == "__main__":
    main()
