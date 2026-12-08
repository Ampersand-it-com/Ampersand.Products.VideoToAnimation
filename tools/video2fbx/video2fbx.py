"""
Video -> FBX animation for Unity (Humanoid), fully local.

    .venv\\Scripts\\python.exe tools\\video2fbx\\video2fbx.py [--in videos] [--out fbx] [--moving-cam] [--f-mm 24]

For every video in --in: resample to 30 fps -> GVHMR (YOLO track, ViTPose, ViT features, GVHMR) -> SMPL-X body motion
-> BVH (22-bone skeleton with Mixamo-style names, so Unity's Humanoid maps it by itself) -> Blender (headless) -> FBX.
Results already computed for a video are reused (delete outputs/video2fbx/<name> to redo one).
The mesh preview render of the original demo is skipped: it needs pytorch3d's CUDA rasterizer, not built on Windows.
"""
import argparse
import subprocess
import sys
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
VIDEO_EXT = {".mp4", ".mov", ".avi", ".mkv", ".m4v", ".webm"}
BLENDER = ROOT / "Blender" / "blender.exe"  # portable Blender 4.2 LTS inside the project
HANDS_VENV = ROOT / ".venv-hands"  # MediaPipe lives in its own env (no torch there)


def venv_python(venv: Path):
    """(exe, env) to run a venv's Python like its Scripts/python.exe stub does, without the stub (it can fail with
    "No Python at ..." from some consoles): the base interpreter from pyvenv.cfg + __PYVENV_LAUNCHER__."""
    import os
    import re
    stub = venv / "Scripts" / "python.exe"
    env = dict(os.environ)
    try:
        home = re.search(r"^\s*home\s*=\s*(.+?)\s*$", (venv / "pyvenv.cfg").read_text(encoding="utf-8"), re.M).group(1).strip('"')
        base = Path(home) / "python.exe"
        if base.exists():
            env["__PYVENV_LAUNCHER__"] = str(stub)
            return str(base), env
    except (OSError, AttributeError):
        pass
    env.pop("__PYVENV_LAUNCHER__", None)
    return str(stub), env


def stage(key: str):
    # Machine-readable progress marker for the web UI (web/server.js): "@@STAGE <key>".
    print(f"@@STAGE {key}", flush=True)


def stub_renderer():
    # tools/demo/demo.py imports the pytorch3d mesh renderer at module level; only its preprocess is used here.
    stub = types.ModuleType("hmr4d.utils.vis.renderer")
    stub.Renderer = stub.get_global_cameras_static = stub.get_ground_params_from_points = None
    sys.modules["hmr4d.utils.vis.renderer"] = stub


def resample_30fps(src: Path, dst: Path):
    # GVHMR assumes 30 fps (its demo copies frames as-is into a 30 fps file, so a 60 fps phone video would play at half speed).
    if dst.exists():
        return
    dst.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(src), "-r", "30", "-an",
                    "-c:v", "libx264", "-crf", "17", "-pix_fmt", "yuv420p", str(dst)], check=True)


def run_gvhmr(video30: Path, out_root: Path, static_cam: bool, f_mm):
    import torch
    import hydra
    from hydra import initialize_config_module, compose
    from hmr4d.configs import register_store_gvhmr
    from hmr4d.utils.net_utils import detach_to_cpu
    stub_renderer()
    sys.path.insert(0, str(ROOT / "tools" / "demo"))
    import demo  # noqa: E402  (GVHMR's own preprocess, reused as is)

    name = video30.stem
    overrides = [f"video_name={name}", f"static_cam={static_cam}", "verbose=False", "use_dpvo=False",
                 f"output_root={out_root.as_posix()}"]
    if f_mm:
        overrides.append(f"f_mm={f_mm}")
    with initialize_config_module(version_base="1.3", config_module="hmr4d.configs"):
        register_store_gvhmr()
        cfg = compose(config_name="demo", overrides=overrides)
    Path(cfg.preprocess_dir).mkdir(parents=True, exist_ok=True)
    if not Path(cfg.video_path).exists():
        import shutil
        shutil.copyfile(video30, cfg.video_path)

    stage("preprocess")
    demo.run_preprocess(cfg)
    stage("gvhmr")
    if not Path(cfg.paths.hmr4d_results).exists():
        data = demo.load_data_dict(cfg)
        model = hydra.utils.instantiate(cfg.model, _recursive_=False)
        model.load_pretrained_model(cfg.ckpt_path)
        model = model.eval().cuda()
        with torch.no_grad():
            pred = detach_to_cpu(model.predict(data, static_cam=static_cam))
        torch.save(pred, cfg.paths.hmr4d_results)
        del model
        torch.cuda.empty_cache()
    return Path(cfg.paths.hmr4d_results)


def run_hands(res: Path) -> Path:
    """Finger bends from the clip (MediaPipe, see hands_extract.py), cached next to the GVHMR result."""
    work = res.parent
    out = work / "hands.npz"
    if out.exists():
        print("[hands] cached", flush=True)
        return out
    import numpy as np
    import torch
    vitpose = torch.load(work / "preprocess" / "vitpose.pt").numpy()  # (F, 17, 3) COCO: 7/9 left elbow/wrist, 8/10 right
    kp = work / "arm_kp.npy"
    np.save(kp, vitpose[:, [7, 9, 8, 10]].astype(np.float32))
    # Streamed, so the web UI sees the "Кисти: N%|" progress; MediaPipe's own engine chatter is dropped.
    exe, env = venv_python(HANDS_VENV)
    p = subprocess.Popen([exe, str(Path(__file__).parent / "hands_extract.py"), str(work / "0_input_video.mp4"),
                          str(kp), str(out)], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                         encoding="utf-8", errors="replace", env=env)
    for line in p.stdout:
        line = line.rstrip()
        if line.startswith("[hands]") or "%|" in line or "Error" in line or "Traceback" in line:
            print(line, flush=True)
    if p.wait() != 0 or not out.exists():
        sys.exit(f"MediaPipe hands failed, exit {p.returncode}")
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--in", dest="inp", default=str(ROOT / "videos"), help="a video file or a folder of videos")
    ap.add_argument("--out", default=str(ROOT / "fbx"), help="folder for the .fbx (and .bvh) results")
    ap.add_argument("--moving-cam", action="store_true", help="the camera moved (handheld): estimate its rotation")
    ap.add_argument("--f-mm", type=int, default=None, help="35mm-equivalent focal length; phones' main lens ~24-26")
    ap.add_argument("--rig", default=None, help="an FBX with your character's skeleton: the motion is put onto it")
    ap.add_argument("--hands", action="store_true", help="fingers from MediaPipe Hands (needs --rig with finger bones)")
    args = ap.parse_args()

    import os
    os.chdir(ROOT)  # GVHMR configs and checkpoints use paths relative to the repo
    sys.path.insert(0, str(ROOT))
    sys.path.insert(0, str(Path(__file__).parent))
    from gvhmr_to_bvh import write_bvh

    inp, out = Path(args.inp), Path(args.out)
    videos = [inp] if inp.is_file() else sorted(p for p in inp.iterdir() if p.suffix.lower() in VIDEO_EXT)
    if not videos:
        sys.exit(f"No videos in {inp}")
    out.mkdir(parents=True, exist_ok=True)
    work = ROOT / "outputs" / "video2fbx"

    for v in videos:
        print(f"\n=== {v.name} ===", flush=True)
        video30 = work / "_30fps" / f"{v.stem}.mp4"
        stage("resample")
        resample_30fps(v, video30)
        res = run_gvhmr(video30, work, static_cam=not args.moving_cam, f_mm=args.f_mm)
        hands = None
        if args.hands:
            stage("hands")
            if args.rig:
                hands = run_hands(res)
            else:
                print("[hands] the standard humanoid has no finger bones: pick a character skeleton to get fingers", flush=True)
        bvh = out / f"{v.stem}.bvh"
        stage("bvh")
        write_bvh(res, bvh, fps=30)
        stage("fbx")
        fbx = out / f"{v.stem}.fbx"
        if args.rig:
            # On the user's own skeleton: same bones, hierarchy and rest pose as the character (Unity: Copy From Other Avatar).
            script, extra = "retarget_blender.py", [str(bvh), str(Path(args.rig).resolve()), str(fbx), str(hands or "")]
        else:
            script, extra = "bvh_to_fbx_blender.py", [str(bvh), str(fbx)]
        r = subprocess.run([str(BLENDER), "-b", "--factory-startup", "-noaudio", "--python",
                            str(Path(__file__).parent / script), "--", *extra], capture_output=True, text=True,
                           encoding="utf-8", errors="replace")
        for line in (r.stdout + r.stderr).splitlines():
            if line.startswith("[retarget]") or "Error" in line or "Traceback" in line:
                print(line, flush=True)
        if r.returncode != 0 or not fbx.exists():
            sys.exit(f"Blender failed ({script}), exit {r.returncode}")
        stage("done")
        print(f"[OK] {fbx}", flush=True)


if __name__ == "__main__":
    main()
