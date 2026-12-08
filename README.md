<div align="center">

<img src="docs/icon.png" width="72" alt="Ampersand Video to Animation icon">

# Ampersand Video → Animation

**Film a move, get an FBX. Body and fingers, on your own character, all on your PC.**

Drop in a video or record one from your webcam. Get a game-ready animation, retargeted onto your character's skeleton.
No mocap suit, no cloud, no subscription: five neural networks run locally on your NVIDIA GPU.

![License: non-commercial](https://img.shields.io/badge/license-non--commercial-8b6cff.svg)
![Windows](https://img.shields.io/badge/platform-Windows-5c6bc0.svg)
![GPU](https://img.shields.io/badge/GPU-NVIDIA%20CUDA%2012-3ccf8e.svg)
![Local](https://img.shields.io/badge/runs-locally-9098aa.svg)
![Output](https://img.shields.io/badge/output-FBX%20%C2%B7%20BVH-ffb648.svg)

<a href="docs/brag.mp4"><img src="docs/brag.jpg" width="820" alt="Watch the 20-second demo"></a>

<sub>▶ Click the image to watch the 20-second demo</sub>

</div>

---

## 👋 Welcome

Hi! Thanks for stopping by.

Good motion capture used to mean a suit, a studio, or a monthly bill. **Ampersand Video → Animation** turns a clip from your phone or webcam into an FBX that drops straight into Unity, Unreal or Blender. That covers the whole body moving in world space, plus the fingers. It runs on your own machine, so your footage never leaves it.

Under the hood it is [GVHMR](https://github.com/zju3dv/GVHMR) (SIGGRAPH Asia 2024) for world-grounded body motion, MediaPipe Hands for the fingers, and Blender for the retarget. All of it sits behind a small local web UI. Have a look around, open an issue, or send a pull request. 🙌

## 🎾 Example: a tennis serve

The demo clip from the GVHMR repository, run through this pipeline. On the left are the input video and the 2D joints the AI found; on the right, the FBX output: 3D motion in world space, ready for a character.

<p align="center">
  <a href="docs/tennis.mp4"><img src="docs/tennis.webp" width="880" alt="Tennis serve: input video with 2D joints on the left, the resulting 3D animation on the right"></a>
</p>

<p align="center"><sub>▶ Click for the full 10-second clip</sub></p>

## ✨ Features

- **Video → FBX.** Drop an mp4, mov or webm and get an FBX clip named after the video, plus a BVH.
- **Your character's skeleton.** Upload any character FBX. Bones are matched by name (Mixamo, Synty, Polytope, Biped, Unity-style) and the clip is exported on that skeleton. Without a character you get a standard humanoid with Mixamo names.
- **Fingers.** An optional pass runs MediaPipe Hands on crops around the wrists, turning 21 points per hand into finger bends.
- **Webcam recording.** Count down, record, review the take and send it to the queue. If the browser can't open the camera, the server grabs it through Windows (ffmpeg/DirectShow), and the UI switches over by itself.
- **Side-by-side preview.** The source video and the animated 3D result play in sync. You can loop, play in place, orbit and zoom.
- **Queue and history.** Search past clips, download FBX or BVH, and re-export onto another skeleton in seconds, because the heavy results are cached.
- **Handheld camera.** Tick «Камера двигалась» and camera motion is estimated, so a walk stays in world space.
- **Local and private.** Your videos are processed on your GPU and never uploaded anywhere.

<p align="center">
  <img src="docs/ui.jpg" width="49%" alt="The web UI: queue, processing stages, joints and 3D preview">
  <img src="docs/features.jpg" width="49%" alt="Fingers, webcam recording and retargeting onto your rig">
</p>

> The UI text is in Russian; the code and this README are in English.

## 🧠 How it works

| # | Stage | What happens | Neural network |
|---|---|---|---|
| 1 | 30 fps | Resample the clip to 30 fps (ffmpeg) | — |
| 2 | Person | Detect and track the person | **YOLOv8x** |
| 3 | Joints | 17 COCO body keypoints per frame | **ViTPose-H** |
| 4 | Body | Per-frame body pose and shape features | **HMR2.0** (ViT) |
| 5 | 3D motion | World-grounded SMPL-X motion: bone rotations and root path, gravity-aligned | **GVHMR** (transformer) |
| 6 | Fingers *(optional)* | 21 landmarks per hand → 9 bend angles per hand | **MediaPipe Hands** |
| 7 | Skeleton | SMPL-X skeleton → BVH | — |
| 8 | FBX | Headless Blender retargets onto your rig, adds the finger bends, writes the FBX | — |

Re-exporting to another skeleton reruns only steps 7–8.

## 🚀 Quick start

**You need:**
- Windows 10/11 and an NVIDIA GPU with 8 GB or more (CUDA 12.x driver);
- [Python 3.10](https://www.python.org/downloads/) with the `py` launcher;
- [Node.js 18+](https://nodejs.org);
- [ffmpeg](https://ffmpeg.org) on `PATH` (`winget install Gyan.FFmpeg`);
- about 15 GB of disk space.

1. Clone the repository and run the setup:

   ```powershell
   git clone https://github.com/pervirokim/video-to-animation
   cd video-to-animation
   powershell -ExecutionPolicy Bypass -File setup.ps1
   ```

   `setup.ps1` creates two Python environments: `.venv` (torch 2.3 + CUDA 12.1, GVHMR) and `.venv-hands` (MediaPipe). It downloads the hand model and a portable Blender 4.2 LTS, installs three.js and makes a localhost HTTPS certificate.

2. **Get the weights.** They are licensed, so they are not in the repo. Download them into a `downloads/` folder:

   | File | Where |
   |---|---|
   | `SMPLX_NEUTRAL.npz` (or the SMPL-X zip) | Register at [smpl-x.is.tue.mpg.de](https://smpl-x.is.tue.mpg.de/), then download "SMPL-X v1.1 (NPZ+PKL)" |
   | `gvhmr_siga24_release.ckpt`, `epoch=10-step=25000.ckpt`, `vitpose-h-multi-coco.pth`, `yolov8x.pt` | The [GVHMR Google Drive](https://drive.google.com/drive/folders/1eebJ13FUEXrKBawHpJroW0sNSxLjh9xD) (folders gvhmr, hmr2, vitpose, yolo) |

   Then run this. It puts them in place and prints `READY`:

   ```powershell
   .venv\Scripts\python.exe tools\video2fbx\place_downloads.py
   ```

3. Run **`web-ui.bat`** and open https://localhost:7878. Drag a video in, or press «● Записать с вебкамеры».

> **Tip — trust the local certificate once** to drop the browser warning:
>
> ```powershell
> Import-Certificate -FilePath web\certs\localhost.cer -CertStoreLocation Cert:\CurrentUser\Root
> ```

**Command line** (batch over `videos/`, results go to `fbx/`):

```powershell
.venv\Scripts\python.exe tools\video2fbx\video2fbx.py --hands --rig rigs\MyHero.fbx
```

Add `--moving-cam` for a handheld camera.

## 🎮 Into Unity

Open the FBX's Rig tab and set **Animation Type → Humanoid** and **Avatar Definition → Copy From Other Avatar**, then pick your character's avatar. For the standard humanoid skeleton, use **Create From This Model** instead.

**For good results:**
- The whole body is in frame, head to feet, 2–4 m from the camera.
- The camera is on a tripod at waist height, or tick «Камера двигалась».
- Good light. For fingers, keep the hands visible and not too small.

## 🗂 Project structure

```
tools/video2fbx/      the pipeline: video2fbx.py (stages), gvhmr_to_bvh.py, hands_extract.py,
                      retarget_blender.py / bvh_to_fbx_blender.py (run inside Blender), place_downloads.py
web/server.js         local server: queue, API, HTTPS
web/syscam.js         server-side webcam (ffmpeg/DirectShow)
web/public/           UI and the three.js preview
hmr4d/, tools/demo/   GVHMR upstream code (see docs/GVHMR_README.md)
third-party/pytorch3d_lite/   the pure-torch part of PyTorch3D that GVHMR needs (PyTorch3D does not build on Windows)
rigs/                 your character FBX files (not committed)
setup.ps1, web-ui.bat, video2fbx.bat
```

Web server settings:
- `PORT` (default 7878);
- `GVHMR_DEFAULT_RIG` — an FBX in `rigs/` to preselect;
- `GVHMR_CAM_TEST=1` — a synthetic camera for development.

## 🤝 Contributing

Issues and pull requests are welcome. Keep it local-first: no cloud calls, and no weights or licensed models in the repo.

## 📄 License

This project is a derivative of **GVHMR** and is released under the same terms ([LICENSE](LICENSE)): **education, research and non-profit use only, no commercial use**, and modifications stay open-source. For commercial licensing of GVHMR, contact its authors.

Our additions (the pipeline, retarget, fingers, web UI and webcam) are © 2026 Ampersand IT, under the same terms.

The components keep their own licenses:
- [GVHMR](https://github.com/zju3dv/GVHMR) (ZJU 3DV);
- [HMR2.0 / 4DHumans](https://github.com/shubham-goel/4D-Humans);
- [ViTPose](https://github.com/ViTAE-Transformer/ViTPose);
- [Ultralytics YOLOv8](https://github.com/ultralytics/ultralytics) (AGPL-3.0);
- [SMPL-X](https://smpl-x.is.tue.mpg.de/) (non-commercial model license);
- [MediaPipe](https://github.com/google-ai-edge/mediapipe) (Apache-2.0);
- [PyTorch3D](https://github.com/facebookresearch/pytorch3d) subset (BSD);
- [three.js](https://threejs.org) (MIT);
- [Blender](https://www.blender.org) (GPL; downloaded at setup, not bundled).

If you use this in research, please cite GVHMR:

```bibtex
@inproceedings{shen2024gvhmr,
  title={World-Grounded Human Motion Recovery via Gravity-View Coordinates},
  author={Shen, Zehong and Pi, Huaijin and Xia, Yan and Cen, Zhi and Peng, Sida and Hu, Zechen and Bao, Hujun and Hu, Ruizhen and Zhou, Xiaowei},
  booktitle={SIGGRAPH Asia Conference Proceedings},
  year={2024}
}
```

A product by [Ampersand IT](https://ampersand-it.com/)

Unity, Unreal, Blender, Mixamo and Synty are trademarks of their respective owners; this project is not affiliated with them. The tennis clip is GVHMR's own demo video.
