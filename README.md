# Video → Animation

Turn an ordinary video of a person into a **game-ready FBX animation**: body and fingers, put straight onto your own character's skeleton. You can load a clip or record one from the webcam. A local web UI shows the source video next to the 3D result. Everything runs on your Windows PC with an NVIDIA GPU.

Built on [GVHMR](https://github.com/zju3dv/GVHMR) (SIGGRAPH Asia 2024, *World-Grounded Human Motion Recovery via Gravity-View Coordinates*), plus MediaPipe for the hands and Blender for the FBX export.

> The UI text is in Russian. The code and this README are in English.

## What you get

- **Video → FBX.** Drop an mp4/mov/webm and get an FBX clip named after the video. It plays in Unity, Unreal or Blender.
- **Your character's skeleton.** Upload any character FBX. Its bones are matched to the motion by name (Mixamo, Synty, Polytope, Biped, Unity-style) and the clip is exported on that skeleton. Without a character, a standard humanoid skeleton (Mixamo names) is used.
- **Fingers.** An optional pass runs MediaPipe Hands on crops around the wrists and turns 21 hand points into finger bends.
- **Webcam recording.** Count down, record and review the take, then send it to the queue. Two capture modes:
  - **через браузер** (the browser takes the camera);
  - **через Windows** (the server grabs the camera with ffmpeg/DirectShow). Use this when the browser cannot open the camera. The UI switches to it automatically.
- **Side-by-side preview.** The video and the animated character (three.js) play in sync. You can loop, play in place, orbit and zoom.
- **Queue and history.** Search past clips; download FBX or BVH; re-export to another skeleton in seconds (the heavy results are cached).
- **Handheld camera.** Tick «Камера двигалась» and camera motion is estimated, so the walk stays in world space.

## Pipeline

| # | Stage (UI) | What happens | Neural network |
|---|---|---|---|
| 1 | 30 fps | Resample the clip to 30 fps (ffmpeg) | — |
| 2 | Человек и суставы | Detect and track the person | **YOLOv8x** |
| 3 | Человек и суставы | 17 COCO body keypoints per frame | **ViTPose-H** |
| 4 | Человек и суставы | Per-frame body appearance/pose features | **HMR2.0** (ViT) |
| 5 | 3D-движение | World-grounded SMPL-X motion: bone rotations and root trajectory, gravity-aligned | **GVHMR** (transformer) |
| 6 | Пальцы *(optional)* | 21 landmarks per hand on wrist crops → 9 bend angles per hand | **MediaPipe Hands** |
| 7 | Скелет | SMPL-X skeleton → BVH | — |
| 8 | FBX | Blender (headless) retargets onto your rig, adds the finger bends, writes the FBX | — |

Re-exporting to another skeleton reruns only steps 7–8.

## Requirements

- Windows 10/11, an NVIDIA GPU with 8 GB or more and a CUDA 12.x driver.
- [Python 3.10](https://www.python.org/downloads/) with the `py` launcher, [Node.js 18+](https://nodejs.org), and [ffmpeg](https://ffmpeg.org) on `PATH` (`winget install Gyan.FFmpeg`).
- About 15 GB of disk space: the environments take ~6 GB, the weights ~5 GB, and Blender ~1 GB.

## Setup

```powershell
git clone https://github.com/pervirokim/video-to-animation
cd video-to-animation
powershell -ExecutionPolicy Bypass -File setup.ps1
```

`setup.ps1` does the following:
- creates `.venv` (torch 2.3 + CUDA 12.1, GVHMR) and `.venv-hands` (MediaPipe);
- downloads the MediaPipe hand model and a portable Blender 4.2 LTS into `Blender/`;
- installs three.js for the web UI;
- makes a localhost HTTPS certificate.

### Weights

These files are licensed, so they are not in the repo. Download them yourself and put them in a `downloads/` folder:

| File | Where |
|---|---|
| `SMPLX_NEUTRAL.npz` (or the SMPL-X zip) | Register at [smpl-x.is.tue.mpg.de](https://smpl-x.is.tue.mpg.de/), then download "SMPL-X v1.1 (NPZ+PKL)" |
| `gvhmr_siga24_release.ckpt`, `epoch=10-step=25000.ckpt` (HMR2), `vitpose-h-multi-coco.pth`, `yolov8x.pt` | The [GVHMR Google Drive](https://drive.google.com/drive/folders/1eebJ13FUEXrKBawHpJroW0sNSxLjh9xD) (folders gvhmr, hmr2, vitpose, yolo) |

Then:

```powershell
.venv\Scripts\python.exe tools\video2fbx\place_downloads.py
```

It moves them into `inputs/checkpoints/` and prints `READY` or what is still missing.

## Use

**Web UI:** run `web-ui.bat` and open https://localhost:7878. Then drag a video in or press «● Записать с вебкамеры». The options:
- «Камера двигалась» — the camera was handheld;
- «Пальцы» — add the finger pass;
- «Скелет» — the target skeleton; «+ свой FBX» uploads your character.

To make the browser trust the HTTPS certificate once:

```powershell
Import-Certificate -FilePath web\certs\localhost.cer -CertStoreLocation Cert:\CurrentUser\Root
```

**Command line** (batch over `videos/`, results go to `fbx/`):

```powershell
.venv\Scripts\python.exe tools\video2fbx\video2fbx.py --hands --rig rigs\MyHero.fbx
```

Add `--moving-cam` for a handheld camera. `video2fbx.bat` does the same with default options.

**In Unity:** open the FBX's Rig tab and set Animation Type → Humanoid, Avatar Definition → Copy From Other Avatar, then pick your character's avatar. For the standard humanoid skeleton, use Create From This Model.

### Tips for good results

- The whole body is in frame, head to feet, 2–4 m from the camera.
- The camera is on a tripod at waist height (or tick «Камера двигалась»).
- Good light and plain clothes. For fingers, keep the hands visible and not too small.

## Repository layout

```
tools/video2fbx/      the pipeline: video2fbx.py (stages), gvhmr_to_bvh.py, hands_extract.py,
                      retarget_blender.py / bvh_to_fbx_blender.py (run inside Blender), place_downloads.py
web/                  server.js (queue, API, HTTPS), syscam.js (server-side webcam), public/ (UI, three.js preview)
hmr4d/, tools/demo/   GVHMR (upstream code; see docs/GVHMR_README.md)
third-party/pytorch3d_lite/   the pure-torch part of pytorch3d GVHMR needs (pytorch3d does not build on Windows)
rigs/                 your character FBX files (not committed)
setup.ps1, web-ui.bat, video2fbx.bat
```

Environment variables for the web server:
- `PORT` (default 7878);
- `GVHMR_DEFAULT_RIG` — an FBX in `rigs/` to preselect;
- `GVHMR_CAM_TEST=1` — use a synthetic test pattern instead of a real camera, for development.

## License and credits

This project is a derivative of **GVHMR** and is released under the same terms (see [LICENSE](LICENSE)): **education, research and non-profit use only, no commercial use**, and modifications must stay open-source. For commercial licensing of GVHMR, contact its authors.

The components keep their own licenses:
- [GVHMR](https://github.com/zju3dv/GVHMR) (ZJU 3DV);
- [HMR2.0 / 4DHumans](https://github.com/shubham-goel/4D-Humans);
- [ViTPose](https://github.com/ViTAE-Transformer/ViTPose);
- [Ultralytics YOLOv8](https://github.com/ultralytics/ultralytics) (AGPL-3.0);
- [SMPL-X](https://smpl-x.is.tue.mpg.de/) (non-commercial model license);
- [MediaPipe](https://github.com/google-ai-edge/mediapipe) (Apache-2.0);
- [PyTorch3D](https://github.com/facebookresearch/pytorch3d) subset (BSD, `third-party/pytorch3d_lite/LICENSE-pytorch3d`);
- [three.js](https://threejs.org) (MIT);
- [Blender](https://www.blender.org) (GPL, downloaded at setup, not bundled).

If you use this in research, please cite GVHMR:

```bibtex
@inproceedings{shen2024gvhmr,
  title={World-Grounded Human Motion Recovery via Gravity-View Coordinates},
  author={Shen, Zehong and Pi, Huaijin and Xia, Yan and Cen, Zhi and Peng, Sida and Hu, Zechen and Bao, Hujun and Hu, Ruizhen and Zhou, Xiaowei},
  booktitle={SIGGRAPH Asia Conference Proceedings},
  year={2024}
}
```
