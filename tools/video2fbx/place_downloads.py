"""
Put the hand-downloaded files from the downloads folder (<repo>/downloads, or the path given) into GVHMR's
checkpoint folders and report what is still missing.

    .venv\\Scripts\\python.exe tools\\video2fbx\\place_downloads.py [downloads-folder]
"""
import shutil
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DL = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "downloads"
CK = ROOT / "inputs" / "checkpoints"
NEEDED = {
    "gvhmr_siga24_release.ckpt": CK / "gvhmr",
    "epoch=10-step=25000.ckpt": CK / "hmr2",
    "vitpose-h-multi-coco.pth": CK / "vitpose",
    "yolov8x.pt": CK / "yolo",
    "SMPLX_NEUTRAL.npz": CK / "body_models" / "smplx",
}


def main():
    for f in DL.glob("*"):
        if f.name in NEEDED:
            NEEDED[f.name].mkdir(parents=True, exist_ok=True)
            shutil.move(str(f), NEEDED[f.name] / f.name)
            print(f"placed {f.name}")
        elif f.suffix == ".zip" and "smplx" in f.name.lower():
            with zipfile.ZipFile(f) as z:
                for n in z.namelist():
                    if n.endswith("SMPLX_NEUTRAL.npz"):
                        target = NEEDED["SMPLX_NEUTRAL.npz"]
                        target.mkdir(parents=True, exist_ok=True)
                        (target / "SMPLX_NEUTRAL.npz").write_bytes(z.read(n))
                        print(f"placed SMPLX_NEUTRAL.npz from {f.name}")
    missing = [n for n, d in NEEDED.items() if not (d / n).exists()]
    print("READY" if not missing else "MISSING: " + ", ".join(missing))


if __name__ == "__main__":
    main()
