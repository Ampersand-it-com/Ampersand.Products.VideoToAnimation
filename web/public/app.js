import * as THREE from "three";
import { FBXLoader } from "three/addons/loaders/FBXLoader.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

const $ = (s, el = document) => el.querySelector(s);
const STAGES = [
  ["resample", "30 fps"], ["preprocess", "Человек и суставы"], ["gvhmr", "3D-движение"], ["hands", "Пальцы"], ["bvh", "Скелет"], ["fbx", "FBX"], ["done", "Готово"],
];
const STATUS = { new: "не запускался", queued: "в очереди", running: "идёт", done: "готово", error: "ошибка" };
const STEP_RU = { Copy: "копирование", "YoloV8 Tracking": "поиск человека", ViTPose: "суставы (ViTPose)", "HMR2 Feature": "признаки позы (HMR2)",
  SimpleVO: "движение камеры", "Rendering Global": "рендер" };

let jobs = [], selected = localStorage.getItem("sel") || null, view = null;

// ---------- skeletons ----------
const RIG_LABEL = f => f === "" ? "Стандартный гуманоид (Mixamo-имена)" : f === "SyntyFantasyHero.fbx" ? "Герой TerraRPG (Synty)" : f.replace(/\.fbx$/i, "");
const rigSel = $("#rig");
async function loadRigs(pick) {
  const r = await fetch("/api/rigs").then(r => r.json());
  const files = ["", ...r.rigs.map(x => x.file).sort((a, b) => (b === r.default) - (a === r.default))];
  const want = pick ?? localStorage.getItem("rig") ?? r.default;
  rigSel.replaceChildren(...files.map(f => new Option(RIG_LABEL(f), f, false, f === want)));
  if (!files.includes(want)) rigSel.value = r.default;
  rigHint();
}
function rigHint() {
  localStorage.setItem("rig", rigSel.value);
  $("#righint").textContent = rigSel.value
    ? "FBX с костями этого персонажа. В Unity: Rig → Humanoid → Avatar Definition: Copy From Other Avatar → его аватар."
    : "Свой скелет из 22 костей. В Unity: Rig → Humanoid → Create From This Model.";
}
rigSel.onchange = rigHint;
$("#rigfile").onchange = async e => {
  const f = e.target.files[0]; e.target.value = "";
  if (!f) return;
  const r = await fetch(`/api/rigs?name=${encodeURIComponent(f.name)}`, { method: "POST", body: f }).then(r => r.json());
  if (r.error) return alert(r.error);
  loadRigs(r.file);
};
loadRigs();

// ---------- upload ----------
const drop = $("#drop"), fileInput = $("#file");
drop.addEventListener("dragover", e => { e.preventDefault(); drop.classList.add("over"); });
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", e => { e.preventDefault(); drop.classList.remove("over"); upload([...e.dataTransfer.files]); });
fileInput.addEventListener("change", () => { upload([...fileInput.files]); fileInput.value = ""; });

function upload(files, opts = {}) {
  const movingCam = opts.movingCam ?? $("#moving").checked;
  for (const f of files) {
    const row = document.createElement("div");
    row.className = "up";
    row.innerHTML = `<div></div><div class="ubar"><i style="width:0"></i></div>`;
    row.firstChild.textContent = `${f.name} · ${(f.size / 1048576).toFixed(1)} МБ`;
    $("#uploads").append(row);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/upload?name=${encodeURIComponent(f.name)}&movingCam=${movingCam ? 1 : 0}&hands=${$("#hands").checked ? 1 : 0}&rig=${encodeURIComponent(rigSel.value)}`);
    xhr.upload.onprogress = e => { row.querySelector("i").style.width = `${(100 * e.loaded / e.total).toFixed(0)}%`; };
    xhr.onload = () => {
      const r = JSON.parse(xhr.responseText || "{}");
      if (xhr.status === 200) { row.remove(); select(r.id); refresh(); }
      else row.firstChild.textContent = `${f.name}: ${r.error || xhr.status}`;
    };
    xhr.onerror = () => { row.firstChild.textContent = `${f.name}: сеть`; };
    xhr.send(f);
  }
}

// ---------- list ----------
$("#search").addEventListener("input", renderList);

async function refresh() {
  try {
    const r = await fetch("/api/jobs").then(r => r.json());
    jobs = r.jobs;
    renderList();
    renderDetail();
  } catch { /* server restarting */ }
}

function renderList() {
  const q = $("#search").value.trim().toLowerCase();
  const ul = $("#jobs");
  ul.replaceChildren(...jobs.filter(j => !q || j.id.toLowerCase().includes(q)).map(j => {
    const li = document.createElement("li");
    li.className = j.id === selected ? "sel" : "";
    const left = document.createElement("div");
    left.innerHTML = `<div class="name"></div><div class="sub"></div>`;
    left.querySelector(".name").textContent = j.id;
    left.querySelector(".sub").textContent = new Date(j.created).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" })
      + (j.movingCam ? " · с рук" : "") + (j.hands ? " · пальцы" : "") + " · " + (j.rig ? RIG_LABEL(j.rig) : "гуманоид");
    const b = document.createElement("span");
    b.className = `badge ${j.status}`;
    b.textContent = j.status === "running" && j.percent != null ? `${j.percent}%` : STATUS[j.status];
    li.append(left, b);
    li.onclick = () => select(j.id);
    return li;
  }));
}

function select(id) {
  selected = id;
  localStorage.setItem("sel", id);
  renderList();
  renderDetail();
}

// ---------- detail ----------
function renderDetail() {
  const j = jobs.find(x => x.id === selected);
  const sec = $("#detail");
  if (!j) {
    if (view) { view.dispose(); view = null; }
    sec.className = "empty";
    sec.innerHTML = `<p class="muted">Выбери ролик слева или загрузи новый.</p>`;
    return;
  }
  if (!view || view.id !== j.id) {
    if (view) view.dispose();
    sec.className = "";
    sec.replaceChildren($("#detail-tpl").content.cloneNode(true));
    view = new Detail(sec, j);
  }
  view.update(j);
}

class Detail {
  constructor(root, j) {
    this.root = root; this.id = j.id; this.loadedFbx = null; this.logTimer = 0;
    $(".title", root).textContent = j.id;
    const vid = this.video = $(".vid", root);
    vid.src = `/files/video/${encodeURIComponent(j.file)}`;
    $(".rerun", root).onclick = () => this.rerun();
    $(".del", root).onclick = () => this.remove();
    $(".copylog", root).onclick = e => { e.preventDefault(); navigator.clipboard.writeText($(".log", root).textContent); };
    $(".play", root).onclick = () => { vid.currentTime = 0; vid.play(); };
    $(".loop", root).onchange = e => { vid.loop = e.target.checked; };
    vid.loop = true;
    this.viewer = new Viewer($(".stage3d", root), vid, $(".inplace", root), $(".frame", root), $(".look", root));
    this.fetchLog();
  }

  update(j) {
    const r = this.root;
    this.job = j;
    const b = $(".badge", r);
    b.className = `badge ${j.status}`;
    b.textContent = STATUS[j.status] + (j.movingCam ? " · камера с рук" : "") + (j.hands ? " · пальцы" : "") + " · " + (j.rig ? RIG_LABEL(j.rig) : "гуманоид");
    const busy = j.status === "running" || j.status === "queued";
    $(".rerun", r).disabled = busy;
    $(".del", r).disabled = j.status === "running";
    $(".rerun", r).textContent = j.status === "new" ? "Запустить" : "Пересчитать";
    for (const [sel, ext] of [[".dl", "fbx"], [".bvh", "bvh"]]) {
      const a = $(sel, r);
      a.href = `/files/fbx/${j.id}.${ext}?download`;
      a.classList.toggle("off", j.status !== "done");
    }

    // progress
    const idx = STAGES.findIndex(s => s[0] === j.stage);
    const base = j.status === "done" ? 100 : idx < 0 ? 0 : (idx / (STAGES.length - 1)) * 100;
    const within = j.percent != null && idx >= 0 && idx < STAGES.length - 1 ? (j.percent / 100) * (100 / (STAGES.length - 1)) : 0;
    $(".bar", r).style.width = `${Math.min(100, base + within)}%`;
    $(".ptext", r).textContent =
      j.status === "running" ? `${STAGES[idx]?.[1] || "запуск"}${j.step ? ` · ${STEP_RU[j.step] || j.step}` : ""}${j.percent != null ? ` · ${j.percent}%` : ""}`
      : j.status === "queued" ? "ждёт своей очереди" : j.status === "done" ? "готово" : j.status === "error" ? "ошибка" : "загружено, не запускалось";
    $(".stages", r).replaceChildren(...STAGES.map(([key, label], i) => {
      const s = document.createElement("span");
      s.textContent = label;
      if (j.status === "done" || i < idx) s.className = "past";
      else if (i === idx && j.status === "running") s.className = "on";
      return s;
    }));
    $(".error", r).textContent = j.status === "error" ? j.error || "" : "";

    // the FBX: load once per finished run
    if (j.status === "done" && this.loadedFbx !== j.created) {
      this.loadedFbx = j.created;
      this.viewer.load(`/files/fbx/${j.id}.fbx?v=${j.created}`, j.rig);
      this.fetchLog();
    }
    if (j.status !== "done" && this.loadedFbx) { this.loadedFbx = null; this.viewer.clear("Ждём новый FBX…"); }
    if (j.status !== "done" && !this.loadedFbx) this.viewer.placeholder(j.status === "error" ? "FBX не получился, смотри лог" : "FBX появится после обработки");

    if (busy && Date.now() - this.logTimer > 1500) this.fetchLog();
  }

  async fetchLog() {
    this.logTimer = Date.now();
    const pre = $(".log", this.root);
    const text = await fetch(`/api/jobs/${this.id}/log`).then(r => r.ok ? r.text() : "").catch(() => "");
    const stick = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
    pre.textContent = text || "(лог пуст: ролик ещё не запускался в этой сессии сервера)";
    if (stick) pre.scrollTop = pre.scrollHeight;
  }

  async rerun() {
    const moving = $("#moving").checked, hands = $("#hands").checked;
    const fresh = this.job.status !== "new";
    // Only the camera flag changes the GVHMR result; a new skeleton just re-bakes the FBX from the cached motion.
    const camChanged = moving !== this.job.movingCam;
    if (fresh && !confirm(`Пересчитать «${this.id}»?\nСкелет: ${RIG_LABEL(rigSel.value)}\nКамера: ${moving ? "двигалась (с рук)" : "неподвижна"}
Пальцы: ${hands ? "да" : "нет"}`
      + (camChanged ? "\n\nКамера изменилась — движение посчитается заново (~1–2 мин)." : "\n\nДвижение возьмётся готовое, пересоберётся только FBX."))) return;
    const r = await fetch(`/api/jobs/${this.id}/run?fresh=${camChanged ? 1 : 0}&movingCam=${moving ? 1 : 0}&hands=${hands ? 1 : 0}&rig=${encodeURIComponent(rigSel.value)}`, { method: "POST" });
    if (!r.ok) alert((await r.json()).error);
    refresh();
  }

  async remove() {
    if (!confirm(`Удалить «${this.id}» — видео, FBX и промежуточные файлы?`)) return;
    const r = await fetch(`/api/jobs/${this.id}`, { method: "DELETE" });
    if (!r.ok) return alert((await r.json()).error);
    selected = null; localStorage.removeItem("sel");
    refresh();
  }

  dispose() { this.viewer.dispose(); this.video.pause(); this.video.removeAttribute("src"); }
}

// ---------- the character model for the "on the model" preview ----------
// Synty Polygon Fantasy Hero ships every swappable part in one FBX; the base body is the *_01 set.
const BODY_PARTS = {
  male: ["Chr_Head_Male_01", "Chr_Hair_01", "Chr_Eyebrow_Male_01", "Chr_Torso_Male_01", "Chr_ArmUpperLeft_Male_01",
    "Chr_ArmUpperRight_Male_01", "Chr_ArmLowerLeft_Male_01", "Chr_ArmLowerRight_Male_01", "Chr_HandLeft_Male_01",
    "Chr_HandRight_Male_01", "Chr_Hips_Male_01", "Chr_LegLeft_Male_01", "Chr_LegRight_Male_01"],
  female: ["Chr_Head_Female_01", "Chr_Hair_01", "Chr_Eyebrow_Female_01", "Chr_Torso_Female_01", "Chr_ArmUpperLeft_Female_01",
    "Chr_ArmUpperRight_Female_01", "Chr_ArmLowerLeft_Female_01", "Chr_ArmLowerRight_Female_01", "Chr_HandLeft_Female_01",
    "Chr_HandRight_Female_01", "Chr_Hips_Female_01", "Chr_LegLeft_Female_01", "Chr_LegRight_Female_01"],
};
const rigCache = new Map(); // rig file -> Promise<{ buffer, texture }>, the 15 MB model is fetched once per page
function rigAssets(rig) {
  if (!rigCache.has(rig)) {
    rigCache.set(rig, (async () => {
      const buffer = await fetch(`/files/rig/${encodeURIComponent(rig)}`).then(r => { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); });
      let texture = null;
      try {
        texture = await new THREE.TextureLoader().loadAsync(`/files/rig/${encodeURIComponent(rig.replace(/\.fbx$/i, ".png"))}`);
        texture.colorSpace = THREE.SRGBColorSpace; texture.flipY = true;
      } catch { /* no atlas: flat grey */ }
      return { buffer, texture };
    })());
  }
  return rigCache.get(rig);
}

// ---------- 3D viewer: the hero model or the skeleton as capsules, driven by the video's clock ----------
class Viewer {
  constructor(host, video, inplaceBox, frameLabel, lookSel) {
    this.host = host; this.video = video; this.inplaceBox = inplaceBox; this.frameLabel = frameLabel; this.lookSel = lookSel;
    lookSel.value = localStorage.getItem("look") || "male";
    lookSel.onchange = () => { localStorage.setItem("look", lookSel.value); this.applyLook(); };
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(devicePixelRatio);
    host.append(this.renderer.domElement);
    this.ph = document.createElement("div"); this.ph.className = "ph"; host.append(this.ph);
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x1f1c29);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x302a40, 2.2));
    const sun = new THREE.DirectionalLight(0xffffff, 1.4); sun.position.set(3, 5, 4); this.scene.add(sun);
    this.grid = new THREE.GridHelper(10, 20, 0x5a5470, 0x34304a); this.scene.add(this.grid);
    this.camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1000);
    this.camera.position.set(0, 1.3, 4.2);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(0, 1, 0);
    this.resize = new ResizeObserver(() => this.fit()); this.resize.observe(host);
    this.loop = this.loop.bind(this);
    this.raf = requestAnimationFrame(this.loop);
  }

  fit() {
    const w = this.host.clientWidth, h = this.host.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h; this.camera.updateProjectionMatrix();
  }

  placeholder(text) { if (!this.model) { this.ph.textContent = text; this.ph.style.display = ""; } }

  clear(text) {
    if (this.model) { this.scene.remove(this.model); this.scene.remove(this.rig); }
    if (this.character) this.scene.remove(this.character);
    this.model = null; this.mixer = null; this.action = null; this.character = null; this.pairs = null;
    this.placeholder(text);
  }

  // Show the hero mesh (male/female base body) or the capsule skeleton.
  applyLook() {
    const look = this.lookSel.value;
    const onModel = !!this.character && look !== "bones";
    if (this.rig) this.rig.visible = !onModel;
    if (this.character) {
      this.character.visible = onModel;
      const keep = new Set(BODY_PARTS[look] || []);
      for (const m of this.meshes) m.visible = keep.has(m.name);
    }
  }

  // The clip drives the hero model bone by bone: the result FBX was baked onto this very skeleton (same names).
  async loadCharacter(rig, token) {
    try {
      const { buffer, texture } = await rigAssets(rig);
      if (token !== this.token) return;
      const ch = new FBXLoader().parse(buffer.slice(0), "/files/rig/");
      const mat = new THREE.MeshLambertMaterial({ map: texture, color: texture ? 0xffffff : 0xb9b4c8 });
      this.meshes = [];
      const bones = new Map();
      ch.traverse(o => {
        if (o.isMesh) { o.material = mat; o.frustumCulled = false; this.meshes.push(o); }
        // The loader nests every mesh's own bone copy under the node of the same name; those copies follow
        // their node, so only the main hierarchy (parent named differently) is driven, or rotations apply twice.
        if (o.isBone && !(o.parent && o.parent.name === o.name)) { if (!bones.has(o.name)) bones.set(o.name, []); bones.get(o.name).push(o); }
      });
      if (!this.meshes.some(m => BODY_PARTS.male.includes(m.name))) {
        // Not the Synty modular hero: show every mesh it has.
        BODY_PARTS.male = BODY_PARTS.female = this.meshes.map(m => m.name);
      }
      // Pair by bone path, not bare name: Synty names both hands' fingers alike ("Thumb_01"), the clip calls the
      // right one "Thumb_01 1" (Unity's name), so "Hand_R/Thumb_01" is what tells them apart.
      const norm = n => n.replace(/([._ ]\d+)+$/, ""); // "Thumb_01", "Thumb_01 1" (three.js: "Thumb_01_1") -> "Thumb"; the path keeps them apart
      const keyOf = o => { const p = []; for (let x = o; x && x.isBone; x = x.parent) p.push(norm(x.name)); return p.reverse().join("/"); };
      const byKey = new Map();
      for (const list of bones.values()) for (const t of list) byKey.set(keyOf(t), t);
      this.pairs = [];
      for (const b of this.allBones) {
        const t = byKey.get(keyOf(b));
        if (t) this.pairs.push([b, t]);
        else for (const t2 of bones.get(b.name) || []) this.pairs.push([b, t2]);
      }
      const hipsAll = bones.get(this.hips.name) || [], hipsT = hipsAll[0];
      // Bone translations may be in other units (the clip FBX in metres, the model in cm): scale the hips path.
      this.hipsScale = hipsT && this.hips0.length() > 1e-6 ? hipsT.position.length() / this.hips0.length() : 1;
      this.hipsAll = hipsAll;
      // Same normalisation as the skeleton: ~1.75 tall, feet on the grid.
      ch.updateMatrixWorld(true);
      const box = new THREE.Box3(), v = new THREE.Vector3();
      for (const [n, list] of bones) if (!/attach|prop|root/i.test(n)) box.expandByPoint(list[0].getWorldPosition(v));
      const s = 1.75 / ((box.max.y - box.min.y) || 1);
      ch.scale.multiplyScalar(s);
      ch.position.y -= box.min.y * s;
      this.character = ch; window.gvhmrViewer = this; // handy for poking at the preview from devtools
      this.scene.add(ch);
      this.applyLook();
    } catch (e) {
      console.warn("character model", e);
    }
  }

  load(url, rig) {
    this.clear("Загружаю FBX…");
    const token = this.token = (this.token || 0) + 1;
    new FBXLoader().load(url, obj => {
      if (token !== this.token) return;
      this.allBones = []; obj.traverse(o => { if (o.isBone) this.allBones.push(o); });
      // Normalise to metres whatever unit scale the FBX carries: the hero's standing height becomes ~1.7.
      this.model = obj;
      this.scene.add(obj);
      // Character rigs carry fingers, attach points and props: show the body only.
      const extra = /attach|prop|^root$|eyebrow|eye_|jaw|finger|thumb|index|middle|ring|pinky|twist|cloak|weapon/i;
      this.bones = []; obj.traverse(o => { if (o.isBone && !extra.test(o.name)) this.bones.push(o); });
      this.hips = this.bones.find(b => /hips/i.test(b.name)) || this.bones[0];
      const clip = obj.animations[0];
      this.mixer = new THREE.AnimationMixer(obj);
      this.action = clip ? this.mixer.clipAction(clip).play() : null;
      this.duration = clip ? clip.duration : 0;
      this.mixer.setTime(0);
      obj.updateMatrixWorld(true);
      const box = new THREE.Box3(); const v = new THREE.Vector3();
      for (const b of this.bones) box.expandByPoint(b.getWorldPosition(v));
      const height = box.max.y - box.min.y || 1;
      const s = 1.75 / height;
      obj.scale.multiplyScalar(s);
      obj.position.y -= box.min.y * s;
      obj.updateMatrixWorld(true);
      this.hips0 = this.hips.position.clone();
      this.buildRig();
      this.ph.style.display = "none";
      this.lookSel.style.display = rig ? "" : "none";
      if (rig) this.loadCharacter(rig, token); else this.applyLook();
    }, undefined, err => this.placeholder(`FBX не открылся: ${err.message || err}`));
  }

  buildRig() {
    // Capsule per bone (parent -> child) and a ball per joint: readable at a glance, unlike 1-px SkeletonHelper lines.
    this.rig = new THREE.Group(); this.scene.add(this.rig);
    const colour = n => /left|_l$|^l_/i.test(n) ? 0x5b8cff : /right|_r$|^r_/i.test(n) ? 0xff5d6c : 0xe9e6f2;
    this.links = [];
    for (const b of this.bones) {
      const ball = new THREE.Mesh(new THREE.SphereGeometry(0.035, 12, 8), new THREE.MeshStandardMaterial({ color: colour(b.name) }));
      this.rig.add(ball); this.links.push({ ball, bone: b });
      if (b.parent && b.parent.isBone && this.bones.includes(b.parent)) {
        const cyl = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.022, 1, 10), new THREE.MeshStandardMaterial({ color: colour(b.name), roughness: .6 }));
        this.rig.add(cyl); this.links.push({ cyl, bone: b, parent: b.parent });
      }
    }
  }

  loop() {
    this.raf = requestAnimationFrame(this.loop);
    if (this.mixer && this.duration) {
      // The animation follows the video's clock: play, pause and scrubbing stay in sync.
      const t = Math.min(this.video.currentTime || 0, this.duration - 1e-3);
      this.mixer.setTime(t);
      if (this.inplaceBox.checked) { this.hips.position.x = this.hips0.x; this.hips.position.z = this.hips0.z; }
      this.model.updateMatrixWorld(true);
      const a = new THREE.Vector3(), b = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
      for (const l of this.links) {
        l.bone.getWorldPosition(a);
        if (l.ball) { l.ball.position.copy(a); continue; }
        l.parent.getWorldPosition(b);
        const len = a.distanceTo(b);
        l.cyl.position.copy(a).add(b).multiplyScalar(.5);
        l.cyl.scale.set(1, len || 1e-4, 1);
        l.cyl.quaternion.setFromUnitVectors(up, a.clone().sub(b).normalize());
      }
      if (this.character && this.character.visible) {
        for (const [src, dst] of this.pairs) dst.quaternion.copy(src.quaternion);
        for (const h of this.hipsAll || []) h.position.copy(this.hips.position).multiplyScalar(this.hipsScale);
      }
      const hp = this.hips.getWorldPosition(a);
      this.controls.target.lerp(new THREE.Vector3(hp.x, 0.95, hp.z), 0.08);
      this.frameLabel.textContent = `кадр ${Math.round(t * 30) + 1} / ${Math.round(this.duration * 30)}`;
    }
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }

  dispose() { cancelAnimationFrame(this.raf); this.resize.disconnect(); this.controls.dispose(); this.renderer.dispose(); }
}

refresh();
setInterval(refresh, 1000);

// The "fingers" choice sticks between visits.
const handsBox = $("#hands");
handsBox.checked = localStorage.getItem("hands") === "1";
handsBox.onchange = () => localStorage.setItem("hands", handsBox.checked ? "1" : "0");


// Two ways to the camera: "browser" (getUserMedia + MediaRecorder) and "system" — the server records it through
// Windows DirectShow (web/syscam.js) and streams the preview into an <img>. System is picked automatically when the
// browser cannot start the camera (Windows' Media Foundation hangs while the camera itself works), or by hand.
const CAM_HINT = "Встань целиком в кадр — от головы до ступней, в 2–3 м от камеры. Камеру не двигай. Свет спереди, фон без людей.";
class CamRecorder {
  constructor() {
    this.dlg = $("#cam"); this.live = $("#camlive"); this.sys = $("#camsys"); this.take = $("#camtake"); this.dev = $("#camdev");
    this.modeSel = $("#cammode");
    this.mode = localStorage.getItem("cammode") || "browser";
    this.stream = null; this.rec = null; this.chunks = []; this.blob = null; this.hasTake = false; this.timer = null; this.countdown = null;
    $("#camopen").onclick = () => this.open();
    $("#camclose").onclick = () => this.dlg.close();
    this.dlg.addEventListener("close", () => this.shutdown());
    this.dev.onchange = () => { localStorage.setItem(`camdev-${this.mode}`, this.dev.value); this.startStream(); };
    this.modeSel.onchange = () => this.setMode(this.modeSel.value, true);
    $("#camdelay").value = localStorage.getItem("camdelay") || "5";
    $("#camdelay").onchange = e => localStorage.setItem("camdelay", e.target.value);
    $("#camstart").onclick = () => this.start();
    $("#camstop").onclick = () => this.stop();
    $("#camagain").onclick = () => this.showLive();
    $("#camsend").onclick = () => this.send();
  }

  hint(text) { $("#camhint").textContent = text; }

  async open() {
    this.dlg.showModal();
    this.modeSel.value = this.mode;
    this.showLive();
    await this.startStream();
  }

  async setMode(mode, remember) {
    await this.stopStream();
    this.mode = mode; this.modeSel.value = mode;
    if (remember) localStorage.setItem("cammode", mode);
    this.dev.replaceChildren();
    await this.startStream();
  }

  async startStream() {
    await this.stopStream();
    $("#camstart").disabled = true;
    this.live.hidden = this.mode !== "browser"; this.sys.hidden = this.mode !== "system";
    if (this.mode === "system") return this.startSystem();
    const want = this.dev.value || localStorage.getItem("camdev-browser") || undefined;
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { deviceId: want ? { ideal: want } : undefined, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      });
      this.live.srcObject = this.stream;
      const cams = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === "videoinput"); // names need the permission
      const current = this.stream.getVideoTracks()[0]?.getSettings().deviceId;
      this.fillDevices(cams.map((d, i) => [d.deviceId, d.label || `Камера ${i + 1}`]), current);
      $("#camstart").disabled = false;
      this.hint(CAM_HINT);
    } catch (e) {
      if (e.name === "NotAllowedError") return this.hint("Браузер не дал доступ к камере: разреши его в адресной строке и открой запись снова. Или выбери способ «Windows».");
      // The browser could not start the camera (NotReadableError and the like): go through Windows instead.
      this.hint("Браузер не смог запустить камеру — переключаюсь на запись через Windows…");
      return this.setMode("system", false);
    }
  }

  fillDevices(list, current) {
    this.dev.replaceChildren(...list.map(([v, label]) => new Option(label, v, false, v === current)));
    this.dev.hidden = list.length < 2;
  }

  async startSystem() {
    this.hint("Включаю камеру через Windows…");
    try {
      const { devices } = await fetch("/api/cam/devices").then(r => r.json());
      if (!devices.length) return this.hint("Windows не видит ни одной камеры: подключи её и открой запись снова.");
      const want = this.dev.value || localStorage.getItem("camdev-system");
      const device = devices.includes(want) ? want : devices[0];
      this.fillDevices(devices.map(d => [d, d]), device);
      const r = await fetch(`/api/cam/open?device=${encodeURIComponent(device)}`, { method: "POST" });
      const j = await r.json();
      if (!r.ok) return this.hint(`${j.error}. Закрой программы, которые могут держать камеру (Zoom, Discord, OBS, Teams), и открой запись снова.`);
      if (this.mode !== "system" || !this.dlg.open) return;
      this.sys.src = `/api/cam/live?t=${Date.now()}`;
      $("#camstart").disabled = false;
      this.hint(`Камера через Windows (${j.device}). ${CAM_HINT}`);
    } catch (e) {
      this.hint(`Камера через Windows не запустилась: ${e.message}`);
    }
  }

  async stopStream() {
    this.stream?.getTracks().forEach(t => t.stop()); this.stream = null;
    if (this.sys.getAttribute("src")) { this.sys.removeAttribute("src"); await fetch("/api/cam/close", { method: "POST" }).catch(() => {}); }
  }

  showLive() {
    if (this.blob) { URL.revokeObjectURL(this.take.src); this.blob = null; }
    this.hasTake = false;
    this.take.removeAttribute("src"); this.take.hidden = true;
    this.live.hidden = this.mode !== "browser"; this.sys.hidden = this.mode !== "system";
    $("#camctl-live").hidden = false; $("#camctl-take").hidden = true;
    $("#camstart").hidden = false; $("#camstop").hidden = true;
    this.modeSel.disabled = false; this.dev.disabled = false;
  }

  beep(freq = 880, ms = 120) {
    try {
      const ac = this.ac ??= new AudioContext(), o = ac.createOscillator(), g = ac.createGain();
      o.frequency.value = freq; g.gain.value = 0.15; o.connect(g).connect(ac.destination);
      o.start(); o.stop(ac.currentTime + ms / 1000);
    } catch { /* no sound: fine */ }
  }

  start() {
    if (this.mode === "browser" ? !this.stream : !this.sys.getAttribute("src")) return;
    $("#camstart").hidden = true; $("#camstop").hidden = false;
    this.modeSel.disabled = true; this.dev.disabled = true;
    let left = Number($("#camdelay").value);
    const box = $("#camcount");
    const go = () => { box.hidden = true; this.beep(1320, 250); this.record(); };
    if (!left) return go();
    box.hidden = false; box.textContent = left; this.beep();
    this.countdown = setInterval(() => {
      left -= 1;
      if (left > 0) { box.textContent = left; this.beep(); return; }
      clearInterval(this.countdown); this.countdown = null; go();
    }, 1000);
  }

  async record() {
    if (this.mode === "system") {
      const r = await fetch("/api/cam/record", { method: "POST" });
      if (!r.ok) { this.hint(`Запись не началась: ${(await r.json()).error}`); this.showLive(); return; }
      this.sys.src = `/api/cam/live?t=${Date.now()}`; // ffmpeg restarted with the file output: reconnect the preview
    } else {
      const type = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"].find(t => MediaRecorder.isTypeSupported(t));
      this.chunks = [];
      this.rec = new MediaRecorder(this.stream, { mimeType: type, videoBitsPerSecond: 8_000_000 });
      this.rec.ondataavailable = e => { if (e.data.size) this.chunks.push(e.data); };
      this.rec.onstop = () => this.review();
      this.rec.start(1000);
    }
    const t0 = Date.now();
    $("#camrec").hidden = false;
    this.timer = setInterval(() => {
      const s = Math.floor((Date.now() - t0) / 1000);
      $("#camtime").textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
    }, 250);
  }

  async stop() {
    if (this.countdown) { clearInterval(this.countdown); this.countdown = null; $("#camcount").hidden = true; this.showLive(); return; }
    clearInterval(this.timer); $("#camrec").hidden = true; $("#camtime").textContent = "0:00";
    this.beep(660, 200);
    if (this.mode === "system") {
      $("#camstop").disabled = true;
      const r = await fetch("/api/cam/stop", { method: "POST" });
      $("#camstop").disabled = false;
      if (!r.ok) { this.hint((await r.json()).error); this.showLive(); return; }
      this.sys.src = `/api/cam/live?t=${Date.now()}`;
      this.review();
    } else if (this.rec?.state === "recording") this.rec.stop();
  }

  review() {
    if (this.mode === "system") {
      this.take.src = `/api/cam/take?t=${Date.now()}`;
    } else {
      this.blob = new Blob(this.chunks, { type: "video/webm" });
      this.chunks = [];
      this.take.src = URL.createObjectURL(this.blob);
    }
    this.hasTake = true;
    this.live.hidden = true; this.sys.hidden = true; this.take.hidden = false;
    $("#camctl-live").hidden = true; $("#camctl-take").hidden = false;
    const d = new Date(), p = n => String(n).padStart(2, "0");
    $("#camname").value = `webcam-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}`;
  }

  async send() {
    if (!this.hasTake) return;
    const name = ($("#camname").value.trim() || "webcam").replace(/\.(webm|mp4)$/i, "");
    if (this.mode === "system") {
      const q = `name=${encodeURIComponent(name)}&hands=${$("#hands").checked ? 1 : 0}&rig=${encodeURIComponent(rigSel.value)}`;
      const r = await fetch(`/api/cam/send?${q}`, { method: "POST" });
      const j = await r.json();
      if (!r.ok) return this.hint(j.error);
      this.dlg.close();
      select(j.id); refresh();
    } else {
      upload([new File([this.blob], name + ".webm", { type: "video/webm" })], { movingCam: false }); // a webcam stands still
      this.dlg.close();
    }
  }

  shutdown() {
    if (this.countdown) { clearInterval(this.countdown); this.countdown = null; }
    clearInterval(this.timer);
    if (this.rec?.state === "recording") { this.rec.onstop = null; this.rec.stop(); }
    $("#camrec").hidden = true; $("#camcount").hidden = true;
    this.stopStream();
    this.showLive();
  }
}
new CamRecorder();

