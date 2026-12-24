import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

/* ------------------------------------------------------------------ *
 * 坐标约定
 *   解包数据是 UE 的厘米、X 前 / Y 右 / Z 上；
 *   glTF 导出时做了 (x, z, y) 交换并乘 0.01，所以这里是米。
 * ------------------------------------------------------------------ */
const S = 0.01;
const toVec3 = (v) => new THREE.Vector3(v[0] * S, v[2] * S, v[1] * S);
const toQuat = (q) => new THREE.Quaternion(q[0], q[2], q[1], -q[3]);

const COLORS = {
  engine: 0xff6b5a,
  front: 0xffb340,
  side: 0x56a1ff,
  track: 0x4ad07a,
  turret: 0xc07bff,
  era: 0xff5ad0,
  ignore: 0x7d8794,
};

// 部位盒之外的碰撞体积，颜色分开，避免和部位盒混淆
const LAYER_COLORS = {
  impact: 0xffd24a,      // 载具撞击碰撞盒
  chassis: 0x35d6c0,     // 底盘物理盒
  assembly: 0xb9c2cc,    // 装配体盒
};
const COLLISION_MESH_COLOR = 0x39e0ff;

const state = {
  data: null,
  vehicle: null,
  showModels: true,
  showBoxes: true,
  boxFill: true,
  showLabels: true,
  boxAlpha: 0.10,
  explode: 0,
  selectedBoxIndex: -1,
  modelForms: {},
  weaponSlots: {},
  tableTab: 'weapons',
  tableFilter: { weapons: '', gadgets: '' },
  sort: {},
  hideZero: false,
  showAllArmor: false,
  showExplain: false,
  sim: { name: '', table: 'weapons', boxIndex: -1, angle: 0, distance: 0, flight: 0, shieldEnabled: false, shieldBroken: false, eraIndex: -1, partState: 'intact' },
  shieldInTable: false,
  simPerson: { name: '', part: 'thorax', distance: 0, blast: 0 },
  mode: 'mp',
  mpData: null,
  solData: null,
  solGun: '',
  solTier: '',
  solAmmo: '',
  solMag: '',
  solDistance: 0,
  solTable: 'ammo',
  solGunCategory: '',
  view: '3d',
  bounds: null,
  layers: { impact: false, chassis: false, assembly: false, colmesh: false },
};

let scene, renderer, controls, modelGroup, boxGroup, axes, grid;
const layerGroups = {};
let perspCamera, orthoCamera, activeCamera;
let boxMeshes = [];
let labelLayer, hoverLabel;
let boxListEl;
let collisionMeshMaterials = [];
/* 每次换车 +1 的令牌：异步加载回来的旧车数据一律作废，防止两辆车的模型叠在一起 */
let modelToken = 0;

const gltfLoader = new GLTFLoader();
const texLoader = new THREE.TextureLoader();
const textureCache = new Map();

/* 构建版本：改动后 +1，拼到请求上，避免浏览器 / 内嵌 WebView 缓存旧模型包与旧数据 */
const APP_BUILD = '20261224.5';
const bust = (u) => (/\?/.test(u) ? u + '&v=' : u + '?v=') + APP_BUILD;

/* ---------------------------- MFPK 打包加载 ---------------------------- */
/* GLB + 贴图按载具类型拆进多个 models.*.mfpk（每个 < 100MB），
   先读 models.manifest.json 拿到 URL->包名，再按包名懒加载。 */
let mfpkManifest = null;
const mfpkPackages = new Map();

async function parseMfpk(url) {
  const buf = await (await fetch(url)).arrayBuffer();
  if (new TextDecoder().decode(new Uint8Array(buf, 0, 4)) !== 'MFPK') throw new Error('bad mfpk magic');
  const view = new DataView(buf);
  const indexBytes = view.getUint32(12, true);
  const index = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 16, indexBytes)));
  let off = 16 + Math.ceil(indexBytes / 4) * 4;
  const entries = new Map();
  for (const e of index.entries) {
    entries.set(e.name, { kind: e.kind, offset: off, size: e.size, mime: e.mime });
    off += e.size + ((4 - e.size % 4) % 4);
  }
  return { buf, entries, loader: new GLTFLoader() };
}

async function loadMfpkManifest() {
  if (mfpkManifest) return mfpkManifest;
  try {
    const res = await fetch(bust('models.manifest.json'));
    mfpkManifest = await res.json();
  } catch (error) {
    mfpkManifest = {};
  }
  return mfpkManifest;
}

function getMfpk(pkgName) {
  if (!mfpkPackages.has(pkgName)) {
    mfpkPackages.set(pkgName, parseMfpk(bust(pkgName)).catch(() => null));
  }
  return mfpkPackages.get(pkgName);
}

async function mfpkFor(url) {
  const manifest = await loadMfpkManifest();
  const pkgName = manifest[url];
  return pkgName ? getMfpk(pkgName) : null;
}

import { createCrew } from './crew/preview.js?v=20261224.5';
let crew;
init();

async function init() {
  labelLayer = document.getElementById('labels');
  setupScene();
  bindControls();

  const params = new URLSearchParams(location.search);
  const response = await fetch(bust('./data/vehicles.json'));
  state.mpData = await response.json();
  state.data = state.mpData;
  renderVehicleList();

  const wantId = Number(params.get('veh'));
  const vehicle = state.data.vehicles.find((v) => v.id === wantId) || state.data.vehicles[0];

  // URL 参数（便于自动化截图）
  const toggle = (id, key, value) => {
    if (value === null) return;
    const el = document.getElementById(id);
    if (!el) return;
    el.checked = value !== '0';
    state[key] = el.checked;
    el.dispatchEvent(new Event('change'));
  };
  toggle('showBoxes', 'showBoxes', params.get('boxes'));
  toggle('showModels', 'showModels', params.get('models'));
  toggle('showLabels', 'showLabels', params.get('labels'));
  toggle('boxFill', 'boxFill', params.get('fill'));
  if (params.get('help') !== null) {
    document.getElementById('layerHelp').hidden = params.get('help') === '0';
  }
  if (params.get('alpha')) {
    const slider = document.getElementById('boxAlpha');
    slider.value = params.get('alpha');
    state.boxAlpha = Number(params.get('alpha')) / 100;
  }

  selectVehicle(vehicle.id);
  // 直接进烽火模式（?mode=sol&veh=1101008）
  if (params.get('mode') === 'sol') {
    await switchMode('sol', Number(params.get('veh')) || null);
  }
  if (params.get('solgun')) state.solGun = params.get('solgun');
  if (params.get('solammo')) state.solAmmo = params.get('solammo');
  if (params.get('solmag')) state.solMag = params.get('solmag');
  if (params.get('soldist')) state.solDistance = Number(params.get('soldist'));
  // 模拟面板的预置参数（分享链接 / 自动化截图用）；干员武器要同时切到对应数据表
  if (params.get('sim')) {
    state.sim.name = params.get('sim');
    const preset = allEntries().find((item) => entryLabel(item) === state.sim.name
      || item.row.name === state.sim.name);
    if (preset) state.sim.table = preset.table;
  }
  if (params.get('person')) state.simPerson.name = params.get('person');
  if (params.get('ppart')) state.simPerson.part = params.get('ppart');
  if (params.get('pdist')) state.simPerson.distance = Number(params.get('pdist'));
  // 直接落到某个页签（自动化截图 / 分享链接用）
  const wantTab = params.get('tab');
  if (wantTab) {
    const tabBtn = document.querySelector(`.tab[data-tab="${wantTab}"]`);
    if (tabBtn) tabBtn.click();
  }
  if (params.get('collapse') === '1') {
    document.getElementById('toggleView').click();
  }
  const view = params.get('view');
  if (view) setView(view);
  if (params.get('box') !== null) {
    const index = Number(params.get('box'));
    if (state.vehicle.hitBoxes[index]) {
      state.selectedBoxIndex = index;
      applyBoxAlpha();
      renderBoxList();
      renderBoxInfo();
    }
  }
  if (params.get('explode')) {
    const slider = document.getElementById('explode');
    slider.value = params.get('explode');
    state.explode = Number(params.get('explode')) / 100;
    layoutParts();
  }
  document.querySelectorAll('.layer-toggle').forEach((box) => {
    const value = params.get(`layer_${box.dataset.layer}`);
    if (value === null) return;
    box.checked = value !== '0';
    box.dispatchEvent(new Event('change'));
  });
  const tab = params.get('tab');
  if (tab && document.querySelector(`.tab[data-tab="${tab}"]`)) {
    document.querySelector(`.tab[data-tab="${tab}"]`).click();
  }
  state.showExplain = params.get('explain') === '1';
  state.showAllArmor = params.get('allarmor') === '1';
  state.hideZero = params.get('hidezero') === '1';
  renderTable();
  animate();
}

/* ------------------------------ 场景 ------------------------------ */

function setupScene() {
  const canvas = document.getElementById('scene');
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setClearColor(0x0f1216, 1);
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  scene = new THREE.Scene();
  // 远景雾会遮住大型飞机，保留查看器中的原始材质。

  perspCamera = new THREE.PerspectiveCamera(42, 1, 0.05, 500);
  perspCamera.position.set(6, 4, 7);
  orthoCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, -200, 400);
  activeCamera = perspCamera;

  controls = new OrbitControls(activeCamera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.maxPolarAngle = Math.PI;

  scene.add(new THREE.HemisphereLight(0xdfe9ff, 0x2a3038, 1.6));
  const key = new THREE.DirectionalLight(0xffffff, 2.0);
  key.position.set(7, 12, 9);
  scene.add(key);
  const fill = new THREE.DirectionalLight(0x88aaff, 0.7);
  fill.position.set(-9, 7, -7);
  scene.add(fill);
  const rim = new THREE.DirectionalLight(0xffffff, 0.5);
  rim.position.set(-4, 3, 10);
  scene.add(rim);

  grid = new THREE.GridHelper(60, 60, 0x2b333d, 0x1b2128);
  scene.add(grid);
  axes = new THREE.AxesHelper(2);
  axes.visible = false;
  scene.add(axes);

  modelGroup = new THREE.Group();
  boxGroup = new THREE.Group();
  scene.add(modelGroup, boxGroup);
  Object.keys(LAYER_COLORS).forEach((key) => {
    layerGroups[key] = new THREE.Group();
    layerGroups[key].visible = state.layers[key];
    scene.add(layerGroups[key]);
  });
  layerGroups.colmesh = new THREE.Group();
  layerGroups.colmesh.visible = state.layers.colmesh;
  scene.add(layerGroups.colmesh);

  hoverLabel = document.createElement('div');
  hoverLabel.className = 'label';
  hoverLabel.style.display = 'none';
  labelLayer.appendChild(hoverLabel);

  window.addEventListener('resize', resize);
  canvas.addEventListener('click', onClick);
  canvas.addEventListener('mousemove', onMove);
  resize();
}

function resize() {
  const viewport = document.getElementById('viewport');
  const w = viewport.clientWidth;
  const h = viewport.clientHeight;
  if (!w || !h) return; // 收起视图后画布尺寸为 0，跳过以免把宽高比算成 NaN
  renderer.setSize(w, h, false);
  perspCamera.aspect = w / h;
  perspCamera.updateProjectionMatrix();
  updateOrtho();
}

/* ---------------------------- 交互绑定 ---------------------------- */

function bindControls() {
  document.getElementById('showModels').addEventListener('change', (e) => {
    state.showModels = e.target.checked;
    modelGroup.visible = state.showModels;
    refreshCollisionMeshStyle();
  });
  document.getElementById('showBoxes').addEventListener('change', (e) => {
    state.showBoxes = e.target.checked;
    boxGroup.visible = state.showBoxes;
  });
  document.getElementById('showLabels').addEventListener('change', (e) => {
    state.showLabels = e.target.checked;
  });
  document.getElementById('showAxes').addEventListener('change', (e) => {
    axes.visible = e.target.checked;
    grid.visible = !e.target.checked;
  });
  document.getElementById('autoRotate').addEventListener('change', (e) => {
    controls.autoRotate = e.target.checked;
    controls.autoRotateSpeed = 1.1;
  });
  document.getElementById('explode').addEventListener('input', (e) => {
    state.explode = Number(e.target.value) / 100;
    layoutParts();
  });
  document.getElementById('boxAlpha').addEventListener('input', (e) => {
    state.boxAlpha = Number(e.target.value) / 100;
    applyBoxAlpha();
  });
  document.getElementById('boxFill').addEventListener('change', (e) => {
    state.boxFill = e.target.checked;
    applyBoxAlpha();
  });
  document.getElementById('resetView').addEventListener('click', () => {
    setView('3d');
    fitCamera();
  });
  // 收起三维视图：把高度让给下面的伤害表 / 模拟面板（评论区要的「模型窗口可以关掉」）
  document.getElementById('toggleView').addEventListener('click', (e) => {
    const collapsed = document.body.classList.toggle('view-collapsed');
    e.target.textContent = collapsed ? '展开视图' : '收起视图';
    // 三面板重排：收起视图后把底部数据表挪到中间（原视图位置），
    // 变成「载具列表 | 数据表 | 详情」三栏；展开时再放回底部。
    const footer = document.querySelector('footer');
    const main = document.querySelector('main');
    if (collapsed) {
      main.insertBefore(footer, document.getElementById('detailPanel'));
    } else {
      document.body.appendChild(footer);
    }
    if (!collapsed) resize();
  });
  document.getElementById('soloCollision').addEventListener('click', () => {
    // 只留实车碰撞体：关模型、关部位盒、只开 *_COL 那一层
    setToggle('showModels', false);
    setToggle('showBoxes', false);
    document.querySelectorAll('.layer-toggle').forEach((box) => {
      const want = box.dataset.layer === 'colmesh';
      if (box.checked !== want) box.checked = want;
      box.dispatchEvent(new Event('change'));
    });
  });
  document.getElementById('layerHelpBtn').addEventListener('click', () => {
    const panel = document.getElementById('layerHelp');
    panel.hidden = !panel.hidden;
  });
  document.querySelectorAll('.layer-toggle').forEach((box) => {
    box.addEventListener('change', () => {
      const key = box.dataset.layer;
      state.layers[key] = box.checked;
      if (layerGroups[key]) layerGroups[key].visible = box.checked;
      if (key === 'colmesh') refreshCollisionMeshStyle();
    });
  });
  document.querySelectorAll('.view-btn').forEach((btn) => {
    btn.addEventListener('click', () => setView(btn.dataset.view));
  });
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      state.tableTab = tab.dataset.tab;
      renderTable();
    });
  });
  document.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchMode(btn.dataset.mode));
  });
}

const VIEW_DIR = {
  front: new THREE.Vector3(1, 0, 0),
  rear: new THREE.Vector3(-1, 0, 0),
  side: new THREE.Vector3(0, 0, 1),
  top: new THREE.Vector3(0, 1, 0),
};

/** 改某个开关的状态并触发它自己的 change 逻辑（顶部按钮用）。 */
function setToggle(id, checked) {
  const el = document.getElementById(id);
  if (!el) return;
  el.checked = checked;
  el.dispatchEvent(new Event('change'));
}

function setView(view) {
  state.view = view;
  document.querySelectorAll('.view-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  applyView();
}

/** 把当前视角模式真正落到相机上（换车、改窗口、切模式都要走一遍）。 */
function applyView() {
  if (state.view === '3d') {
    activeCamera = perspCamera;
    controls.object = perspCamera;
    controls.maxPolarAngle = Math.PI;
    perspCamera.up.set(0, 1, 0);
    fitCamera();
    return;
  }
  activeCamera = orthoCamera;
  controls.object = orthoCamera;
  controls.maxPolarAngle = Math.PI;
  fitOrthoCamera(VIEW_DIR[state.view]);
}

/* ---------------------------- 载具列表 ---------------------------- */

/**
 * 左侧列表与「碰撞规则 / 修复规则」两表共用的分组与排序（唯一基准）：
 * - 场景武器优先进「场景武器」组（即使带 mapTags 也不会被地图载具吞掉）；
 * - 地图载具按 烬区 → 摩加迪沙 → 天际港，同 tag 内保持 vehicles 数组顺序；
 * - 组顺序固定：地面 / 空中 / 水上 / 地图载具 / 场景武器 / 其他。
 */
function groupedVehicles() {
  // 场景武器单独成组：即使条目将来带上 mapTags，也优先归「场景武器」，不被地图载具吞掉。
  const isSceneWeapon = (v) => v.domain === '场景武器';
  const isMapVehicle = (v) => !isSceneWeapon(v) && (v.mode !== '全面战场' || (v.mapTags || []).length > 0);
  const groups = { 地面: [], 空中: [], 水上: [], 地图载具: [], 场景武器: [], 其他: [] };
  ((state.data && state.data.vehicles) || []).forEach((v) => {
    // 场景武器组内顺序 = vehicles 数组顺序（不参与下面的地图载具排序）
    if (isSceneWeapon(v)) groups['场景武器'].push(v);
    else if (isMapVehicle(v)) groups['地图载具'].push(v);
    else (groups[v.domain] || groups['其他']).push(v);
  });
  // 用户点名：烬区巡线悍马放在地图载具系列第一个；同 tag 内保持数组顺序。
  const order = { 烬区: 0, 摩加迪沙: 1, 天际港: 2 };
  const tagOf = (v) => (v.mode !== '全面战场' ? v.mode : (v.mapTags || [])[0]);
  groups['地图载具'].sort((a, b) => (order[tagOf(a)] ?? 9) - (order[tagOf(b)] ?? 9));
  return Object.entries(groups)
    .filter(([, list]) => list.length)
    .map(([domain, list]) => ({ domain, list }));
}

/** 左侧选项的扁平顺序；碰撞规则 / 修复规则表按它排序（场景武器、占位行都跟着这个顺序）。 */
function orderedVehicles() {
  return groupedVehicles().flatMap((group) => group.list);
}

function renderVehicleList() {
  const container = document.getElementById('vehicleGroups');
  container.innerHTML = '';
  groupedVehicles().forEach(({ domain, list }) => {
    const title = document.createElement('div');
    title.className = 'group-title';
    title.textContent = domain;
    container.appendChild(title);
    list.forEach((v) => {
      const button = document.createElement('button');
      button.className = 'vehicle-item';
      button.dataset.id = v.id;
      button.textContent = v.name;
      button.title = '';
      button.addEventListener('click', () => selectVehicle(v.id));
      container.appendChild(button);
    });
  });
}

function selectVehicle(id) {
  const vehicle = state.data.vehicles.find((v) => v.id === id);
  if (!vehicle) return;
  state.vehicle = vehicle;
  crew ??= createCrew(scene, target => {
    if (state.view !== '3d') setView('3d');
    const direction = perspCamera.position.clone().sub(controls.target).normalize();
    controls.target.copy(target);
    perspCamera.position.copy(target).addScaledVector(direction, Math.max(2.4, 2.2 / perspCamera.aspect));
    controls.update();
  }, applyView);
  crew.select(vehicle);
  state.selectedBoxIndex = -1;
  state.explode = 0;
  const slider = document.getElementById('explode');
  if (slider) slider.value = '0';
  document.querySelectorAll('.vehicle-item').forEach((el) =>
    el.classList.toggle('active', Number(el.dataset.id) === id));
  const activeItem = document.querySelector('.vehicle-item.active');
  if (activeItem) activeItem.scrollIntoView({ block: 'nearest' });

  renderVehicleInfo();
  renderBoxList();
  renderBoxInfo();
  buildHitBoxes();
  buildModel();
  renderTable();          // 底部伤害表跟着当前载具走
  if (state.mode === 'sol') updateSolStatus();
}

/* ---------------------------- 车体加载 ---------------------------- */

const gltfCache = new Map();

/**
 * 导出的骨骼网格在 three.js 里会被骨架矩阵带偏：M1A4 的炮管会掉到车底、
 * 天线会缩成一个点拉着几条细线、底盘会塌掉。原因是这份 GLB 的
 * 逆绑定矩阵/骨架姿态与本机导出不完全一致。
 * 这里统一只取「绑定姿态的顶点」当普通静态网格用——顶点本来就是正确的形状，
 * 位置交给蓝图里的 RelativeLocation 决定，实测与三维可视化报告里的包围盒完全吻合。
 */
function flattenSkinned(scene) {
  const skinned = [];
  scene.traverse((child) => { if (child.isSkinnedMesh) skinned.push(child); });
  skinned.forEach((child) => {
    const mesh = new THREE.Mesh(child.geometry, child.material);
    mesh.name = child.name;
    mesh.position.copy(child.position);
    mesh.quaternion.copy(child.quaternion);
    mesh.scale.copy(child.scale);
    mesh.visible = child.visible;
    child.parent.add(mesh);
    child.parent.remove(child);
  });
  return scene;
}

function loadGltf(url) {
  if (!gltfCache.has(url)) {
    gltfCache.set(url, (async () => {
      const pkg = await mfpkFor(url);
      if (pkg && pkg.entries.has(url)) {
        const entry = pkg.entries.get(url);
        try {
          const gltf = await pkg.loader.parseAsync(pkg.buf.slice(entry.offset, entry.offset + entry.size), '');
          flattenSkinned(gltf.scene);
          return gltf;
        } catch (error) {
          console.error('模型加载失败(MFPK)', url, error);
          return null;
        }
      }
      return new Promise((resolve) => {
        gltfLoader.load(bust(url), (gltf) => {
          flattenSkinned(gltf.scene);
          resolve(gltf);
        }, undefined, (error) => {
          console.error('模型加载失败', url, error);
          resolve(null);
        });
      });
    })());
  }
  return gltfCache.get(url);
}

function loadTexture(url) {
  if (textureCache.has(url)) return textureCache.get(url);
  const promise = (async () => {
    const apply = (tex) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 4;
      tex.flipY = false;
      return tex;
    };
    const pkg = await mfpkFor(url);
    if (pkg && pkg.entries.has(url)) {
      const entry = pkg.entries.get(url);
      const blob = new Blob([pkg.buf.slice(entry.offset, entry.offset + entry.size)],
        { type: entry.mime || 'image/jpeg' });
      const objUrl = URL.createObjectURL(blob);
      return new Promise((resolve) => {
        texLoader.load(objUrl, (tex) => resolve(apply(tex)), undefined, () => resolve(null));
      });
    }
    return new Promise((resolve) => {
      texLoader.load(bust(url), (tex) => resolve(apply(tex)), undefined, () => resolve(null));
    });
  })();
  textureCache.set(url, promise);
  return promise;
}

async function loadMaterialSet(entry) {
  const textures = {};
  await Promise.all(Object.entries(entry.materials || {}).map(async ([name, url]) => {
    textures[name] = await loadTexture(url);
  }));
  return textures;
}

function applyMaterials(object, textures) {
  object.traverse((child) => {
    if (!child.isMesh) return;
    const name = child.material?.name || '';
    const isGlass = /glass|window/i.test(name);
    const tex = textures ? textures[name] : null;
    const material = new THREE.MeshStandardMaterial({
      map: tex || null,
      color: isGlass ? 0xbfe4f2 : (tex ? 0xffffff : 0x98a6b6),
      metalness: isGlass ? 0.05 : 0.28,
      roughness: isGlass ? 0.08 : 0.68,
      transparent: isGlass,
      opacity: isGlass ? 0.32 : 1,
      depthWrite: !isGlass,
      side: isGlass ? THREE.DoubleSide : THREE.FrontSide,
    });
    // 换材质时必须把原来的材质名带上：同一个网格第二次套贴图全靠它找对应关系
    material.name = name;
    child.material = material;
    if (child.geometry) child.geometry.computeBoundingBox();
  });
}

function place(object, loc, quat, scale) {
  object.position.copy(toVec3(loc || [0, 0, 0]));
  object.quaternion.copy(quat ? new THREE.Quaternion(quat[0], quat[1], quat[2], quat[3])
    : new THREE.Quaternion());
  if (scale) object.scale.set(scale[0], scale[1], scale[2]);
}

/**
 * 加载当前载具的全部外观件。
 *
 * 模型是异步下载的，而玩家可能在中途连着点好几辆车：如果不做处理，先点的那辆车
 * 会在「已经清过场」之后才把网格挂进来，屏幕上就出现两辆车叠在一起（例如轻坦压在
 * AAV 上）。所以每次调用先领一个令牌，任何 await 回来之后只要令牌已经不是最新的
 * 就直接退出，绝不往场景里塞东西。
 */
function currentWeaponOption(vehicle, slot) {
  const choices = state.weaponSlots[vehicle.id] || {};
  return (slot.options || []).find((o) => o.weaponId === choices[slot.id])
    || (slot.options || []).find((o) => o.default)
    || (slot.options || [])[0] || null;
}

function activeSlotPartNames(vehicle) {
  const names = new Set();
  (vehicle.weaponSlots || []).forEach((slot) => {
    const option = currentWeaponOption(vehicle, slot);
    (option?.parts || []).forEach((name) => names.add(name));
  });
  return names;
}

function currentModelForm(vehicle) {
  // 场景武器不再提供状态 / 损毁切换（损毁模式已整体移除）；通用形态只服务既有载具（如 LSV 三形态）。
  if (vehicle?.domain === '场景武器') return null;
  const forms = vehicle?.modelVariants || [];
  if (!forms.length) return null;
  return forms.find((f) => f.key === state.modelForms[vehicle.id]) || forms[0];
}

/**
 * 参与加载的外观件：场景武器只取正常件（损毁模式已移除）。
 * 即使数据里还残留 destroyed 件 / modelVariants，也一律忽略，保证只加载正常模型。
 */
function modelPartsFor(vehicle) {
  const all = vehicle.modelParts || [];
  if (!vehicle || vehicle.domain !== '场景武器') return all;
  return all.filter((part) => part.variant !== 'destroyed' && !/destruct/i.test(part.name || ''));
}

async function buildModel() {
  const token = ++modelToken;
  const stale = () => token !== modelToken;
  const vehicle = state.vehicle;

  modelGroup.clear();
  modelGroup.userData.parts = [];
  modelGroup.visible = state.showModels;
  Object.values(layerGroups).forEach((g) => g.clear());
  collisionMeshMaterials = [];

  const status = document.getElementById('status');
  if (status) status.textContent = `载入 ${vehicle.name}…`;

  const allParts = modelPartsFor(vehicle);
  const form = currentModelForm(vehicle);
  const allowedParts = form && form.parts && form.parts.length ? new Set(form.parts) : null;
  const activeSlots = activeSlotPartNames(vehicle);
  const parts = allParts.filter((part) => !part.unplaced
    && (!allowedParts || allowedParts.has(part.name))
    && (!part.slotId || activeSlots.has(part.name)));
  // 调试用：?vaneCand=NN 时，用 _vane_angles 下的候选挡板 GLB 覆盖 AAV7_Base
  const vaneCand = new URLSearchParams(location.search).get('vaneCand');
  const loaded = await Promise.all(parts.map(async (part) => {
    if (part.primitive) return { part, object: makePrimitivePart(part) };
    const url = (vaneCand && part.name === 'AAV7_Base')
      ? `_vane_angles/cand_${String(vaneCand).padStart(2, '0')}.glb`
      : part.url;
    const gltf = await loadGltf(url);
    if (!gltf || stale()) return null;
    applyMaterials(gltf.scene, await loadMaterialSet(part));
    if (stale()) return null;
    return { part, object: gltf.scene.clone(true) };
  }));
  if (stale()) return;

  await buildWheels(token, vehicle);
  if (stale()) return;
  await buildTracks(token, vehicle);
  if (stale()) return;
  await buildCollisionMeshes(token, vehicle);
  if (stale()) return;
  buildCollisionBoxes(vehicle);

  const ok = loaded.filter(Boolean).length;
  const volumes = vehicle.hitBoxes.filter((b) => !b.point).length;
  const skipped = allParts.filter((part) => part.unplaced).length;
  if (status) {
    if (vehicle.domain === '场景武器') {
      // 场景武器没有部位命中盒 / 状态切换：只报外观件，避免「命中盒 0」误导
      status.textContent = `外观件 ${ok}/${parts.length} · 无部位命中盒`
        + (skipped ? ` · 未定位 ${skipped}` : '');
    } else {
      status.textContent = `外观件 ${ok}/${parts.length}`
        + ` · 轮 ${(vehicle.modelWheels || []).reduce((n, w) => n + w.transforms.length, 0) + vehicle.modelParts.filter(p => p.role === 'wheel').length}`
        + ` · 履带 ${(vehicle.modelTracks || []).length}`
        + ` · 命中盒 ${volumes}`
        + (skipped ? ` · 未定位 ${skipped}` : '');
    }
  }
  modelGroup.userData.parts = loaded.filter(Boolean);
  modelGroup.userData.parts.forEach(({ object }) => modelGroup.add(object));
  layoutParts();
  computeBounds(vehicle);
  applyView();
}

function makePrimitivePart(part) {
  if (part.primitive === 'cylinder') {
    const object = new THREE.Mesh(
      new THREE.CylinderGeometry(part.radius || 0.05, part.radius || 0.05, part.height || 1, 12),
      new THREE.MeshStandardMaterial({ color: part.color || 0x4b5563, metalness: 0.4, roughness: 0.5 }),
    );
    object.name = part.name;
    return object;
  }
  return new THREE.Group();
}

/* 只换一个武器槽：保留其它模型、相机和视角，不重新载入整台车。 */
let weaponRevision = 0;
async function updateWeaponSlot(slotId) {
  const vehicle = state.vehicle;
  const slot = (vehicle.weaponSlots || []).find((s) => s.id === slotId);
  if (!slot) return;
  // 按实例核对全部武器槽，避免同名左右件互相覆盖或快速切换后旧请求回写。
  const serial = ++weaponRevision;
  const token = modelToken;
  const before = modelGroup.userData.parts || [];
  if (!before.length) return buildModel();
  const names = activeSlotPartNames(vehicle);
  const form = currentModelForm(vehicle);
  const desired = modelPartsFor(vehicle).filter(p => !p.unplaced
    && (!form?.parts?.length || form.parts.includes(p.name))
    && (!p.slotId || names.has(p.name)));
  const retained = new Map(before.map(e => [e.part, e]));
  const next = await Promise.all(desired.map(async part => {
    if (retained.has(part)) return retained.get(part);
    const gltf = await loadGltf(part.url);
    if (!gltf) return null;
    const object = gltf.scene.clone(true);
    applyMaterials(object, await loadMaterialSet(part));
    return {part, object};
  }));
  if (token !== modelToken || serial !== weaponRevision || state.vehicle !== vehicle) return;
  before.forEach(e => { if (!desired.includes(e.part)) modelGroup.remove(e.object); });
  modelGroup.userData.parts = next.filter(Boolean);
  modelGroup.userData.parts.forEach(e => { if (!retained.has(e.part)) modelGroup.add(e.object); });
  const activeNames = names;
  layoutParts();

  const status = document.getElementById('status');
  if (status) {
    const total = (vehicle.modelParts || []).filter((part) => !part.unplaced
      && (!part.slotId || activeNames.has(part.name))).length;
    const volumes = vehicle.hitBoxes.filter((b) => !b.point).length;
    status.textContent = `外观件 ${modelGroup.userData.parts.length}/${total}`
      + ` · 轮 ${(vehicle.modelWheels || []).reduce((n, w) => n + w.transforms.length, 0) + vehicle.modelParts.filter(p => p.role === 'wheel').length}`
      + ` · 履带 ${(vehicle.modelTracks || []).length}`
      + ` · 命中盒 ${volumes}`;
  }
}

/* 实例化轮组：位置直接来自蓝图 InitWheelTransforms */
async function buildWheels(token, vehicle) {
  for (const group of vehicle.modelWheels || []) {
    const gltf = await loadGltf(group.url);
    if (!gltf || token !== modelToken) return;
    const textures = await loadMaterialSet(group);
    if (token !== modelToken) return;
    applyMaterials(gltf.scene, textures);
    group.transforms.forEach((transform) => {
      const object = gltf.scene.clone(true);
      place(object, transform.loc, transform.quat, transform.scale);
      modelGroup.add(object);
    });
  }
}

/* 履带链节：沿蓝图样条按 TrackSize 等距铺链节 */
const TRACK_LINK_LIMIT = 200;

async function buildTracks(token, vehicle) {
  for (const track of vehicle.modelTracks || []) {
    const gltf = await loadGltf(track.url);
    if (!gltf || token !== modelToken) return;
    const textures = await loadMaterialSet(track);
    if (token !== modelToken) return;
    const offset = toVec3(track.loc);
    const curve = new THREE.CatmullRomCurve3(
      track.points.map((p) => toVec3(p).add(offset)), false, 'catmullrom', 0.5);
    const length = curve.getLength();
    const spacing = Math.max(0.05, (track.size || 20) / 100);
    const count = Math.min(TRACK_LINK_LIMIT, Math.max(2, Math.round(length / spacing)));
    applyMaterials(gltf.scene, textures);
    for (let i = 0; i < count; i += 1) {
      const t = count === 1 ? 0 : i / (count - 1);
      const point = curve.getPointAt(t);
      const tangent = curve.getTangentAt(t);
      const object = gltf.scene.clone(true);
      object.position.copy(point);
      object.quaternion.setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.atan2(tangent.y, tangent.x));
      modelGroup.add(object);
    }
  }
}

/* _COL 简化碰撞网格：贴着对应外观件画一层淡青色“碰撞皮” */
async function buildCollisionMeshes(token, vehicle) {
  for (const entry of vehicle.collisionMeshes || []) {
    const gltf = await loadGltf(entry.url);
    if (!gltf || token !== modelToken) return;
    const part = entry.partIndex >= 0 ? vehicle.modelParts[entry.partIndex] : null;
    gltf.scene.traverse((child) => {
      if (!child.isMesh) return;
      // 车体关掉时这份碰撞体会被单独查看，所以要让它可以变实一点、双面可见
      child.material = new THREE.MeshBasicMaterial({
        color: COLLISION_MESH_COLOR, transparent: true, opacity: 0.22,
        depthWrite: false, side: THREE.DoubleSide,
      });
      collisionMeshMaterials.push(child.material);
    });
    const object = gltf.scene.clone(true);
    place(object, part?.loc, part?.quat, part?.scale);
    layerGroups.colmesh.add(object);
  }
  refreshCollisionMeshStyle();
}

/** 车体隐藏时把实车碰撞体画得更实，方便单独观察子弹判定体。 */
function refreshCollisionMeshStyle() {
  const solo = !state.showModels;
  collisionMeshMaterials.forEach((material) => {
    material.opacity = solo ? 0.5 : 0.22;
    material.depthWrite = solo;   // 单独看的时候按实体画，叠在车体上时不要挡车
  });
}

/* 车辆撞击 / 底盘 / 装配体：只画线框，避免盖住部位盒（AI 导航盒、蓝图碰撞体两层已移除） */
function buildCollisionBoxes(vehicle) {
  const layers = vehicle.collisionLayers || {};
  Object.entries(LAYER_COLORS).forEach(([key, color]) => {
    const boxes = layers[key] || [];
    for (const box of boxes) {
      if (!Array.isArray(box.extent)) continue;
      // extent 是 UE 半尺寸厘米，轴序 x / z / y 同现有逻辑
      const size = box.extent.map((e) => (e || 0) * S * 2);
      const geometry = new THREE.BoxGeometry(size[0], size[2], size[1]);
      const lines = new THREE.LineSegments(
        new THREE.EdgesGeometry(geometry),
        new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.9, depthTest: false }),
      );
      lines.renderOrder = 5;
      place(lines, box.loc, box.quat);
      layerGroups[key].add(lines);
    }
  });
}

function layoutParts() {
  const parts = modelGroup.userData.parts || [];
  const k = 1 + state.explode * 1.6;
  parts.forEach(({ part, object }) => {
    const scale = part.role === 'body' ? 1 : k;
    object.position.copy(toVec3(part.loc)).multiplyScalar(scale);
    object.position.y += (part.role === 'body' ? 0 : state.explode * 0.6);
    object.quaternion.copy(part.quat
      ? new THREE.Quaternion(part.quat[0], part.quat[1], part.quat[2], part.quat[3])
      : new THREE.Quaternion());
    if (part.scale) object.scale.set(part.scale[0], part.scale[1], part.scale[2]);
    else object.scale.set(1, 1, 1);
  });
  // 钉在模型件上的点位标记（目前是炮塔）要跟着一起分解，不然一拉就脱位
  boxMeshes.forEach((mesh) => {
    const part = mesh.userData.anchor;
    if (!part) return;
    const scale = part.role === 'body' ? 1 : k;
    mesh.position.copy(toVec3(part.loc)).multiplyScalar(scale);
    mesh.position.y += (part.role === 'body' ? 0 : state.explode * 0.6);
  });
}

/* ---------------------------- 命中盒 ---------------------------- */

function boxColor(name, ignore) {
  if (ignore) return COLORS.ignore;
  if (name.includes('爆反')) return COLORS.era;
  if (name.includes('发动机')) return COLORS.engine;
  if (name.includes('前部')) return COLORS.front;
  if (name.includes('履带')) return COLORS.track;
  if (name.includes('炮塔') || name.includes('武器站')) return COLORS.turret;
  return COLORS.side;
}

/**
 * 零体积「点位」命中盒（炮塔、防爆装甲等）在蓝图里没有自己的坐标，
 * translation 全是 0。能对上外观件的（炮塔 → role=turret）就钉在对应件上，
 * 对不上的返回 null：宁可不在场景里画，也不要在车体正中央丢一个看不出是什么的点。
 */
function pointAnchor(box) {
  const part = (state.vehicle.parts || []).find((p) => p.id === box.instance) || {};
  const kind = part.kind || '';
  // 1) 蓝图里的部位组件名（GTQ-35 的防爆装甲就是 Tank_GTQ_Capstan01…04）
  //    和外观件名对得上时直接钉在外观件上；不同载具的缩写可能差 35 之类，按尾部匹配。
  const norm = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const raw = norm(box.raw || part.component || '');
  const candidates = (state.vehicle.modelParts || []).filter((p) => p.name && !p.unplaced);
  if (raw.length >= 6) {
    const exact = candidates.find((p) => norm(p.name) === raw);
    if (exact) return exact;
    const tail = raw.slice(-9);
    const byTail = candidates.find((p) => norm(p.name).endsWith(tail));
    if (byTail) return byTail;
  }
  // 2) 炮塔 / 武器站这类零体积点位没有自己的坐标，按 role 挂到对应外观件。
  const roles = /炮塔|武器站/.test(kind) ? ['turret', 'gun'] : [];
  for (const role of roles) {
    const modelPart = (state.vehicle.modelParts || []).find((p) => p.role === role);
    if (modelPart && modelPart.loc) return modelPart;
  }
  return null;
}

/** 命中盒在场景里的落点（分解视图的偏移也会算进去）；无体积又对不上模型的返回 null。 */
function boxAnchorVec(box) {
  if (!box.point) return toVec3(box.translation);
  const part = pointAnchor(box);
  if (!part) return null;
  const scale = part.role === 'body' ? 1 : 1 + state.explode * 1.6;
  const v = toVec3(part.loc).multiplyScalar(scale);
  v.y += part.role === 'body' ? 0 : state.explode * 0.6;
  return v;
}

function buildHitBoxes() {
  boxGroup.clear();
  boxMeshes = [];
  state.vehicle.hitBoxes.forEach((box, index) => {
    if (box.point) {
      // 零体积的“点位”（炮塔点、装甲部件点）：画个小八面体标记
      const anchor = boxAnchorVec(box);
      if (!anchor) return;                      // 没有可对位的模型件就不画
      const marker = new THREE.Mesh(
        new THREE.OctahedronGeometry(0.16),
        // 点位是标记不是几何体：关掉深度测试，免得埋在炮塔模型里面看不见
        new THREE.MeshBasicMaterial({
          color: COLORS.turret, transparent: true, opacity: 0.95, depthTest: false,
        }),
      );
      marker.position.copy(anchor);
      marker.quaternion.copy(toQuat(box.rotation));
      marker.userData.index = index;
      marker.userData.anchor = pointAnchor(box); // 分解视图里要跟着炮塔一起走
      boxGroup.add(marker);
      boxMeshes.push(marker);
      return;
    }
    const size = box.extent.map((e) => (e || 0) * S * 2);
    const geometry = new THREE.BoxGeometry(size[0], size[2], size[1]);
    const color = boxColor(box.name, box.ignore);
    const material = new THREE.MeshBasicMaterial({
      color, transparent: true, opacity: state.boxAlpha, depthWrite: false,
    });
    const mesh = new THREE.Mesh(geometry, material);
    const edges = new THREE.LineSegments(
      new THREE.EdgesGeometry(geometry),
      new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.95 }),
    );
    mesh.add(edges);
    mesh.position.copy(toVec3(box.translation));
    mesh.quaternion.copy(toQuat(box.rotation));
    mesh.userData.index = index;
    boxGroup.add(mesh);
    boxMeshes.push(mesh);
  });
  boxGroup.visible = state.showBoxes;
  applyBoxAlpha();
}

function applyBoxAlpha() {
  boxMeshes.forEach((mesh, i) => {
    const selected = i === state.selectedBoxIndex;
    if (mesh.geometry?.type === 'OctahedronGeometry') {
      mesh.material.opacity = selected ? 1 : 0.85;
      return;
    }
    if (!state.boxFill) {
      mesh.material.opacity = 0;
      return;
    }
    mesh.material.opacity = selected ? Math.min(0.75, state.boxAlpha + 0.25) : state.boxAlpha;
  });
}

/* ---------------------------- 相机 ---------------------------- */

function computeBounds(vehicle) {
  const box = new THREE.Box3();
  crew?.includeOperator(box);
  let has = false;
  (modelGroup.userData.parts || []).forEach(({ part }) => {
    if (!part.min || !part.max) return;
    const local = new THREE.Box3(
      new THREE.Vector3(part.min[0], part.min[1], part.min[2]),
      new THREE.Vector3(part.max[0], part.max[1], part.max[2]),
    );
    const matrix = new THREE.Matrix4().compose(
      toVec3(part.loc),
      part.quat ? new THREE.Quaternion(part.quat[0], part.quat[1], part.quat[2], part.quat[3]) : new THREE.Quaternion(),
      new THREE.Vector3(1, 1, 1),
    );
    box.union(local.applyMatrix4(matrix));
    has = true;
  });
  (vehicle.hitBoxes || []).forEach((b) => {
    const half = new THREE.Vector3(
      Math.abs(b.extent[0] || 0) * S, Math.abs(b.extent[2] || 0) * S, Math.abs(b.extent[1] || 0) * S,
    );
    const center = toVec3(b.translation);
    box.union(new THREE.Box3(center.clone().sub(half), center.clone().add(half)));
    has = true;
  });
  // 轮组、履带、撞击碰撞盒也要包进来，不然相机可能切掉它们
  (vehicle.modelWheels || []).forEach((group) => {
    group.transforms.forEach((transform) => {
      box.union(localBox(group.min, group.max, transform.loc, transform.quat, transform.scale));
      has = true;
    });
  });
  (vehicle.modelTracks || []).forEach((track) => {
    const offset = toVec3(track.loc);
    track.points.forEach((point) => {
      const world = toVec3(point).add(offset);
      box.union(new THREE.Box3(world.clone().subScalar(0.3), world.clone().addScalar(0.3)));
      has = true;
    });
  });
  ['impact', 'chassis'].forEach((key) => {
    ((vehicle.collisionLayers || {})[key] || []).forEach((entry) => {
      box.union(localBox(
        [-entry.extent[0] * S, -entry.extent[1] * S, -entry.extent[2] * S],
        [entry.extent[0] * S, entry.extent[1] * S, entry.extent[2] * S],
        entry.loc, entry.quat, [1, 1, 1]));
      has = true;
    });
  });
  state.bounds = has ? box : null;
}

/** 把“glTF 米制局部包围盒 + UE 厘米制变换”换算成世界包围盒。 */
function localBox(min, max, loc, quat, scale) {
  const local = new THREE.Box3(
    new THREE.Vector3(min[0], min[1], min[2]),
    new THREE.Vector3(max[0], max[1], max[2]),
  );
  const matrix = new THREE.Matrix4().compose(
    toVec3(loc || [0, 0, 0]),
    quat ? new THREE.Quaternion(quat[0], quat[1], quat[2], quat[3]) : new THREE.Quaternion(),
    new THREE.Vector3(...(scale || [1, 1, 1])),
  );
  return local.applyMatrix4(matrix);
}

function fitCamera() {
  const box = state.bounds;
  if (!box) return;
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  // 视觉重心略高于包围盒中心（底盘/履带被算进了包围盒），把镜头落点抬高一点，让车体往下坐
  const target = center.clone().add(new THREE.Vector3(0, size.y * 0.08, 0));
  controls.target.copy(target);
  const fovV = THREE.MathUtils.degToRad(perspCamera.fov);
  const fovH = 2 * Math.atan(Math.tan(fovV / 2) * perspCamera.aspect);
  const dir = new THREE.Vector3(0.66, 0.34, 0.68).normalize();
  const distance = frameDistance(box, target, dir, fovV, fovH);
  activeCamera.position.copy(target).addScaledVector(dir, distance);
  perspCamera.near = Math.max(0.05, distance / 400);
  perspCamera.far = distance * 80;
  perspCamera.updateProjectionMatrix();
  controls.update();
}

/** 让包围盒的 8 个角刚好落进视锥所需的相机距离（比用外接球贴合得多）。 */
function frameDistance(box, center, dir, fovV, fovH) {
  const up0 = Math.abs(dir.y) > 0.95 ? new THREE.Vector3(0, 0, -1) : new THREE.Vector3(0, 1, 0);
  const right = new THREE.Vector3().crossVectors(up0, dir).normalize();
  const up = new THREE.Vector3().crossVectors(dir, right).normalize();
  const tanV = Math.tan(fovV / 2) || 0.4;
  const tanH = Math.tan(fovH / 2) || 0.4;
  let distance = 0;
  for (let i = 0; i < 8; i += 1) {
    const corner = new THREE.Vector3(
      i & 1 ? box.max.x : box.min.x,
      i & 2 ? box.max.y : box.min.y,
      i & 4 ? box.max.z : box.min.z,
    ).sub(center);
    const depth = corner.dot(dir);
    distance = Math.max(distance,
      depth + Math.abs(corner.dot(right)) / tanH,
      depth + Math.abs(corner.dot(up)) / tanV);
  }
  return distance * 0.92 + 0.15;
}

function updateOrtho() {
  const viewport = document.getElementById('viewport');
  const aspect = viewport.clientWidth / Math.max(1, viewport.clientHeight);
  const box = state.bounds;
  const radius = box ? box.getBoundingSphere(new THREE.Sphere()).radius : 6;
  // 调试用：?zoom=3 放大正交视图
  const zoom = Math.max(0.1, Number(new URLSearchParams(location.search).get('zoom') || 1) || 1);
  const half = (box ? orthoHalf(box, aspect) : 6) / zoom;
  orthoCamera.near = -radius * 4 - 20;
  orthoCamera.far = radius * 4 + 20;
  orthoCamera.left = -half * aspect;
  orthoCamera.right = half * aspect;
  orthoCamera.top = half;
  orthoCamera.bottom = -half;
  orthoCamera.updateProjectionMatrix();
}

/** 正交投影时，按当前视角方向算出需要的半高。 */
function orthoHalf(box, aspect) {
  const center = box.getCenter(new THREE.Vector3());
  const dir = new THREE.Vector3().subVectors(activeCamera.position, center).normalize();
  const up0 = Math.abs(dir.y) > 0.95 ? new THREE.Vector3(0, 0, -1) : new THREE.Vector3(0, 1, 0);
  const right = new THREE.Vector3().crossVectors(up0, dir).normalize();
  const up = new THREE.Vector3().crossVectors(dir, right).normalize();
  let halfW = 0;
  let halfH = 0;
  for (let i = 0; i < 8; i += 1) {
    const corner = new THREE.Vector3(
      i & 1 ? box.max.x : box.min.x,
      i & 2 ? box.max.y : box.min.y,
      i & 4 ? box.max.z : box.min.z,
    ).sub(center);
    halfW = Math.max(halfW, Math.abs(corner.dot(right)));
    halfH = Math.max(halfH, Math.abs(corner.dot(up)));
  }
  return Math.max(halfH, halfW / Math.max(0.3, aspect)) * 1.06 + 0.3;
}

function fitOrthoCamera(dir) {
  const box = state.bounds;
  if (!box) return;
  const center = box.getCenter(new THREE.Vector3());
  const radius = box.getBoundingSphere(new THREE.Sphere()).radius;
  // 调试用：?shiftX=-4 把正交视图的取景中心沿 X 平移，方便放大看车头部件
  const shiftX = Number(new URLSearchParams(location.search).get('shiftX') || 0);
  const target = center.clone().add(new THREE.Vector3(shiftX, 0, 0));
  controls.target.copy(target);
  activeCamera.position.copy(target).addScaledVector(dir, radius * 3 + 10);
  activeCamera.up.set(0, 1, 0);
  if (Math.abs(dir.y) > 0.9) activeCamera.up.set(0, 0, -1);
  updateOrtho();
  controls.update();
}

/* ---------------------------- 拾取 ---------------------------- */

const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();

function toPointer(event) {
  const rect = renderer.domElement.getBoundingClientRect();
  pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
  pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
}

function pick(event) {
  toPointer(event);
  raycaster.setFromCamera(pointer, activeCamera);
  const hits = raycaster.intersectObjects(boxMeshes, false);
  return hits.length ? hits[0].object.userData.index : -1;
}

function onClick(event) {
  state.selectedBoxIndex = pick(event);
  applyBoxAlpha();
  renderBoxList();
  renderBoxInfo();
}

function onMove(event) {
  if (!state.showLabels) { hoverLabel.style.display = 'none'; return; }
  const index = pick(event);
  if (index < 0) { hoverLabel.style.display = 'none'; return; }
  const box = state.vehicle.hitBoxes[index];
  hoverLabel.textContent = `${box.name} · ×${box.scaling}`;
  hoverLabel.style.display = 'block';
  const rect = renderer.domElement.getBoundingClientRect();
  hoverLabel.style.left = `${event.clientX - rect.left}px`;
  hoverLabel.style.top = `${event.clientY - rect.top}px`;
}

/* ---------------------------- 侧栏 ---------------------------- */

function translateDebuff(key) {
  const map = {
    EngineDebuffRatio: '发动机功率惩罚',
    TrackDebuffRatio: '履带机动惩罚',
    WeaponRoateDebuffRatio: '炮塔转向惩罚',
  };
  return map[key] || key;
}

/* 长英文标识（蓝图名 / 组件名 / 网格名）在 _ . / - 与驼峰处插入 <wbr>，窄栏里优先在这些位置换行。 */
function softWrapId(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/([_./-])(?=.)/g, '$1<wbr>')
    .replace(/([a-z0-9])([A-Z])/g, '$1<wbr>$2');
}

/**
 * 场景武器专属信息卡：蓝图、伤害行与射击间隔、耐久来源、可维修与说明。
 * 只有 v.domain === '场景武器' 且带 sceneWeapon 元数据时才输出；既有载具返回空串，保持原信息卡不变。
 */
function sceneWeaponInfoHtml(v) {
  if (!v || v.domain !== '场景武器') return '';
  const sw = v.sceneWeapon || null;
  if (!sw) return '';
  const num = (n) => String(Number(Number(n).toFixed(4)));
  const soft = softWrapId;
  const gadgets = (state.data && state.data.gadgets) || [];
  // 对应「步兵技能伤害 → 场景武器」里同名的一行：射击间隔与基础伤害优先取蓝图元数据，缺省再回退到该行。
  const row = sw && sw.weaponRow
    ? gadgets.find((r) => r.name === sw.weaponRow && /场景武器/.test(r.owner || '')) || null
    : null;
  const interval = sw && sw.fireInterval != null ? Number(sw.fireInterval) : (row ? row.fireInterval : null);
  const intervalText = interval == null
    ? '—'
    : `${num(interval)} 秒${row && row.base != null ? `（该行基础伤害 ${num(row.base)}）` : ''}`;
  const bpIntervalNote = sw && sw.bpFireInterval != null && interval != null
    && Number(sw.bpFireInterval) !== Number(interval)
    ? `<div class="owner" style="margin-top:4px">对应伤害行沿用 ${num(interval)} 秒；蓝图 WeaponAttributeTable 的基准为 ${num(sw.bpFireInterval)} 秒（RecId ${sw.weaponRecId ?? v.id}）。</div>`
    : '';
  // 耐久来源在窄栏里只显示属性名（MaxHealth），完整路径放 title；蓝图行里已能看到蓝图名。
  const healthShort = sw.healthSource ? String(sw.healthSource).split('.').pop() : '';
  const maps = Array.isArray(sw.maps) ? sw.maps.length : 0;
  const archived = sw.archivedMapPlacements
    ? Object.entries(sw.archivedMapPlacements).map(([name, n]) => `${name} ${n} 处`).join('、')
    : '';
  const mapText = (maps || sw.mapCount)
    ? `${maps} 图 / ${sw.mapCount ?? '—'} 处${archived ? `；归档地图另有 ${archived}` : ''}`
    : '—';
  const gunnerRate = sw.explodeDamageToGunnerRate;
  return `
    <div class="card swcard">
      <h3>场景武器${sw.bp ? ` · ${sw.bp}` : ''}</h3>
      <div class="kv">
        <span>蓝图</span><span title="${sw.bpPath || ''}">${soft(sw.bp || '—')}</span>
        <span>场景武器类型</span><span title="${sw.sceneWeaponTypeSource || ''}">${soft(sw.sceneWeaponType || '—')}</span>
        <span>WeaponRecId</span><span title="${sw.weaponRecIdSource || ''}">${sw.weaponRecId ?? v.id ?? '—'}${sw.weaponTableKey ? `（${sw.weaponTableKey}）` : ''}</span>
        <span>对应伤害行</span><span>${sw.weaponRow ? `步兵技能伤害 → 场景武器 → ${sw.weaponRow}` : '—'}</span>
        <span>射击间隔</span><span title="${sw.fireIntervalSource || ''}">${intervalText}</span>
        <span>耐久来源</span><span title="${sw.healthSource || ''}">${healthShort || '—'}${sw.maxHealth != null ? `（${sw.maxHealth}）` : ''}</span>
        <span>可维修</span><span title="${sw.repair || 'GPSharedRepairComponent'}">${sw.repair === false ? '否' : '是（工程兵维修焊枪，详见修复规则）'}</span>
        <span>命中检测点</span><span>${soft(sw.damageCheckSocket || '—')}${sw.allowNormalDamage === false ? ' · 不受普通伤害' : ''}</span>
        <span>受击装甲</span><span>${v.armor || '—'}${v.armorKey ? `（${v.armorKey} 列）` : ''}</span>
        <span>爆炸对操作员</span><span>${gunnerRate == null ? '—（蓝图未配此字段）' : `×${num(gunnerRate)}（对操作员的伤害比例，不是对武器本体减免）`}</span>
        <span>地图部署</span><span>${mapText}</span>
      </div>
      ${bpIntervalNote}
      ${sw.armorNote ? `<div class="owner" style="margin-top:8px">${sw.armorNote}</div>` : ''}
      ${sw.hitBoxNote ? `<div class="owner" style="margin-top:4px">${sw.hitBoxNote}</div>` : ''}
    </div>`;
}

function renderVehicleInfo() {
  const v = state.vehicle;
  const isSceneWeapon = v.domain === '场景武器';
  // 有些车（玩家版武直、攻击艇）客户端里没有独立碰撞网格，子弹判定走外观网格本体，
  // 直接说清楚，免得用户以为是我们的数据缺了或者「只有一个小盒子」。
  const collisionNote = (v.collisionMeshes || []).length
    ? `${(v.collisionMeshes || []).length} 份`
    : isSceneWeapon
      ? '无独立碰撞网格（子弹按外观网格本体判定）'
      : ((v.collisionLayers?.impact || []).length || (v.collisionLayers?.assembly || []).length)
        ? '无独立碰撞网格（有蓝图碰撞盒）'
        : '无（该车没有独立碰撞网格，子弹判定按外观网格本体算）';
  const collisionBoxNote = !isSceneWeapon
    && ((v.collisionLayers?.impact || []).length || (v.collisionLayers?.assembly || []).length)
    ? `碰撞盒：载具主碰撞盒 ${(v.collisionLayers?.impact || []).length} 个、装配体盒 ${(v.collisionLayers?.assembly || []).length} 个（在上方「其他碰撞体」里勾选查看）。`
    : '';
  const plates = eraPlates(v);
  const form = currentModelForm(v);
  const formPartNames = form && form.parts && form.parts.length ? new Set(form.parts) : null;
  const allParts = modelPartsFor(v);
  // 场景武器不再有「状态 / 损毁」切换；形态选择只服务既有载具（如 LSV 三形态）。
  const formPicker = !isSceneWeapon && (v.modelVariants || []).length ? `
      <div class="owner" style="margin-top:8px"><b>${v.modelVariantLabel || '形态'}</b>
        <span class="chiprow" style="display:inline-flex;margin-left:6px">
          ${(v.modelVariants || []).map((f) =>
            `<button class="chip ${form && form.key === f.key ? 'on' : ''}" data-form="${f.key}">${f.label}</button>`).join('')}
        </span>
      </div>` : '';
  const slotPicker = (v.weaponSlots || []).length ? `
      <div class="owner" style="margin-top:8px"><b>武器槽</b>
        ${(v.weaponSlots || []).map((slot) => {
          const current = currentWeaponOption(v, slot);
          return `<label style="display:inline-flex;align-items:center;gap:5px;margin:4px 10px 0 0">
            <span>${slot.label}</span>
            <select class="weapon-slot-select" data-slot="${slot.id}">
              ${(slot.options || []).map((o) =>
                `<option value="${o.weaponId}" ${current && current.weaponId === o.weaponId ? 'selected' : ''}>${o.label}</option>`).join('')}
            </select>
          </label>`;
        }).join('')}
      </div>` : '';
  const activeNames = activeSlotPartNames(v);
  const activePartCount = allParts.filter((p) => !p.unplaced
    && (!p.slotId || activeNames.has(p.name))
    && (!formPartNames || formPartNames.has(p.name))).length;
  const crewPanel = document.getElementById('crew');
  document.getElementById('vehicleInfo').innerHTML = `
    <div class="card">
      <h3>${v.name}</h3>
      <div>
        <span class="pill">${v.category}</span>
        <span class="pill">${v.domain}</span>
        <span class="pill">${v.mode || '全面战场'}</span>
        <span class="pill">${v.armor || '—'}</span>
      </div>
      ${formPicker}${slotPicker}
      ${v.id === 1301009 ? '<div class="owner">采用 BlackHawk_V2 六座机身。仅显示已核对的蓝图碰撞盒。</div>' : ''}
      ${v.id === 1103011 ? '<div class="owner">车顶机枪按转台几何位置对齐，挂点尚未实机校准。</div>' : ''}
      ${[1301007,1301008,1301010].includes(v.id) ? '<div class="owner">起落架和动力部件按骨架静态挂点展示。</div>' : ''}
      <div class="kv" style="margin-top:8px">
        <span>总耐久</span><span>${v.hp ?? '—'}</span>
        <span>护盾</span><span>${v.shield ?? 0}</span>
        <span>直击伤害承受</span><span>${v.pointRate ?? '—'}</span>
        <span>爆炸伤害承受</span><span>${v.explodeRate ?? '—'}</span>
        <span>低血量提示</span><span>${v.lowHpRatio ?? '—'}</span>
        <span>外观网格</span><span>${activePartCount} 件</span>
        <span>实车碰撞体</span><span>${collisionNote}</span>
      </div>
      ${collisionBoxNote ? `<div class="owner" style="margin-top:6px">${collisionBoxNote}</div>` : ''}
      ${v.shield ? `<div class="owner" style="margin-top:8px">${shieldNote(v)}</div>` : ''}
      ${plates.length ? `<div class="owner" style="margin-top:8px"><b>防爆装甲：</b>${plates.length} 块 ×${plates[0].hp} 独立耐久；命中先扣爆反，打穿后溢出才伤车体。命中模拟里可选「爆反装甲 01–04」查看吸收效果。</div>` : ''}
    </div>
    ${sceneWeaponInfoHtml(v)}
    <div class="card">
      <h3>独立部位（${v.parts.length}）</h3>
      ${v.parts.length ? v.parts.map((p) => `
        <div class="kv">
          <span>${p.kind}</span>
          <span>耐久 ${p.hp}${p.debuff && Object.keys(p.debuff).length
            ? ' · ' + Object.entries(p.debuff).map(([k, val]) => `${translateDebuff(k)}=${val}`).join('、') : ''}</span>
        </div>`).join('') : `<div class="kv"><span>无</span><span>${isSceneWeapon
          ? '无细分部位（蓝图无 VehicleHitPartInfos）'
          : '该载具没有细分部位'}</span></div>`}
    </div>
    ${plates.length ? `<div class="card">
      <h3>防爆装甲（爆反 · ${plates.length} 块）</h3>
      ${plates.map((plate) => {
        const anchor = plate.box ? pointAnchor(plate.box) : null;
        const y = Number(anchor?.loc?.[1]) || 0;
        const x = Number(anchor?.loc?.[0]) || 0;
        return `<div class="kv">
          <span>${plate.label} · ${y < 0 ? '左' : '右'}${x < 0 ? '后' : '前'}</span>
          <span>耐久 ${plate.hp}</span>
        </div>
        <div class="owner" style="margin:-1px 0 4px">直击 ×${plate.scaling} · 爆炸 ×${plate.radiusScaling}</div>`;
      }).join('')}
      <div class="owner" style="margin-top:6px">爆反是独立耐久：命中时先扣爆反，打穿后溢出部分才伤车体；
      爆炸伤害只按 ×${plates[0]?.radiusScaling ?? 0.5} 打到爆反上；前后车体没有爆反覆盖。</div>
    </div>` : ''}`;
  document.querySelector('#vehicleInfo > .card').after(crewPanel);
  document.querySelectorAll('#vehicleInfo .chip[data-form]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state.modelForms[v.id] = btn.dataset.form;
      await buildModel();
      renderVehicleInfo();
    });
  });
  document.querySelectorAll('#vehicleInfo .weapon-slot-select').forEach((sel) => {
    sel.addEventListener('change', async () => {
      state.weaponSlots[v.id] = state.weaponSlots[v.id] || {};
      state.weaponSlots[v.id][Number(sel.dataset.slot)] = Number(sel.value);
      await updateWeaponSlot(Number(sel.dataset.slot));
      renderVehicleInfo();
    });
  });
}

function renderBoxList() {
  const v = state.vehicle;
  const list = v.hitBoxes.map((box, index) => `
    <div class="box-row ${index === state.selectedBoxIndex ? 'active' : ''}" data-index="${index}">
      <span>${box.name}</span>
      <span class="scaling">${box.point
        ? (pointAnchor(box) ? '点位 · 已贴到模型件' : '点位 · 无体积')
        : `×${box.scaling}`}${box.ignore ? ' · 不结算' : ''}</span>
    </div>`).join('');
  boxListEl = document.getElementById('boxListCard');
  const volumes = v.hitBoxes.filter((b) => !b.point).length;
  const emptyText = v.domain === '场景武器'
    ? '无部位命中盒（蓝图无 VehicleHitPartInfos；命中模拟按车体 ×1.0 结算）'
    : '该载具没有细分命中盒';
  boxListEl.innerHTML = `<div class="card"><h3>命中盒（${volumes} 个体积 + ${v.hitBoxes.length - volumes} 个点位）</h3>${
    list || `<div class="kv"><span>无</span><span>${emptyText}</span></div>`}</div>`;
  boxListEl.querySelectorAll('.box-row').forEach((row) => {
    row.addEventListener('click', () => {
      state.selectedBoxIndex = Number(row.dataset.index);
      applyBoxAlpha();
      renderBoxList();
      renderBoxInfo();
    });
  });
}

function renderBoxInfo() {
  const holder = document.getElementById('boxInfo');
  if (state.selectedBoxIndex < 0) {
    holder.innerHTML = `<div class="card"><h3>命中盒详情</h3>
      <div class="kv"><span>提示</span><span>在列表或三维视图中点击一个命中盒</span></div></div>`;
    return;
  }
  const box = state.vehicle.hitBoxes[state.selectedBoxIndex];
  const part = state.vehicle.parts.find((p) => p.id === box.instance);
  const angles = box.angles.map((a) => `${a.from}–${a.to}° = ×${a.scale}`).join('<br>');
  const pct = (value) => (value === null || value === undefined ? '—' : `${(value * 100).toFixed(1)}%`);
  const anti = box.antiVehicle.length
    ? box.antiVehicle.map((c) => `${c.weapon}：部位完好时减伤 ${pct(c.BodyPartIntactDamageReduction)}`
      + `、部位损坏后加成 ${pct(c.BodyPartBrokenDamageBonus)}`).join('<br>')
    : '—';
  holder.innerHTML = `
    <div class="card">
      <h3>${box.name}</h3>
      ${box.point ? '<div class="kv"><span>说明</span><span>蓝图里的零体积位置标记，没有伤害体积</span></div>' : ''}
      <div class="kv">
        <span>伤害倍率</span><span>×${box.scaling}</span>
        <span>爆炸衰减倍率</span><span>×${box.radiusScaling}</span>
        <span>命中盒自带减伤</span><span>${box.intactReduction ?? '无'}</span>
        <span>忽略伤害</span><span>${box.ignore ? '是（装饰件）' : '否'}</span>
        <span>对应部位</span><span>${part ? `${part.kind}（耐久 ${part.hp}）` : '车体'}</span>
        <span>半尺寸(米)</span><span>${box.extent.map((e) => (e / 100).toFixed(2)).join(' × ')}</span>
      </div>
    </div>
    <div class="card">
      <h3>入射角修正</h3>
      <div class="kv"><span>角度区间</span><span>${angles || '—'}</span></div>
    </div>
    <div class="card">
      <h3>反载具武器覆盖</h3>
      <div class="kv"><span>武器</span><span>${anti}</span></div>
      ${box.antiVehicle.length ? '<div class="owner">同一部位对「完好 / 已损坏」两种状态，'
        + '只有名单里的武器结算不同；不在名单里的武器按上面的伤害倍率直接结算。</div>' : ''}
    </div>`;
}

/* ---------------------------- 数据表 ---------------------------- */

// 碰撞规则 / 修复规则两表下方的口径说明：选中的载具置顶高亮，其余按左侧顺序；占位行规则。
const COLLISION_NOTE = '选中的载具置顶高亮；其余行按左侧列表顺序（地面 → 空中 → 水上 → 地图载具 → 场景武器）。'
  + '场景武器为固定武器，没有碾压 / 撞车规则，以「不适用（固定武器）」占位；缺规则的载具以「—」占位。';
// 修复速度口径（工程兵维修 Custom 缩放等）待实测校准：当前数据层按 RecoverIntensity 原值显示，这里不写死具体数值。
const REPAIR_NOTE = '选中的载具置顶高亮（同一载具的多行一起置顶）；其余行按左侧列表顺序（地面 → 空中 → 水上 → 地图载具 → 场景武器）。'
  + '修复速度为当前数据口径：工程兵维修按 RecoverIntensity 原值显示，Custom 缩放公式待实测校准；'
  + '场景武器按维修焊枪 10 点/秒 推断（同待实测）；无修复来源的载具以「—」占位。';

function renderTable() {
  const area = document.getElementById('tableArea');
  if (state.tableTab === 'solOverview') { renderSolOverview(area); return; }
  if (state.tableTab === 'solSim') { renderSolSim(area); return; }
  if (state.tableTab === 'solTable') { renderSolTable(area); return; }
  if (state.tableTab === 'repair') {
    renderPlainTable(area, state.data.repair, { useVehicleOrder: true, note: REPAIR_NOTE });
    return;
  }
  if (state.tableTab === 'collision') {
    renderCollisionTable(area, state.data.collisionRules, { useVehicleOrder: true, note: COLLISION_NOTE });
    return;
  }
  if (state.tableTab === 'sim') {
    renderSimulator(area);
    return;
  }
  // 「载具武器」页签严格只放真正挂在载具上的武器（82 条）；步兵武器/技能在「步兵技能伤害」里。
  const source = state.tableTab === 'weapons' ? state.data.weapons : state.data.gadgets;
  if (!source || !source.length) { area.innerHTML = '暂无数据'; return; }
  renderDamageTable(area, source);
}

/* ------------------------- 命中模拟（按验证过的口径） ------------------------- */

const ANGLE_MODES = [
  { label: '垂直 0–10°', scale: 1.2, hint: '炮弹几乎垂直砸在装甲面上' },
  { label: '常规 10–80°', scale: 1.0, hint: '普通入射' },
  { label: '掠射 80–90°', scale: 0.5, hint: '几乎擦着装甲面打过去' },
];

function allEntries() {
  return [
    ...state.data.gadgets.map((row) => ({ row, table: 'gadgets' })),
    ...state.data.weapons.map((row) => ({ row, table: 'weapons' })),
  ];
}

function findEntryByName(name, table) {
  return allEntries().find((item) => item.row.name === name && (!table || item.table === table)) || null;
}

/** 同名条目（两件「30mm机炮」）在模拟器里带上来源载具，避免选错。 */
function entryLabel(item) {
  const same = allEntries().filter((x) => x.table === item.table && x.row.name === item.row.name);
  if (same.length <= 1) return item.row.name;
  const src = item.row.vehicle || item.row.owner
    || (item.table === 'weapons' ? '载具武器' : '步兵技能');
  return `${item.row.name}（${src}）`;
}

function entryComponents(row) {
  const parts = (row.components || []).filter((p) => (p.base || 0) > 0);
  if (parts.length) return parts;
  const base = row.base || 0;
  const byArmor = row.damageByArmor || {};
  let armor = row.armor;
  if (!armor && base) {
    armor = {};
    Object.entries(byArmor).forEach(([k, v]) => { armor[k] = v / base; });
  }
  return [{
    kind: row.kind || '直击', base, armor: armor || {},
    minBase: row.minBase, fullRadius: row.fullRadius, explodeRadius: row.explodeRadius,
  }];
}

/** 这件东西在「爆心距离」多远之内还是满伤（取各爆炸段里最大的满伤→边缘区间）。 */
function blastRange(row) {
  const edge = Math.max(0, ...entryComponents(row)
    .filter((p) => p.kind === '爆炸')
    .map((p) => Number(p.explodeRadius) || 0));
  const full = Math.max(0, ...entryComponents(row)
    .filter((p) => p.kind === '爆炸')
    .map((p) => Number(p.fullRadius) || 0));
  return edge > full ? { full, edge } : null;
}

/** 爆炸段的半径衰减：满伤半径内给满额，边缘半径外给最小值，中间线性插值。 */
function blastFalloff(part, distance) {
  const base = Number(part.base || 0);
  const min = part.minBase == null ? base : Number(part.minBase);
  const full = Number(part.fullRadius);
  const edge = Number(part.explodeRadius);
  if (!Number.isFinite(full) || !Number.isFinite(edge) || edge <= full) return base;
  if (!(distance > full)) return base;
  if (distance >= edge) return min;
  return base + (min - base) * ((distance - full) / (edge - full));
}

/* ------------------- 干员侧：部位倍率 × 弹道距离衰减 ------------------- */

const BODY_PARTS = [
  { key: 'head', label: '头' },
  { key: 'thorax', label: '胸' },
  { key: 'abdomen', label: '腹' },
  { key: 'leg', label: '腿' },
  { key: 'arm', label: '臂' },
];
// 全面战场干员基础生命（无护甲），TTK / BTK 按这个值折算
const OPERATOR_HP = 100;

/** 弹道衰减点（米 → 倍率），按距离升序。 */
function falloffPoints(row) {
  const list = (row.ballistics && row.ballistics.falloff) || [];
  return list
    .filter((p) => Number.isFinite(p.distanceM) && Number.isFinite(p.rate))
    .sort((a, b) => a.distanceM - b.distanceM);
}

/** 干员模拟的飞行距离档位：只用该武器真实的满伤边界 / 衰减点 / 最大射程。 */
function distanceOptions(row) {
  const b = row.ballistics || {};
  const maxR = Number(b.maxRangeM) || 0;
  const pts = falloffPoints(row).filter((p) => p.distanceM > 0 && (!maxR || p.distanceM <= maxR));
  if (!pts.length) return []; // 没有弹道衰减的武器不设距离档位
  const set = new Set([0]);
  const full = Number(b.fullDamageRangeM);
  if (Number.isFinite(full) && full > 0 && (!maxR || full < maxR)) set.add(full);
  pts.forEach((p) => { if (p.distanceM > 0) set.add(p.distanceM); });
  if (maxR > 0) set.add(maxR);
  return [...set].sort((a, b2) => a - b2);
}

/** 飞行距离上的弹道倍率：ValidDistance 内满伤，之后按衰减点线性插值。 */
function bulletFalloff(row, distanceM) {
  const pts = falloffPoints(row);
  if (!pts.length) return { rate: 1, note: '该弹道没有距离衰减，任意距离伤害相同' };
  const full = Number(row.ballistics && row.ballistics.fullDamageRangeM);
  const start = Number.isFinite(full) && full > 0 ? Math.min(full, pts[0].distanceM) : pts[0].distanceM;
  if (distanceM <= start) return { rate: 1, note: `${round1(start)} 米内 ×1` };
  const curve = start < pts[0].distanceM ? [{ distanceM: start, rate: 1 }, ...pts] : pts;
  for (let i = 1; i < curve.length; i += 1) {
    const cur = curve[i];
    const prev = curve[i - 1];
    if (distanceM <= cur.distanceM + 1e-6) {
      const span = cur.distanceM - prev.distanceM || 1;
      const t = (distanceM - prev.distanceM) / span;
      return {
        rate: prev.rate + (cur.rate - prev.rate) * t,
        note: `${prev.distanceM}–${cur.distanceM} 米之间线性插值`,
      };
    }
  }
  const last = pts[pts.length - 1];
  return { rate: last.rate, note: `${last.distanceM} 米以外固定 ×${last.rate}` };
}

/** 某一段伤害对某个身体部位的倍率（数据里按伤害段挂好），缺省 1.0。 */
function partRateOf(row, component, partKey) {
  const table = component && component.personRates;
  const value = table ? Number(table[partKey]) : 1;
  return Number.isFinite(value) ? value : 1;
}

/** 拆出「打干员」的每一段：直击段与爆炸段都看人物伤害（Damage / personDamage）。 */
function personSegments(row) {
  const parts = (row.components && row.components.length) ? row.components : [row];
  const out = [];
  parts.forEach((p) => {
    const isExplode = p.kind === '爆炸'
      || (p.kind === undefined && (row.kind || '') === '爆炸');
    if (isExplode) {
      const base = Number(p.personDamage ?? row.personDamage ?? 0);
      const min = Number(p.minPersonDamage ?? row.minPersonDamage ?? base);
      if (base > 0) {
        out.push({
          kind: '爆炸', source: p, base, min,
          full: Number(p.fullRadius), edge: Number(p.explodeRadius),
        });
      }
      return;
    }
    // 干员直击伤害 = 人物伤害 Damage（不是 HealthDamage；HealthDamage 只留在载具/说明数据里）
    const damage = Number(p.personDamage ?? row.personDamage ?? 0);
    if (damage > 0) out.push({ kind: p.kind || '直击', source: p, base: damage });
  });
  return out;
}

/** 单发命中某个部位的结果：直击段乘弹道衰减，爆炸段按爆心偏距衰减。 */
function operatorShot(row, partKey, distanceM, blastOffset) {
  const fall = bulletFalloff(row, distanceM);
  const segments = personSegments(row);
  // 爆心偏距 > 0 表示弹体没有直接命中干员，直击段不生效。
  const directSkipped = blastOffset > 0 && segments.some((seg) => seg.kind !== '爆炸');
  const rows = segments.filter((seg) => !(blastOffset > 0 && seg.kind !== '爆炸')).map((seg) => {
    const isExplode = seg.kind === '爆炸';
    const rate = partRateOf(row, seg.source, partKey);
    const base = isExplode
      ? blastFalloff({
        base: seg.base, minBase: seg.min,
        fullRadius: seg.full, explodeRadius: seg.edge,
      }, blastOffset)
      : seg.base;
    const falloff = isExplode ? 1 : fall.rate;
    return {
      kind: seg.kind,
      base: seg.base,
      effectiveBase: base,
      partRate: rate,
      falloff,
      damage: base * rate * falloff,
      note: isExplode
        ? `爆炸段：爆心偏距 ${round1(blastOffset)} 米，按半径衰减`
        : `直击段：${fall.note}`,
    };
  });
  const total = rows.reduce((n, r) => n + r.damage, 0);
  return { rows, total, fall, directSkipped };
}

/** 按实测验证过的口径算一次命中；可选护盾 / 爆反装甲。 */
function simulateHit(row, vehicle, box, angleScale, distance = 0, flightRate = 1, options = {}) {
  const key = vehicle.armorKey || 'Default';
  const hp = vehicle.hp || 1000;
  const shieldMax = Math.max(0, Number(options.shield) || 0);
  const plate = options.plate || null;
  const partState = options.partState === 'broken' ? 'broken' : 'intact';
  // 巴雷特专用：命中盒的「反载具武器覆盖」名单（蓝图层）只在名字匹配时生效。
  const antiEntry = box && row.antiVehicleTag
    ? (box.antiVehicle || []).find((c) => c.weapon === row.antiVehicleTag) || null
    : null;
  const scaling = box ? box.scaling : 1;
  const radius = box ? (box.radiusScaling ?? 1) : 1;
  let plateRemaining = plate ? plate.hp : 0;
  let plateDamage = 0;
  let overflow = 0;
  const allParts = entryComponents(row);
  // 爆心偏离目标后，弹体没有直接命中车体，只结算爆炸段。
  const directSkipped = distance > 0 && allParts.some((part) => part.kind !== '爆炸');
  const rows = allParts.filter((part) => !(distance > 0 && part.kind !== '爆炸')).map((part) => {
    const coefficient = (part.armor || {})[key];
    const coef = coefficient === undefined ? 1 : coefficient;
    const isExplode = part.kind === '爆炸';
    const flight = isExplode ? 1 : flightRate;
    // 打爆反时用爆反自己的倍率；打车体时用命中盒倍率。
    const multiplier = plate
      ? (isExplode ? plate.radiusScaling : plate.scaling)
      : (isExplode ? radius : scaling);
    const angle = isExplode ? 1 : angleScale;
    const effectiveBase = isExplode ? blastFalloff(part, distance) : Number(part.base || 0);
    const raw = effectiveBase * coef * angle * flight;
    // 巴雷特：部位完好 ×(1−intactReduction)，已损坏 ×(1+brokenBonus)；爆炸段不吃这条。
    const anti = !isExplode && antiEntry ? antiEntry : null;
    const antiMult = anti
      ? (partState === 'broken'
        ? 1 + (Number(anti.BodyPartBrokenDamageBonus) || 0)
        : Math.max(0, 1 - (Number(anti.BodyPartIntactDamageReduction) || 0)))
      : 1;
    const damage = raw * multiplier * antiMult;
    if (plate) {
      plateDamage += damage;
      const absorbed = Math.min(damage, plateRemaining);
      plateRemaining -= absorbed;
      // 溢出按爆反倍率折算回“车体原始伤害”，再交给车体结算。
      overflow += multiplier > 0 ? (damage - absorbed) / multiplier : 0;
    }
    let note = plate
      ? `${isExplode ? '爆炸段' : '直击段'}打爆反：×${multiplier}${isExplode ? '（爆炸对爆反减半）' : ''}`
      : (isExplode
        ? (distance > (Number(part.fullRadius) || 0)
          ? `爆心 ${round1(distance)} 米：按半径衰减后的值（满伤 ${round1(Number(part.fullRadius) || 0)} 米 → 边缘 ${round1(Number(part.explodeRadius) || 0)} 米）`
          : '爆炸段走爆炸衰减倍率，不吃部位与角度')
        : `直击段吃部位倍率与入射角${flight === 1 ? '' : `，飞行距离 ×${flight.toFixed(2)}`}`);
    if (anti) {
      note += `；巴雷特部位${partState === 'broken' ? '已损坏' : '完好'} ×${Number(antiMult.toFixed(3))}`;
    }
    return {
      kind: part.kind,
      base: effectiveBase,
      baseFull: Number(part.base || 0),
      coefficient: coef,
      multiplier,
      angle,
      flight,
      raw,
      damage,
      antiMult,
      antiState: anti ? partState : null,
      note,
    };
  });
  const total = rows.reduce((sum, r) => sum + r.damage, 0);
  const rawTotal = rows.reduce((sum, r) => sum + r.raw, 0);
  const hullBeforeShield = plate ? overflow : total;
  const shieldAbsorb = Math.min(hullBeforeShield, shieldMax);
  const hullDamage = Math.max(0, hullBeforeShield - shieldAbsorb);
  const shieldAfter = Math.max(0, shieldMax - shieldAbsorb);
  // 击毁发数：无爆反时按“护盾+本体”一起算；打爆反时首发按溢出，后续按车体原始伤害估算。
  let shotsToKill = null;
  if (plate) {
    if (plateDamage > 0) {
      shotsToKill = hullDamage >= hp ? 1
        : 1 + Math.ceil((hp - hullDamage) / Math.max(1e-6, rawTotal));
    }
  } else if (total > 0) {
    shotsToKill = Math.ceil((hp + shieldMax) / total);
  }
  return {
    rows,
    total,
    rawTotal,
    hullDamage,
    hullBeforeShield,
    hp,
    shieldMax,
    shieldAbsorb,
    shieldAfter,
    percent: (hullDamage / hp) * 100,
    bar: Math.max(0, 100 - (hullDamage / hp) * 100),
    plate: plate ? {
      label: plate.label,
      hp: plate.hp,
      after: plateRemaining,
      damage: plateDamage,
      overflow,
      broken: plateRemaining <= 0,
    } : null,
    shotsToKill,
    directSkipped,
  };
}

function renderSimulator(area) {
  area.innerHTML = `
    <section class="simblock">
      <div class="simblock-head">
        <h3>① 载具命中模拟</h3>
        <span>打载具：装甲系数 × 命中盒倍率 × 入射角（爆炸段走半径衰减）</span>
      </div>
      <div id="simVehicleHost"></div>
    </section>
    <section class="simblock">
      <div class="simblock-head">
        <h3>② 干员命中模拟</h3>
        <span>打干员：部位倍率 × 弹道距离衰减（和打载具是两套数值）</span>
      </div>
      <div id="simPersonHost"></div>
    </section>`;
  renderVehicleSim(document.getElementById('simVehicleHost'));
  renderPersonSim(document.getElementById('simPersonHost'));
}

function renderVehicleSim(area) {
  const vehicle = state.vehicle;
  // 体积盒 + 非爆反的点位盒（炮塔/武器站这类逻辑命中点）；爆反点位走下面的独立血条。
  const eraInstances = new Set((vehicle.parts || [])
    .filter((p) => p.antiExplosion)
    .map((p) => p.id));
  const boxes = (vehicle.hitBoxes || []).filter((b) => !b.point || !eraInstances.has(b.instance));
  const sim = state.sim;
  const entries = (sim.table === 'gadgets' ? state.data.gadgets : state.data.weapons)
    .map((row) => ({ row, table: sim.table }));
  if (!sim.name || !entries.some((item) => entryLabel(item) === sim.name)) {
    sim.name = entries[0] ? entryLabel(entries[0]) : '';
  }
  if (sim.boxIndex >= boxes.length) sim.boxIndex = -1;

  const chosen = entries.find((item) => entryLabel(item) === sim.name) || null;
  const box = sim.boxIndex >= 0 ? boxes[sim.boxIndex] : null;
  const angle = ANGLE_MODES[sim.angle] || ANGLE_MODES[0];
  const plates = eraPlates(vehicle);
  if (sim.eraIndex >= plates.length) sim.eraIndex = -1;
  const plate = sim.eraIndex >= 0 ? plates[sim.eraIndex] : null;
  const shieldMax = Math.max(0, Number(vehicle.shield) || 0);
  const activeShield = sim.shieldEnabled && !sim.shieldBroken ? shieldMax : 0;
  // 爆反和车体命中盒不能同时选：选爆反时把车体盒清掉。
  const activeBox = plate ? null : box;
  // 巴雷特专用：命中盒的「反载具武器覆盖」只在巴雷特 + 对应命中盒时生效。
  const antiEntry = chosen && chosen.row.antiVehicleTag && activeBox
    ? (activeBox.antiVehicle || []).find((c) => c.weapon === chosen.row.antiVehicleTag) || null
    : null;
  const partState = sim.partState === 'broken' ? 'broken' : 'intact';
  // 爆心距离：只有带爆炸段、且满伤半径 < 边缘半径的条目才有得调
  const blast = chosen ? blastRange(chosen.row) : null;
  sim.distance = blast ? Math.min(Math.max(sim.distance || 0, 0), blast.edge) : 0;
  // 飞行距离衰减：只对 AttenDistances 非空的武器出现（机枪/机炮/榴弹/迫击炮/火箭等）
  const flightOpts = chosen ? distanceOptions(chosen.row) : [];
  if (flightOpts.length) {
    const cur = Number(sim.flight) || 0;
    if (!flightOpts.includes(cur)) {
      sim.flight = flightOpts.reduce((best, d) => (Math.abs(d - cur) < Math.abs(best - cur) ? d : best), flightOpts[0]);
    }
  } else {
    sim.flight = 0;
  }
  const flight = chosen ? bulletFalloff(chosen.row, sim.flight) : null;
  const result = chosen
    ? simulateHit(chosen.row, vehicle, activeBox, angle.scale, sim.distance, flight ? flight.rate : 1,
      { shield: activeShield, plate, partState })
    : null;

  const boxChips = [
    `<button class="chip ${sim.boxIndex === -1 && !plate ? 'on' : ''}" data-box="-1"
       title="不打在任何细分部位上，按车体整体（倍率 ×1.0）算">车体（无部位加成）</button>`,
    ...boxes.map((b, i) => {
      const hasAnti = chosen && chosen.row.antiVehicleTag
        && (b.antiVehicle || []).some((c) => c.weapon === chosen.row.antiVehicleTag);
      const antiTitle = hasAnti ? '；巴雷特反载具覆盖：部位完好 ×0.333 / 已损坏 ×2' : '';
      return `<button class="chip ${!plate && sim.boxIndex === i ? 'on' : ''}"
       data-box="${i}" title="伤害倍率 ×${b.scaling}，爆炸衰减 ×${b.radiusScaling}${b.point ? '；点位命中盒' : ''}${antiTitle}">${b.name} ×${b.scaling}${b.point ? '（点位）' : ''}${hasAnti ? ' ·巴雷特' : ''}</button>`;
    }),
  ].join('');
  // 巴雷特的反载具覆盖只挂在发动机/履带/炮塔等命中盒上；履带分成多块，去掉 (1)(2) 后缀便于阅读。
  const antiBoxNames = chosen && chosen.row.antiVehicleTag
    ? [...new Set(boxes
      .filter((b) => (b.antiVehicle || []).some((c) => c.weapon === chosen.row.antiVehicleTag))
      .map((b) => b.name.replace(/\(\d+\)$/, '')))]
    : [];
  const antiChips = antiEntry ? `
    <button class="chip ${partState !== 'broken' ? 'on' : ''}" data-partstate="intact"
      title="部位完好：伤害 ×(1 − 0.666667) = ×0.333">完好 ×0.333（减伤 66.7%）</button>
    <button class="chip ${partState === 'broken' ? 'on' : ''}" data-partstate="broken"
      title="部位已损坏：伤害 ×(1 + 1.0) = ×2">已损坏 ×2（加成 100%）</button>` : '';
  const eraChips = plates.map((p, i) => `<button class="chip ${sim.eraIndex === i ? 'on' : ''}"
    data-era="${i}" title="独立耐久 ${p.hp}；直击 ×${p.scaling}、爆炸 ×${p.radiusScaling}；打穿后溢出才伤车体">${p.label}</button>`).join('');
  const shieldChips = shieldMax > 0 ? `
    <button class="chip ${!sim.shieldEnabled ? 'on' : ''}" data-shield-mode="off">不参与（实机 85%）</button>
    <button class="chip ${sim.shieldEnabled && !sim.shieldBroken ? 'on' : ''}" data-shield-mode="on">满盾 ${shieldMax}</button>
    <button class="chip ${sim.shieldEnabled && sim.shieldBroken ? 'on' : ''}" data-shield-mode="broken">护盾已破</button>` : '';

  const angleChips = ANGLE_MODES.map((mode, i) => `<button class="chip ${sim.angle === i ? 'on' : ''}"
    data-angle="${i}" title="${mode.hint}">${mode.label}</button>`).join('');
  const flightChips = flightOpts.map((d) => `<button class="chip ${Number(sim.flight) === d ? 'on' : ''}"
    data-flight="${d}">${d} 米</button>`).join('');

  const list = entries.map((item) =>
    `<option value="${entryLabel(item)}">${item.table === 'weapons' ? '载具武器' : '步兵技能'}</option>`).join('');

  area.innerHTML = `
    <div class="simwrap">
      <div class="simctl">
        <div class="row">
          <span class="lbl">用什么打</span>
          <div class="chiprow">
            <button class="chip ${sim.table === 'weapons' ? 'on' : ''}" data-src="weapons">载具武器</button>
            <button class="chip ${sim.table === 'gadgets' ? 'on' : ''}" data-src="gadgets">步兵技能</button>
          </div>
          <input id="simEntry" list="simList" value="${sim.name}" placeholder="输入武器 / 道具名称" />
          <datalist id="simList">${list}</datalist>
        </div>
        <div class="row">
          <span class="lbl">打谁</span>
          <span class="pill">${vehicle.name}</span>
          <span class="pill">${vehicle.armor || vehicle.armorKey}</span>
          <span class="owner">总耐久 ${vehicle.hp}　护甲类型决定了上面那张表里的系数</span>
        </div>
        ${vehicle.domain === '场景武器' ? `<div class="row">
          <span class="lbl">结算口径</span>
          <span class="owner">场景武器按载具伤害模型结算：装甲列 SceneWeapon；无部位盒 → 车体 ×1.0（总耐久 ${vehicle.hp}）</span>
        </div>` : ''}
        ${plates.length ? `<div class="era-callout"><b>防爆装甲（爆反）</b>：${plates.length} 块 ×${plates[0].hp} 独立耐久；命中先扣爆反，打穿后溢出才伤车体。下面选「爆反装甲 01–04」看吸收，选「不经过爆反」对照车体。</div>` : ''}
        <div class="row"><span class="lbl">打哪</span><div class="chiprow">${boxChips}</div></div>
        ${antiBoxNames.length ? `<div class="row"><span class="lbl"></span><span class="owner">巴雷特反载具覆盖：${antiBoxNames.join('、')}；选这些命中盒才会出现「部位状态」开关。</span></div>` : ''}
        ${antiEntry ? `<div class="row"><span class="lbl">部位状态</span><div class="chiprow">${antiChips}</div>
          <span class="owner">巴雷特专用：只算当前命中盒的完好/损坏状态，不模拟部位耐久被打空的过程</span></div>` : ''}
        ${plates.length ? `<div class="row"><span class="lbl">爆反装甲</span><div class="chiprow">
          <button class="chip ${sim.eraIndex === -1 ? 'on' : ''}" data-era="-1"
            title="不经过爆反，直接按车体命中盒结算">不经过爆反</button>${eraChips}</div>
          <span class="owner">4 块独立 150 耐久；命中先扣爆反，打穿后溢出才伤车体；爆炸对爆反 ×0.5</span></div>` : ''}
        ${shieldMax > 0 ? `<div class="row"><span class="lbl">护盾</span><div class="chiprow">${shieldChips}</div>
          <span class="owner">默认按实机口径不计护盾；切「满盾 / 护盾已破」可看先扣护盾的模型（不计再生）</span></div>` : ''}
        <div class="row"><span class="lbl">入射角</span><div class="chiprow">${angleChips}</div></div>
        ${flightOpts.length ? `<div class="row"><span class="lbl">飞行距离</span><div class="chiprow">${flightChips}</div></div>
        <div class="row"><span class="lbl"></span><span class="owner">${flight.note}${flight.rate !== 1
          ? `；直击段再乘 ×${flight.rate.toFixed(3)}` : ''}</span></div>` : ''}
        ${blast ? `<div class="row"><span class="lbl">爆心距离</span>
          <input type="range" id="simDistance" min="0" max="${blast.edge}" step="0.25" value="${sim.distance}" />
          <span class="pill" id="simDistanceLabel">${round1(sim.distance)} 米</span>
          <span class="owner">0 = 爆心直击；>0 时直击段不生效，只按爆炸半径衰减（${round1(blast.full)} 米内满伤，到 ${round1(blast.edge)} 米最小）</span>
        </div>` : ''}
      </div>
      <div class="simout">${result ? simResultHtml(chosen, vehicle, activeBox, angle, result, sim.distance) : '没有可用的条目'}</div>
    </div>`;

  const input = document.getElementById('simEntry');
  input.addEventListener('change', () => {
    state.sim.name = input.value.trim();
    // 载具模拟里选中武器时，干员模拟跟随同一把武器；
    // 如果该条目没有干员部位数据，则保留干员模拟原来的选择。
    const picked = entries.find((item) => entryLabel(item) === state.sim.name);
    if (picked && personSegments(picked.row).length
      && (state.sim.table === 'weapons' || picked.row.personSim)) {
      state.simPerson.name = state.sim.name;
    }
    renderTable();
  });
  area.querySelectorAll('.chip[data-src]').forEach((chip) => {
    chip.addEventListener('click', () => {
      if (state.sim.table === chip.dataset.src) return;
      state.sim.table = chip.dataset.src;
      state.sim.name = '';
      // 切回载具武器时让干员模拟重新跟随载具模拟的默认武器
      if (chip.dataset.src === 'weapons') state.simPerson.name = '';
      renderTable();
    });
  });
  area.querySelectorAll('.chip[data-box]').forEach((chip) => {
    chip.addEventListener('click', () => {
      state.sim.boxIndex = Number(chip.dataset.box);
      state.sim.eraIndex = -1;
      renderTable();
    });
  });
  area.querySelectorAll('.chip[data-era]').forEach((chip) => {
    chip.addEventListener('click', () => {
      state.sim.eraIndex = Number(chip.dataset.era);
      state.sim.boxIndex = -1;
      renderTable();
    });
  });
  area.querySelectorAll('.chip[data-shield-mode]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const mode = chip.dataset.shieldMode;
      state.sim.shieldEnabled = mode !== 'off';
      state.sim.shieldBroken = mode === 'broken';
      renderTable();
    });
  });
  area.querySelectorAll('.chip[data-partstate]').forEach((chip) => {
    chip.addEventListener('click', () => {
      state.sim.partState = chip.dataset.partstate;
      renderTable();
    });
  });
  area.querySelectorAll('.chip[data-angle]').forEach((chip) => {
    chip.addEventListener('click', () => {
      state.sim.angle = Number(chip.dataset.angle);
      renderTable();
    });
  });
  area.querySelectorAll('.chip[data-flight]').forEach((chip) => {
    chip.addEventListener('click', () => {
      state.sim.flight = Number(chip.dataset.flight);
      renderTable();
    });
  });
  // 拖动时只刷新结果区，不整块重绘，否则滑杆会被原地重建、拖不动
  const distInput = document.getElementById('simDistance');
  if (distInput && chosen) {
    const distLabel = document.getElementById('simDistanceLabel');
    const out = area.querySelector('.simout');
    distInput.addEventListener('input', () => {
      state.sim.distance = Number(distInput.value);
      if (distLabel) distLabel.textContent = `${round1(state.sim.distance)} 米`;
      if (out) {
        const r = simulateHit(chosen.row, vehicle, activeBox, angle.scale, state.sim.distance,
          flight ? flight.rate : 1, { shield: activeShield, plate, partState });
        out.innerHTML = simResultHtml(chosen, vehicle, activeBox, angle, r, state.sim.distance);
      }
    });
  }
}

/**
 * TTK 拆成理论值和修正值：
 * - 第一发在 t=0 打出、不占冷却：理论值 = (击杀发数 − 1) × 射击间隔；
 * - 修正值 = 从首发到击杀的实际时间 = 理论值 + 边打边补被补给节奏拖慢的等待
 *   + 整匣换弹 / 过热冷却的额外等待（首发不占冷却，套数按 floor((发数 − 1) / 弹匣|最大连发)）。
 */
function ttkBreakdown(row, btk) {
  const shots = Math.max(0, Math.ceil(Number(btk) || 0));
  const interval = Number(row && row.fireInterval);
  if (!shots || !Number.isFinite(interval) || interval <= 0) {
    return { theory: null, adjusted: null, extra: 0, notes: [] };
  }
  const fmt = (n) => String(Number(Number(n).toFixed(2)));
  // 第一发不需要冷却：N 发之间只有 N−1 个射击间隔
  const theory = (shots - 1) * interval;
  let extra = 0;
  const notes = [];
  // 大部分有限弹匣武器是“边打边恢复下一发”，不是整匣换弹：
  // 首发在 t=0；首发打出后启动恢复计时；弹匣没满时每 Interval 秒补 1 发。
  const ammo = row.ammo;
  if (ammo && Number(ammo.capacity) > 0 && Number(ammo.interval) > 0) {
    const cap = Math.max(1, Math.floor(Number(ammo.capacity)));
    const regen = Number(ammo.interval);
    let time = 0;
    let loaded = cap;
    let made = 0;
    let nextShot = 0;        // 第一发在 t=0，不占冷却
    let nextRegen = null;
    let recoveries = 0;
    let guard = 0;
    while (made < shots && guard < 100000) {
      guard += 1;
      let event = Infinity;
      if (loaded > 0) event = nextShot;
      if (nextRegen != null && nextRegen < event) event = nextRegen;
      if (!Number.isFinite(event)) break;
      time = event;
      if (nextRegen != null && nextRegen <= time + 1e-9) {
        loaded = Math.min(cap, loaded + 1);
        recoveries += 1;
        nextRegen = loaded < cap ? time + regen : null;
        if (loaded > 0 && nextShot < time) nextShot = time;
        continue;
      }
      loaded -= 1;
      made += 1;
      if (made >= shots) break;
      nextShot = time + interval;
      if (loaded < cap && nextRegen == null) nextRegen = time + regen;
    }
    if (recoveries > 0) {
      // adjusted = 从首发（t=0）到击杀的时间；只有补给节奏拖慢时才比理论值多等
      extra += Math.max(0, time - theory);
      notes.push(`边打边补 ${recoveries} 发（每 ${fmt(regen)} 秒）`);
    }
  }
  // 少数没有自动补弹的武器仍是整匣换弹；首发不占冷却，换弹套数 = floor((发数 − 1) / 弹匣)。
  const reload = row.reload;
  if (reload && Number(reload.magazine) > 0 && shots > Number(reload.magazine)) {
    const cycles = Math.floor((shots - 1) / Number(reload.magazine));
    const wait = Number(reload.time) || 0;
    if (cycles > 0 && wait > 0) {
      extra += cycles * wait;
      notes.push(`整匣换弹 ${cycles} 次 × ${fmt(wait)} 秒`);
    }
  }
  const heat = row.heat;
  if (heat && Number(heat.maxShots) > 0 && shots > Number(heat.maxShots)) {
    const cycles = Math.floor((shots - 1) / Number(heat.maxShots));
    const wait = Number(heat.overheatSeconds) || 0;
    if (cycles > 0 && wait > 0) {
      extra += cycles * wait;
      notes.push(`过热 ${cycles} 次 × ${fmt(wait)} 秒`);
    }
  }
  return {
    theory,
    adjusted: theory + extra,
    extra,
    notes,
  };
}

function simResultHtml(chosen, vehicle, box, angle, result, distance = 0) {
  const ttkInfo = ttkBreakdown(chosen.row, result.shotsToKill);
  const lines = result.rows.map((row) => `
    <tr>
      <td>${row.kind}</td>
      <td class="num">${round1(row.base)}</td>
      <td class="num">×${row.coefficient}</td>
      <td class="num">×${row.multiplier}${row.antiMult != null && row.antiMult !== 1 ? ` ×${Number(row.antiMult.toFixed(3))}` : ''}</td>
      <td class="num">${row.angle === 1 ? '—' : `×${row.angle}`}</td>
      <td class="num">${row.flight === 1 ? '—' : `×${row.flight.toFixed(2)}`}</td>
      <td class="num primary">${round1(row.damage)}</td>
      <td class="owner">${row.note}</td>
    </tr>`).join('');
  const shotsToKill = result.shotsToKill;
  const fireInterval = Number(chosen.row.fireInterval);
  const cooldown = Number(chosen.row.cooldown);
  const nice = (v) => (Number.isFinite(v) ? String(Number(v.toFixed(2))) : '—');
  const headline = result.plate
    ? `${round1(result.plate.damage)} <span>爆反承伤</span>`
    : `${round1(result.total)} <span>总伤害</span>${result.shieldMax ? '（含护盾）' : ''}`;
  const shieldLine = result.shieldMax > 0
    ? `<div class="owner">护盾 ${result.shieldMax} → ${round1(result.shieldAfter)}
       （吸收 ${round1(result.shieldAbsorb)}）　本体 ${round1(result.hullDamage)} 点</div>`
    : (Number(vehicle.shield) > 0 ? `<div class="owner">护盾未参与：按实机口径 ${round1(result.total)} ÷ ${result.hp} = ${result.percent.toFixed(2)}% 本体</div>` : '');
  const plateLine = result.plate
    ? `<div class="owner">${result.plate.label} 耐久 ${round1(result.plate.hp)} → ${round1(result.plate.after)}
       ${result.plate.broken ? '（击穿）' : '（未击穿）'}　溢出伤车体 ${round1(result.plate.overflow)} 点</div>`
    : '';
  const eraHint = (!result.plate && eraPlates(vehicle).length)
    ? `<div class="owner">该车有 ${eraPlates(vehicle).length} 块爆反装甲；选「爆反装甲 01–04」可看吸收，当前按车体。</div>`
    : '';
  const directSkipLine = result.directSkipped
    ? `<div class="owner"><b>爆心偏离目标：</b>直击段不生效，只结算爆炸段。</div>`
    : '';
  const antiRow = result.rows.find((r) => r.antiState);
  const antiLine = antiRow
    ? `<div class="owner"><b>巴雷特反载具部位：</b>${antiRow.antiState === 'broken' ? '已损坏' : '完好'}
       → ×${Number(antiRow.antiMult.toFixed(3))}（${antiRow.antiState === 'broken' ? '加成 100%' : '减伤 66.7%'}）；
       只对当前命中盒，不代表其它部位。</div>`
    : '';
  const modeLine = chosen.row.modeNote
    ? `<div class="owner"><b>数据行：</b>${chosen.row.modeNote}</div>` : '';
  return `
    <div class="simhead">
      <div><b>${chosen.row.name}</b> → ${vehicle.name}${result.plate ? ` · ${result.plate.label}` : (box ? ` · ${box.name}` : ' · 车体整体')} · ${angle.label}</div>
      <div class="bignum">${headline}</div>
      ${shieldLine}${plateLine}${eraHint}${directSkipLine}${antiLine}${modeLine}
      <div class="owner">本体掉 ${result.percent.toFixed(2)}% 总耐久　→　血条显示 <b>${result.bar.toFixed(1)}</b></div>
      <div class="ttkline">
        <span class="ttk-num">理论 TTK ${ttkInfo.theory != null ? `${nice(ttkInfo.theory)} 秒` : '—'}</span>
        <span class="ttk-num">修正 TTK ${ttkInfo.adjusted != null ? `${nice(ttkInfo.adjusted)} 秒` : '—'}</span>
        <span class="ttk-num">BTK ${shotsToKill ? `${shotsToKill} 发` : '—'}</span>
        <span class="owner">${shotsToKill
          ? (fireInterval > 0 ? `射速 ${nice(fireInterval)} 秒/发（第一发不占冷却）`
            : (Number.isFinite(cooldown) && cooldown > 0 ? `冷却 ${nice(cooldown)} 秒` : '单发/无射速'))
          : '（单发/无射速）'}${ttkInfo.notes.length ? ` · ${ttkInfo.notes.join(' · ')}` : ''}${result.plate ? ' · 首发爆反、后续按车体估算' : ''}${result.shieldMax ? ' · 不计护盾再生' : ''}</span>
      </div>
    </div>
    <table class="damagetable simtable">
      <thead><tr><th>段</th><th class="num">基础</th><th class="num">护甲系数</th>
      <th class="num">部位/衰减倍率</th><th class="num">角度</th><th class="num">距离</th>
      <th class="num primary">小计</th><th>说明</th></tr></thead>
      <tbody>${lines}</tbody>
    </table>
    <div class="explainbox simnote">
      <div class="formula">对「${vehicle.name}」的伤害 ＝ Σ（每段基础伤害 × 该弹种对${vehicle.armor || vehicle.armorKey}的系数 × 命中倍率 × 角度 × 飞行距离衰减${result.rows.some((r) => r.antiState) ? ' × 巴雷特部位状态' : ''}）</div>
      ${(result.shieldMax || result.plate) ? `<div class="owner">
      ${result.shieldMax ? '<b>护盾</b>先吸收最终伤害，溢出才扣本体。' : ''}
      ${result.plate ? '<b>爆反装甲</b>是独立 150 耐久：命中先扣爆反，打穿后溢出才伤车体；爆炸伤害对爆反 ×0.5。' : ''}</div>` : ''}
    </div>`;
}

/* ------------------------- 干员命中模拟（独立主项目） ------------------------- */

function renderPersonSim(host) {
  // 载具武器 + 标记了 personSim 的步兵武器（巴雷特）；普通步兵技能暂不混进来
  const entries = allEntries()
    .filter(({ row, table }) => (table === 'weapons' || (table === 'gadgets' && row.personSim))
      && personSegments(row).length)
    // 载具武器在前、步兵武器（巴雷特）在后，保持原来的默认选择顺序
    .sort((a, b) => (a.table === 'weapons' ? 0 : 1) - (b.table === 'weapons' ? 0 : 1));
  const st = state.simPerson;
  // 干员模拟首次打开、或载具模拟切到可打干员的武器时，跟随载具模拟当前选择；
  // 之后用户在干员模拟里单独选武器，则保留自己的选择。
  const vehicleWeapon = entries.some((item) => entryLabel(item) === state.sim.name) ? state.sim.name : '';
  if ((!st.name || !entries.some((item) => entryLabel(item) === st.name)) && vehicleWeapon) {
    st.name = vehicleWeapon;
  }
  if (!st.name || !entries.some((item) => entryLabel(item) === st.name)) {
    st.name = entries[0] ? entryLabel(entries[0]) : '';
  }
  const chosen = entries.find((item) => entryLabel(item) === st.name) || null;
  if (!chosen) {
    host.innerHTML = '<div class="owner">没有可用于干员模拟的条目</div>';
    return;
  }
  const row = chosen.row;
  const pts = falloffPoints(row);
  const opts = distanceOptions(row);
  if (opts.length) {
    const cur = Number(st.distance) || 0;
    if (!opts.includes(cur)) {
      st.distance = opts.reduce((best, d) => (Math.abs(d - cur) < Math.abs(best - cur) ? d : best), opts[0]);
    }
  } else {
    st.distance = 0;
  }
  const blasts = personSegments(row).filter((s) => s.kind === '爆炸' && s.edge > s.full);
  const blastEdge = blasts.length ? Math.max(...blasts.map((s) => s.edge)) : 0;
  st.blast = Math.min(Math.max(st.blast || 0, 0), blastEdge);

  const partChips = BODY_PARTS.map((p) =>
    `<button class="chip ${st.part === p.key ? 'on' : ''}" data-part="${p.key}">${p.label}</button>`).join('');
  const list = entries.map((item) =>
    `<option value="${entryLabel(item)}">${item.table === 'gadgets' ? '步兵武器' : (item.row.ballistics && item.row.ballistics.hasFalloff ? '带弹道衰减' : '直伤')}</option>`).join('');
  const falloffLine = pts.length
    ? `衰减点 ${pts.map((p) => `${p.distanceM} 米 ×${p.rate}`).join(' → ')}`
    : '该弹道不衰减';
  const blastCtl = blastEdge > 0 ? `
        <div class="row"><span class="lbl">爆心偏距</span>
          <input type="range" id="simPersonBlast" min="0" max="${blastEdge}" step="0.25" value="${st.blast}" />
          <span class="pill" id="simPersonBlastLabel">${round1(st.blast)} 米</span>
          <span class="owner">0 = 爆心直击；>0 时直击段不生效，只按爆炸半径衰减</span>
        </div>` : '';
  const distChips = opts.map((d) =>
    `<button class="chip ${Number(st.distance) === d ? 'on' : ''}" data-dist="${d}">${d} 米</button>`).join('');

  host.innerHTML = `
    <div class="simwrap">
      <div class="simctl">
        <div class="row">
          <span class="lbl">用什么打</span>
          <input id="simPersonEntry" list="simPersonList" value="${st.name}" placeholder="输入武器名称" />
          <datalist id="simPersonList">${list}</datalist>
        </div>
        <div class="row"><span class="lbl">打哪</span><div class="chiprow">${partChips}</div></div>
        <div class="row"><span class="lbl">飞行距离</span>${distChips
          ? `<div class="chiprow">${distChips}</div>`
          : '<span class="owner">该弹道不衰减，任意距离伤害相同</span>'}</div>
        <div class="row"><span class="lbl"></span><span class="owner">${falloffLine}</span></div>${blastCtl}
      </div>
      <div class="simout" id="simPersonOut">${personResultHtml(chosen, st)}</div>
    </div>`;

  const input = document.getElementById('simPersonEntry');
  input.addEventListener('change', () => {
    state.simPerson.name = input.value.trim();
    renderTable();
  });
  host.querySelectorAll('.chip[data-part]').forEach((chip) => {
    chip.addEventListener('click', () => {
      state.simPerson.part = chip.dataset.part;
      renderTable();
    });
  });
  const refresh = () => {
    const out = document.getElementById('simPersonOut');
    if (out) out.innerHTML = personResultHtml(chosen, st);
  };
  host.querySelectorAll('.chip[data-dist]').forEach((chip) => {
    chip.addEventListener('click', () => {
      state.simPerson.distance = Number(chip.dataset.dist);
      renderTable();
    });
  });
  const blastInput = document.getElementById('simPersonBlast');
  if (blastInput) {
    blastInput.addEventListener('input', () => {
      st.blast = Number(blastInput.value);
      const label = document.getElementById('simPersonBlastLabel');
      if (label) label.textContent = `${round1(st.blast)} 米`;
      refresh();
    });
  }
}

function personResultHtml(chosen, st) {
  const row = chosen.row;
  const part = BODY_PARTS.find((p) => p.key === st.part) || BODY_PARTS[1];
  const shot = operatorShot(row, st.part, st.distance, st.blast);
  const fireInterval = Number(row.fireInterval);
  const nice = (v) => (Number.isFinite(v) ? String(Number(v.toFixed(2))) : '—');
  const perShot = shot.total || 0;
  const btk = perShot > 0 ? Math.ceil(OPERATOR_HP / perShot) : null;
  const ttkInfo = ttkBreakdown(row, btk);
  const direct = personSegments(row).find((s) => s.kind !== '爆炸') || null;
  const lines = shot.rows.map((r) => `
    <tr>
      <td>${r.kind}</td>
      <td class="num">${round1(r.base)}</td>
      <td class="num">×${r.partRate}</td>
      <td class="num">${r.falloff === 1 ? '—' : `×${r.falloff.toFixed(3)}`}</td>
      <td class="num primary">${round1(r.damage)}</td>
      <td class="owner">${r.note}</td>
    </tr>`).join('');
  const compare = BODY_PARTS.map((p) => {
    const rate = direct ? partRateOf(row, direct.source, p.key) : 1;
    const near = operatorShot(row, p.key, 0, st.blast);
    const here = operatorShot(row, p.key, st.distance, st.blast);
    const keep = near.total > 0 ? `${Math.round((here.total / near.total) * 100)}%` : '—';
    const partBtk = here.total > 0 ? Math.ceil(OPERATOR_HP / here.total) : null;
    const partTtk = ttkBreakdown(row, partBtk).adjusted;
    return `<tr class="${p.key === st.part ? 'selected-row' : ''}">
      <td>${p.label}</td>
      <td class="num">×${rate}</td>
      <td class="num primary">${round1(here.total)}</td>
      <td class="num">${partBtk ?? '—'}</td>
      <td class="num">${partTtk != null ? nice(partTtk) : '—'}</td>
      <td class="num">${keep}</td>
    </tr>`;
  }).join('');
  const speed = row.ballistics && row.ballistics.speedMps
    ? `　初速 ${row.ballistics.speedMps} m/s` : '';
  return `
    <div class="simhead">
      <div><b>${row.name}</b> → 干员 · ${part.label}部 · ${round1(st.distance)} 米</div>
      <div class="bignum">${round1(shot.total)} <span>点 / 发</span></div>
      ${shot.directSkipped ? '<div class="owner"><b>爆心偏距 > 0：</b>直击段不生效，只结算爆炸段。</div>' : ''}
      <div class="owner">${shot.fall.note}${speed}</div>
      <div class="ttkline">
        <span class="ttk-num">理论 TTK ${ttkInfo.theory != null ? `${nice(ttkInfo.theory)} 秒` : '—'}</span>
        <span class="ttk-num">修正 TTK ${ttkInfo.adjusted != null ? `${nice(ttkInfo.adjusted)} 秒` : '—'}</span>
        <span class="ttk-num">BTK ${btk ? `${btk} 发` : '—'}</span>
        <span class="owner">${btk
          ? `射速 ${nice(fireInterval)} 秒/发（第一发不占冷却） · 按干员 ${OPERATOR_HP} 点生命${ttkInfo.notes.length ? ` · ${ttkInfo.notes.join(' · ')}` : ''}`
          : `按干员 ${OPERATOR_HP} 点生命（单发 / 无射速）`}</span>
      </div>
    </div>
    <table class="damagetable simtable">
      <thead><tr><th>段</th><th class="num">基础</th><th class="num">部位倍率</th>
      <th class="num">弹道衰减</th><th class="num primary">小计</th><th>说明</th></tr></thead>
      <tbody>${lines}</tbody>
    </table>
    <table class="damagetable simtable">
      <thead><tr><th>部位</th><th class="num">${st.blast > 0 ? '部位倍率' : '直击倍率'}</th>
      <th class="num primary">单发伤害（${round1(st.distance)} 米）</th>
      <th class="num">BTK</th><th class="num">修正 TTK(秒)</th><th class="num">保留</th></tr></thead>
      <tbody>${compare}</tbody>
    </table>
    <div class="explainbox simnote">
      <div class="formula">对干员伤害 ＝ 基础人物伤害 × 部位倍率 × 弹道距离衰减</div>
      <div class="owner">直击段与爆炸段都取人物伤害（Damage / personDamage）；HealthDamage、ArmorDamage 不参与干员模拟。</div>
    </div>`;
}

/** 当前选中的载具就是伤害的“目标”，表格按它的护甲类型现算。 */
function damageTarget() {
  const vehicle = state.vehicle;
  return {
    name: vehicle?.name || '未选择载具',
    key: vehicle?.armorKey || 'Default',
    label: vehicle?.armor || '无装甲/通用',
    hp: vehicle?.hp || 1000,
    shield: Math.max(0, Number(vehicle?.shield) || 0),
  };
}

/**
 * 防爆装甲（爆反）独立部位：GTQ-35 两侧 4 块，每块 150 耐久。
 * 数据里零件带 antiExplosion 标记，命中盒是零体积点位，倍率在盒子上：
 *   scaling        直击伤害到爆反的倍率（0.8 / 1.0）
 *   radiusScaling  爆炸伤害到爆反的倍率（0.5）
 * 车体伤害只有在爆反打穿后按溢出部分结算。
 */
function eraPlates(vehicle) {
  if (!vehicle) return [];
  return (vehicle.parts || [])
    .filter((part) => part.antiExplosion)
    .map((part, index) => {
      const box = (vehicle.hitBoxes || []).find((b) => b.point && b.instance === part.id) || null;
      return {
        part,
        box,
        index,
        label: part.eraLabel || `爆反装甲${String(index + 1).padStart(2, '0')}`,
        hp: Math.max(0, Number(part.hp) || 0),
        scaling: Number(box?.scaling) || 1,
        radiusScaling: Number(box?.radiusScaling) || 1,
      };
    });
}

/** 护盾/爆反这类“额外血条”的说明，给信息卡和模拟器共用。 */
function shieldNote(vehicle) {
  const shield = Math.max(0, Number(vehicle?.shield) || 0);
  if (!shield) return '';
  return `数据表护盾 ${shield}；默认按实机测试口径不计入伤害（命中模拟里可切“满盾 / 护盾已破”）。`;
}

/** 步兵技能表的「归属」分组顺序：同归属连续，巴雷特单独置顶。 */
const GADGET_OWNER_ORDER = [
  '干员武器（巴雷特）',
  '兵种道具（工程干员通用）',
  '兵种道具（突击干员通用）',
  '干员道具（威龙）',
  '干员道具（乌鲁鲁）',
  '干员道具（红狼）',
  '干员道具（液氮）',
  '干员道具（露娜）',
  '干员道具（牧羊人）',
  '干员道具（野火）',
  '阵地支援',
  '场景武器（地图固定武器）',
];

/** 页面显示 5 个归类：兵种道具 / 干员道具 / 干员武器 / 阵地支援 / 场景武器。 */
const GADGET_CATEGORY_ORDER = ['干员武器', '兵种道具', '干员道具', '阵地支援', '场景武器'];

function gadgetCategory(owner) {
  const text = String(owner || '');
  if (text.startsWith('干员武器')) return '干员武器';
  if (text.startsWith('兵种道具')) return '兵种道具';
  if (text.startsWith('干员道具')) return '干员道具';
  if (text === '阵地支援') return '阵地支援';
  if (text.startsWith('场景武器')) return '场景武器';
  return '兵种道具';
}

function renderDamageTable(area, source) {
  const isWeapon = state.tableTab === 'weapons';
  const target = damageTarget();
  // F-45A 数据表有 900 护盾，但 2026-12-02 实机一发钢针显示 85%，未见护盾吸收；
  // 默认按实机口径“不计护盾”，勾选“护盾参与”才切回先扣护盾的模型。
  const shield = state.shieldInTable ? target.shield : 0;
  const columns = isWeapon
    ? [{ key: 'name', label: '武器名称', cls: 'name' },
       { key: 'makeup', label: '伤害构成' },
       { key: 'base', label: '基础合计' },
       { key: 'fireInterval', label: '射击间隔' },
       { key: 'initSpeed', label: '初速' },
       { key: 'falloffNote', label: '距离衰减' },
       { key: 'clipAmmo', label: '弹匣发数' },
       { key: 'coef', label: '装甲系数' },
       { key: 'damage', label: '总伤害', primary: true },
       { key: 'percent', label: '百分比伤害', primary: true }]
    : [{ key: 'name', label: '道具 / 技能', cls: 'name' },
       { key: 'owner', label: '归属' },
       { key: 'makeup', label: '伤害构成' },
       { key: 'base', label: '基础合计' },
       { key: 'coef', label: '装甲系数' },
       { key: 'damage', label: '总伤害', primary: true },
       { key: 'percent', label: '百分比伤害', primary: true }];
  // 有护盾的载具（目前是 F-45A 900）：总伤害先扣护盾，本体只吃溢出部分。
  if (shield > 0) {
    const at = columns.findIndex((c) => c.key === 'damage') + 1;
    columns.splice(at, 0,
      { key: 'shieldAbsorb', label: '护盾吸收' },
      { key: 'hullDamage', label: '本体伤害', primary: true });
    const pct = columns.find((c) => c.key === 'percent');
    if (pct) pct.label = '本体 %';
  }
  if (state.showAllArmor) {
    if (isWeapon) {
      columns.push({ key: 'armorGroup', label: '装甲修正组' });
    }
    (state.data.armorColumns || []).forEach((column) => {
      columns.push({
        key: `armor_${column.key}`,
        label: `对${column.label}`,
        current: column.key === target.key,
      });
    });
  }

  let rows = source.map((row) => {
    const parts = row.components || [];
    const rawDamage = Number((row.damageByArmor || {})[target.key] ?? 0);
    const rawBase = Number(row.base || 0);
    const shieldAbsorb = Math.min(rawDamage, shield);
    const hullDamage = Math.max(0, rawDamage - shieldAbsorb);
    const out = {
      ...row,
      // 一件武器常常是「直击 + 命中后爆炸」两段，分别乘自己的装甲系数再相加
      makeup: parts.length
        ? parts.map((c) => `${c.kind} ${trimNum(c.base)}`).join(' ＋ ')
        : (row.damageType === 'Buff' ? (row.effectNote || '持续伤害（状态）') : row.kind || ''),
      // 燃烧弹这类走状态系统的条目没有每发数值，不该被当成「对本车无效」划掉
      isState: row.damageType === 'Buff',
      base: trimNum(row.base),
      fireInterval: row.fireInterval == null ? '' : String(Math.round(Number(row.fireInterval) * 100) / 100),
      initSpeed: row.initSpeed == null ? '' : String(row.initSpeed),
      falloffNote: (() => {
        const b = row.ballistics || {};
        const pts = b.falloff || [];
        if (!b.hasFalloff || !pts.length) return '—';
        const full = Number(b.fullDamageRangeM);
        const lead = Number.isFinite(full) && full > 0 ? `${full}m ×1` : '';
        const rest = pts.map((p) => `${p.distanceM}m ×${p.rate}`).join(' → ');
        return lead ? `${lead}；${rest}` : rest;
      })(),
      clipAmmo: row.clipAmmo == null || Number(row.clipAmmo) >= 65535 ? '' : String(row.clipAmmo),
      rawDamage,
      damage: trimNum(rawDamage),
      shieldAbsorb,
      hullDamage,
      percent: hullDamage / (target.hp || 1) * 100,
      rawPercent: rawDamage / (target.hp || 1) * 100,
      coef: rawBase > 0 ? rawDamage / rawBase : 0,
      invalid: rawDamage === 0,
      armorGroup: parts.length
        ? parts.map((c) => c.armorGroup || '').filter(Boolean).join(' / ')
        : (row.armorGroup || ''),
    };
    if (state.showAllArmor) {
      (state.data.armorColumns || []).forEach((column) => {
        out[`armor_${column.key}`] = trimNum((row.damageByArmor || {})[column.key]);
      });
    }
    return out;
  });
  const allRows = rows;
  const total = allRows.length;
  const filterKey = (r) => r.vehicle || '通用武器站';
  const catalogOrder = (state.data.vehicles || []).map((v) => v.name);
  const weaponSources = [];
  const seenSource = new Set();
  const addSource = (name) => {
    if (!name || seenSource.has(name)) return;
    seenSource.add(name);
    weaponSources.push(name);
  };
  if (isWeapon) {
    catalogOrder.forEach((name) => {
      if (allRows.some((r) => filterKey(r) === name)) addSource(name);
    });
    allRows.forEach((r) => addSource(filterKey(r)));
    const genericIndex = weaponSources.indexOf('多车通用');
    if (genericIndex >= 0) {
      weaponSources.splice(genericIndex, 1);
      weaponSources.push('多车通用');
    }
  }
  const optionValues = isWeapon ? weaponSources : [];
  const rawFilter = isWeapon ? (state.tableFilter[state.tableTab] || '') : '';
  const filterValue = optionValues.includes(rawFilter) ? rawFilter : '';
  state.tableFilter[state.tableTab] = filterValue;
  if (filterValue) rows = rows.filter((r) => filterKey(r) === filterValue);
  if (state.hideZero) rows = rows.filter((r) => !r.invalid || r.isState);

  const sortKey = state.sort[state.tableTab];
  const sortList = (list, fallbackSort = true) => {
    const arr = [...list];
    if (!sortKey) {
      if (fallbackSort) arr.sort((a, b) => Number(b.damage || 0) - Number(a.damage || 0));
      return arr;
    }
    const numeric = arr.every((r) => r[sortKey] === '' || !isNaN(Number(r[sortKey])));
    arr.sort((a, b) => (numeric
      ? Number(b[sortKey] || 0) - Number(a[sortKey] || 0)
      : String(a[sortKey]).localeCompare(String(b[sortKey]), 'zh')));
    return arr;
  };

  const cellHtml = (row, column) => {
    const value = row[column.key] ?? '';
    const zero = row.invalid && !row.isState;
    if (column.key === 'damage') {
      return `<td class="num primary${zero ? ' zero' : ''}">${value}</td>`;
    }
    if (column.key === 'shieldAbsorb') {
      return `<td class="num">${round1(Number(value))}</td>`;
    }
    if (column.key === 'hullDamage') {
      return `<td class="num primary${Number(value) === 0 && !row.isState ? ' zero' : ''}">${round1(Number(value))}</td>`;
    }
    if (column.key === 'percent') {
      return `<td class="num primary${zero ? ' zero' : ''}">${value === '' ? '—' : `${trimNum(value)}%`}</td>`;
    }
    if (column.key === 'coef') {
      const num = Number(value);
      const text = Number.isFinite(num) ? String(Math.round(num * 1000) / 1000) : '—';
      return `<td class="num${zero ? ' zero' : ''}">×${text}</td>`;
    }
    if (column.key === 'fireInterval') {
      // 射击间隔给两位小数：像 25mm 机炮这种 0.05 秒的，只留一位就分不出来
      return `<td class="num">${value === '' ? '—' : `${value} 秒`}</td>`;
    }
    if (column.key === 'initSpeed') {
      return `<td class="num">${value === '' ? '—' : `${value} m/s`}</td>`;
    }
    if (column.key === 'clipAmmo') {
      return `<td class="num">${value === '' ? '弹链' : value}</td>`;
    }
    const numeric = typeof value === 'number';
    return `<td class="${numeric ? 'num' : (column.cls || '')}${numeric && value === 0 ? ' zero' : ''}">${value}</td>`;
  };

  const rowHtml = (row, vehicleCell = '') => {
    const zero = row.invalid && !row.isState;
    return `<tr class="${zero ? 'ineffective' : ''} clickable" data-name="${row.name}"
      data-table="${isWeapon ? 'weapons' : 'gadgets'}"
      title="点这一行，把它送进「命中模拟」算具体部位的伤害">`
      + vehicleCell
      + `<td class="swatchcell">${zero ? '<span class="noeff" title="该条目的护甲系数为 0，对这种载具完全无效">无效</span>' : ''}</td>`
      + columns.map((c) => cellHtml(row, c)).join('')
      + '</tr>';
  };

  const headHtml = (withVehicle) =>
    '<tr>' + (withVehicle ? '<th>来源载具</th>' : '') + '<th></th>'
    + columns.map((c) => {
      // 步兵技能已经归并为 4 类，归属列不再参与排序/筛选
      const sortable = isWeapon || (c.key !== 'name' && c.key !== 'owner');
      return `<th ${sortable ? `data-key="${c.key}"` : ''} class="${c.primary ? 'primary' : ''}${c.current ? ' current' : ''}${sortable ? '' : ' nosort'}">`
        + `${c.label}${sortable && sortKey === c.key ? ' ↓' : ''}</th>`;
    }).join('') + '</tr>';

  let tablesHtml;
  if (isWeapon) {
    const groups = new Map();
    rows.forEach((r) => {
      const vehicle = r.vehicle || '通用武器站';
      if (!groups.has(vehicle)) groups.set(vehicle, []);
      groups.get(vehicle).push(r);
    });
    const groupList = [...groups.entries()]
      .map(([vehicle, list]) => ({ vehicle, rows: sortList(list) }))
      .sort((a, b) => {
        const ia = weaponSources.indexOf(a.vehicle);
        const ib = weaponSources.indexOf(b.vehicle);
        return (ia < 0 ? 9999 : ia) - (ib < 0 ? 9999 : ib);
      });
    const tbody = groupList.map((g) => g.rows.map((row, i) =>
      rowHtml(row, i === 0 ? `<td class="vcell" rowspan="${g.rows.length}">${g.vehicle}</td>` : '')).join('')).join('');
    tablesHtml = `<table class="damagetable"><thead>${headHtml(true)}</thead><tbody>${tbody}</tbody></table>`;
  } else {
    // 先按归属排好（保留原归属顺序、组内总伤害降序），再归并成 4 个页面类别。
    const ownerRank = (owner) => {
      const index = GADGET_OWNER_ORDER.indexOf(owner);
      return index < 0 ? 9999 : index;
    };
    const ownerGroups = new Map();
    rows.forEach((r) => {
      const owner = r.owner || '未分组';
      if (!ownerGroups.has(owner)) ownerGroups.set(owner, []);
      ownerGroups.get(owner).push(r);
    });
    const orderedRows = [...ownerGroups.entries()]
      .map(([owner, list]) => ({ owner, rows: sortList(list) }))
      .sort((a, b) => ownerRank(a.owner) - ownerRank(b.owner)
        || a.owner.localeCompare(b.owner, 'zh'))
      .flatMap((g) => g.rows);

    const categoryGroups = new Map();
    orderedRows.forEach((r) => {
      const category = gadgetCategory(r.owner);
      if (!categoryGroups.has(category)) categoryGroups.set(category, []);
      categoryGroups.get(category).push(r);
    });
    const groupList = [...categoryGroups.entries()]
      .map(([category, list]) => ({ category, rows: list }))
      .sort((a, b) => GADGET_CATEGORY_ORDER.indexOf(a.category)
        - GADGET_CATEGORY_ORDER.indexOf(b.category));

    const colspan = columns.length + 1; // +1 是行首的「无效」小格
    const body = groupList.map((g) =>
      `<tr class="grouptitle-row"><td colspan="${colspan}">${g.category} · ${g.rows.length} 条</td></tr>`
      + g.rows.map((r) => rowHtml(r)).join('')).join('');
    tablesHtml = `<table class="damagetable"><thead>${headHtml(false)}</thead><tbody>${body}</tbody></table>`;
  }

  const sourceFilterHtml = isWeapon ? `<label class="tfilter">来源载具
          <select id="sourceFilter">
            <option value="">全部来源</option>
            ${optionValues.map((v) => `<option value="${v}" ${filterValue === v ? 'selected' : ''}>${v}</option>`).join('')}
          </select>
        </label>` : '';
  area.innerHTML = `
    <div class="tablebar">
      <div class="tinfo">
        <span class="tcur">当前目标：<b>${target.name}</b></span>
        <span class="pill">${target.label}</span>
        <code>对${target.name}的伤害 ＝ 基础载具伤害 × 装甲系数${shield > 0 ? `；护盾 ${shield} 先吸收，溢出才扣本体` : ''}</code>
      </div>
      <div class="tacts">
        ${sourceFilterHtml}
        <label><input type="checkbox" id="hideZero" ${state.hideZero ? 'checked' : ''} /> 隐藏无效条目</label>
        <label><input type="checkbox" id="allArmor" ${state.showAllArmor ? 'checked' : ''} /> 展开全部护甲列</label>
        ${target.shield > 0 ? `<label><input type="checkbox" id="shieldToggle" ${state.shieldInTable ? 'checked' : ''} /> 护盾参与</label>` : ''}
        <button id="explainBtn">这个值怎么来的</button>
      </div>
    </div>
    <div id="explain" ${state.showExplain ? '' : 'hidden'}>${explainHtml()}</div>
    ${tablesHtml}
    <div class="owner">共 ${total} 条${filterValue ? `，当前筛选 ${rows.length} 条` : ''}${state.hideZero ? `，其中对本车有效 ${rows.length} 条` : ''}。</div>
    ${!isWeapon ? `<div class="owner">步兵技能只显示 5 个归类：兵种道具 / 干员道具 / 干员武器 / 阵地支援 / 场景武器；归属列不参与排序/筛选。</div>
    <div class="owner">巴雷特按全面战场实测口径 40：突击车（轻中甲 ×1.75）= 70/发，10 发正好 1000→300（100%→30%）。对应 DamagePointValue 260033（表内名「攻防」）；160033 / 360033 的 100 不用于当前口径。</div>` : ''}
    ${target.shield > 0 ? (state.shieldInTable ? `<div class="explainbox shield-note">
      <div class="owner"><b>护盾 ${target.shield}</b>：表中「总伤害」先扣护盾，护盾没破时「本体伤害」为 0。
      按单发连续命中且不计护盾再生，击毁发数 ＝ ⌈(本体耐久 + 护盾) ÷ 单发总伤害⌉。
      以 F-45A 的坦克钢针为例：单发 850，第一发全部进 900 护盾（本体 0），第二发破盾并打掉 800 本体，第三发击毁。</div>
    </div>` : `<div class="explainbox shield-note">
      <div class="owner"><b>按实机口径：护盾不参与。</b>F-45A 数据表里写着 900 护盾，但 2026-12-02 实机测试一发坦克钢针显示 85%（850 点），
      未见护盾吸收，所以这里仍按 850/1000 = 85% 显示。勾选上方「护盾参与」可切换为“先扣护盾”的模型；
      如果实测其实是护盾在吸收、只是 HUD 不显示，请把护盾条变化告诉我。</div>
    </div>`) : ''}`;

  area.querySelectorAll('th[data-key]').forEach((th) => {
    th.addEventListener('click', () => {
      const key = th.dataset.key;
      state.sort[state.tableTab] = state.sort[state.tableTab] === key ? '' : key;
      renderTable();
    });
  });
  document.getElementById('hideZero').addEventListener('change', (e) => {
    state.hideZero = e.target.checked;
    renderTable();
  });
  const tableFilter = document.getElementById('sourceFilter');
  if (tableFilter) {
    tableFilter.addEventListener('change', (e) => {
      state.tableFilter[state.tableTab] = e.target.value;
      renderTable();
    });
  }
  document.getElementById('allArmor').addEventListener('change', (e) => {
    state.showAllArmor = e.target.checked;
    renderTable();
  });
  const shieldToggle = document.getElementById('shieldToggle');
  if (shieldToggle) {
    shieldToggle.addEventListener('change', (e) => {
      state.shieldInTable = e.target.checked;
      renderTable();
    });
  }
  document.getElementById('explainBtn').addEventListener('click', () => {
    state.showExplain = !state.showExplain;
    document.getElementById('explain').hidden = !state.showExplain;
  });
  // 点表格里任意一行 → 把它送进命中模拟
  area.querySelectorAll('tbody tr[data-name]').forEach((tr) => {
    tr.addEventListener('click', () => {
      const table = tr.dataset.table || 'weapons';
      const item = findEntryByName(tr.dataset.name, table);
      if (!item) return;
      state.sim.name = entryLabel(item);
      state.sim.table = table;
      state.sim.boxIndex = -1;
      // 载具武器行同步到「干员命中模拟」；步兵技能里带 personSim 的巴雷特也同步
      if ((table === 'weapons' || item.row.personSim) && personSegments(item.row).length) {
        state.simPerson.name = entryLabel(item);
      }
      document.querySelectorAll('.tab').forEach((t) =>
        t.classList.toggle('active', t.dataset.tab === 'sim'));
      state.tableTab = 'sim';
      renderTable();
    });
  });
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

/** 数字保留一位小数，整数就不显示小数点。 */
function trimNum(value) {
  if (value === null || value === undefined) return '—';
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value);
  return String(Math.round(number * 10) / 10);
}

function explainHtml() {
  const model = state.data.damageModel || {};
  const steps = (model.steps || []).map((s) => `<li>${s}</li>`).join('');
  const notes = (model.notes || []).map((s) => `<li>${s}</li>`).join('');
  return `<div class="explainbox">
    <div class="formula">${model.formula || ''}</div>
    <ol>${steps}</ol>
    <div class="owner">还需要注意：</div>
    <ul>${notes}</ul>
  </div>`;
}

/**
 * 碰撞 / 修复两表共用的载具分组：
 * 1) 按左侧选项顺序建组（地面 → 空中 → 水上 → 地图载具 → 场景武器），无数据载具用 makePlaceholder 补占位行；
 * 2) 数据里存在、但左侧没有的条目按数据顺序追加末尾（不丢数据）；
 * 3) 选中的载具整组置顶（其余组保持左侧顺序；无选中时完全按左侧顺序）。
 * 返回 [{ name, rows }]，同一载具的行一定连续，便于 rowspan 合并与整组置顶（不会被拆成两个 rowspan 块）。
 */
function vehicleGroupsInLeftOrder(source, makePlaceholder) {
  const nameKey = '载具名称';
  const byName = new Map();
  source.forEach((r) => {
    const key = r[nameKey];
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(r);
  });
  const vehicles = orderedVehicles();
  const leftNames = new Set(vehicles.map((v) => v.name));
  const groups = vehicles.map((v) => ({
    name: v.name,
    rows: byName.has(v.name) ? byName.get(v.name) : [makePlaceholder(v)],
  }));
  const seenExtra = new Set();
  source.forEach((r) => {
    const key = r[nameKey];
    if (leftNames.has(key) || seenExtra.has(key)) return;
    seenExtra.add(key);
    groups.push({ name: key, rows: byName.get(key) });
  });
  // 选中的载具整组置顶；其余组保持左侧顺序
  const selected = state.vehicle?.name || '';
  const at = groups.findIndex((g) => g.name === selected);
  if (at > 0) groups.unshift(...groups.splice(at, 1));
  return groups;
}

/**
 * 修复规则表：选传 { useVehicleOrder, note } 时：
 * - 按左侧载具顺序展开，同一载具多行保持数据原顺序；无任何修复行的载具补一行「—」占位；
 * - 选中的载具整组置顶并高亮（多行全部高亮），其余载具仍按左侧顺序；
 * - 第一列（载具名称）只合并连续同名行（分组后自然连续，选中组置顶也不会拆出第二个 rowspan 块）。
 */
function renderPlainTable(area, source, { useVehicleOrder = false, note = '' } = {}) {
  if (!source || !source.length) { area.innerHTML = '暂无数据'; return; }
  const columns = Object.keys(source[0]);
  const nameKey = '载具名称';
  const head = columns.map((c) => `<th>${c}</th>`).join('');
  const selected = state.vehicle?.name || '';
  let ordered;
  if (useVehicleOrder) {
    // 左侧顺序 + 占位行 + 选中整组置顶（无修复行的载具补「—」，如 烬区巡线悍马）
    ordered = vehicleGroupsInLeftOrder(source, (v) => {
      const placeholder = { [nameKey]: v.name };
      columns.slice(1).forEach((c) => { placeholder[c] = '—'; });
      return placeholder;
    }).flatMap((g) => g.rows);
  } else {
    ordered = [...source];
  }
  // 第一列（载具名称）合并相同格
  const body = [];
  for (let i = 0; i < ordered.length; i += 1) {
    const row = ordered[i];
    const isSel = row[nameKey] === selected;
    const isFirst = i === 0 || ordered[i - 1][nameKey] !== row[nameKey];
    let count = 1;
    while (i + count < ordered.length && ordered[i + count][nameKey] === row[nameKey]) count += 1;
    const cells = [];
    columns.forEach((c, ci) => {
      if (ci === 0 && !isFirst) return;  // 被 rowspan 覆盖，跳过
      const span = ci === 0 ? ` class="name-cell" rowspan="${count}"` : '';
      cells.push(`<td${span}>${row[c] ?? ''}</td>`);
    });
    body.push(`<tr class="${isSel ? 'selected-row' : ''}">${cells.join('')}</tr>`);
  }
  area.innerHTML = `<table><thead><tr>${head}</tr></thead><tbody>${body.join('')}</tbody></table>`
    + (note ? `<div class="owner" style="margin-top:8px">${note}</div>` : '');
}

/**
 * 碰撞规则表：撞车列按速度区间换行，载具名与碾压步兵列跨行合并。
 * 选传 { useVehicleOrder, note } 时：
 * - 每个载具一行（撞车多段仍 rowspan 合并），按左侧顺序；缺规则填「—」，场景武器填「不适用（固定武器）」；
 * - 选中的载具整行（含多段撞车）置顶并高亮，其余载具仍按左侧顺序。
 */
function renderCollisionTable(area, source, { useVehicleOrder = false, note = '' } = {}) {
  if (!source || !source.length) { area.innerHTML = '暂无数据'; return; }
  const nameKey = '载具名称';
  const keys = Object.keys(source[0]).filter((k) => k !== nameKey);
  const crushKey = keys.find((k) => k.includes('碾压')) || keys[0];
  const ramKey = keys.find((k) => k.includes('撞车')) || keys[1];
  const selected = state.vehicle?.name || '';
  let ordered;
  if (useVehicleOrder) {
    // 左侧顺序 + 占位行 + 选中整行置顶（缺规则补「—」，场景武器补「不适用（固定武器）」）
    ordered = vehicleGroupsInLeftOrder(source, (v) => {
      const filler = v.domain === '场景武器' ? '不适用（固定武器）' : '—';
      return { [nameKey]: v.name, [crushKey]: filler, [ramKey]: filler };
    }).flatMap((g) => g.rows);
  } else {
    ordered = [...source];
  }
  const body = [];
  for (const row of ordered) {
    const isSel = row[nameKey] === selected;
    const trCls = isSel ? ' class="selected-row"' : '';
    const segments = String(row[ramKey] ?? '').split('；').filter((s) => s.trim());
    const n = Math.max(1, segments.length);
    body.push(`<tr${trCls}>`
      + `<td class="name-cell" rowspan="${n}">${row[nameKey] ?? ''}</td>`
      + `<td rowspan="${n}">${row[crushKey] ?? ''}</td>`
      + `<td>${segments[0] ?? ''}</td></tr>`);
    for (let i = 1; i < n; i += 1) {
      body.push(`<tr${trCls}><td>${segments[i] ?? ''}</td></tr>`);
    }
  }
  const head = `<tr><th>${nameKey}</th><th>${crushKey}</th><th>${ramKey}</th></tr>`;
  area.innerHTML = `<table><thead>${head}</thead><tbody>${body.join('')}</tbody></table>`
    + (note ? `<div class="owner" style="margin-top:8px">${note}</div>` : '');
}

/* ---------------------------- 渲染循环 ---------------------------- */

function animate() {
  requestAnimationFrame(animate);
  controls.update();
  renderer.render(scene, activeCamera);
  crew?.draw(renderer, activeCamera);
  updateLabels();
}

function updateLabels() {
  if (!state.showLabels || !state.vehicle) {
    labelLayer.querySelectorAll('.label:not(#hoverLabel)').forEach((el) => el.remove());
    return;
  }
  const rect = renderer.domElement.getBoundingClientRect();
  const nodes = Array.from(labelLayer.children).filter((el) => el !== hoverLabel);
  state.vehicle.hitBoxes.forEach((box, index) => {
    let node = nodes[index];
    if (!node) {
      node = document.createElement('div');
      node.className = 'label';
      labelLayer.appendChild(node);
    }
    node.textContent = `${box.name} ×${box.scaling}`;
    const anchor = boxAnchorVec(box);
    if (!anchor) {                 // 无体积又对不上模型的点位（如防爆装甲），不挂标签
      node.style.display = 'none';
      return;
    }
    const position = anchor.project(activeCamera);
    const x = (position.x * 0.5 + 0.5) * rect.width;
    const y = (-position.y * 0.5 + 0.5) * rect.height;
    const visible = state.showBoxes && position.z < 1 && x > 0 && y > 0 && x < rect.width && y < rect.height;
    node.style.display = visible ? 'block' : 'none';
    node.style.left = `${x}px`;
    node.style.top = `${y}px`;
    node.style.opacity = index === state.selectedBoxIndex ? '1' : '0.72';
  });
  nodes.slice(state.vehicle.hitBoxes.length).forEach((el) => el.remove());
}

// 供截图脚本/调试使用
window.__viewer = { state, setView, selectVehicle, fitCamera, layerGroups };

/* ------------------------- 烽火地带模式 ------------------------- */

async function switchMode(mode, wantId) {
  state.mode = mode;
  document.querySelectorAll('.mode-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === mode);
  });
  document.querySelectorAll('.tab').forEach((t) => { t.hidden = t.dataset.mode !== mode; });

  if (mode === 'sol') {
    if (!state.solData) {
      const res = await fetch(bust('./data/sol.json'));
      state.solData = await res.json();
    }
    state.data = state.solData;
    document.getElementById('pageTitle').textContent = '三角洲行动 · 烽火地带载具可视化';
  } else {
    state.data = state.mpData;
    document.getElementById('pageTitle').textContent = '三角洲行动 · 全面战场载具可视化';
  }
  document.body.classList.toggle('mode-sol', mode === 'sol');
  document.getElementById('layerbar').style.display = mode === 'sol' ? 'none' : '';
  document.getElementById('legend').style.display = mode === 'sol' ? 'none' : '';

  // 切模式先把页签归位到该模式的默认页：否则 selectVehicle→renderTable 会拿旧模式的
  // tableTab（例如 SOL 的 solTable）去渲染新数据，SOL→全面战场时会直接报错。
  state.tableTab = mode === 'sol' ? 'solOverview' : 'weapons';
  renderVehicleList();
  const list = state.data.vehicles || [];
  const target = list.find((v) => v.id === wantId) || list[0];
  if (target) selectVehicle(target.id);
  const firstTab = document.querySelector(`.tab[data-mode="${mode}"]`);
  if (firstTab) firstTab.click();
  updateSolStatus();
}

function updateSolStatus() {
  const el = document.getElementById('status');
  if (!el) return;
  if (state.mode !== 'sol') return;
  el.textContent = state.vehicle && state.vehicle.noModel
    ? '该载具模型尚未导出（灰鲭鲨 BOSS03_C601），先看数据；3D 视图稍后补'
    : '';
}

function solGuns() {
  return (state.data.guns || []).filter((g) => g.tiers && Object.keys(g.tiers).length);
}

function renderSolOverview(area) {
  const data = state.data;
  const cur = state.vehicle;
  // 只展示当前选中的载具
  const card = `
    <div class="sol-card on">
      <h3>${cur.name}${cur.noModel ? '<span class="sol-badge warn">模型待导出</span>' : ''}</h3>
      <div class="kv">
        <span>ID</span><span>${cur.id}</span>
        <span>总耐久</span><span>${cur.hp}</span>
        <span>护甲类型</span><span>${cur.armor}</span>
        <span>枪械系数</span><span>×${Number(cur.gunFactor).toFixed(2)}</span>
        <span>爆伤承受</span><span>×${cur.explodeRate}</span>
        <span>自愈</span><span>${cur.regen && cur.regen.startAfter != null && cur.regen.self != null ? `${cur.regen.startAfter} 秒后 ${cur.regen.self}/秒` : '—'}</span>
        <span>技能</span><span>${(cur.skills || []).join(' / ') || '—'}</span>
      </div>
      ${cur.note ? `<div class="owner" style="margin-top:6px">${cur.note}</div>` : ''}
    </div>`;
  const levels = Object.keys(data.penetrationCurve).sort((a, b) => Number(a) - Number(b));
  // 8 个等级横向排一行，避免竖着拉太长不好对照
  const penHeads = levels.map((lv) => `<th class="num">${lv} 级</th>`).join('');
  const penCells = levels.map((lv) => {
    const curve = data.penetrationCurve[lv];
    return `<td class="num">×${(Number(curve[String(cur.id)] ?? 1) * Number(cur.gunFactor)).toFixed(3)}</td>`;
  }).join('');
  const weapons = (data.vehicleWeapons || {})[String(cur.id)] || [];
  const weaponRows = weapons.map((w) => `<tr>
    <td>${w.name}</td>
    <td class="num">${w.person}</td>
    <td class="num">${w.armor}</td>
    <td class="num">${w.pen}</td>
    <td class="num">${w.interval ? Math.round(60 / w.interval) : '—'}</td>
  </tr>`).join('');

  area.innerHTML = `
    <div class="explainbox">
      <div class="formula">烽火地带的伤害链：基础载具伤害 × 弹药伤害倍率 × 穿透等级修正 × 装甲修正</div>
    </div>
    <div class="sol-grid">${card}</div>
    <h3 style="margin:16px 0 6px;font-size:13px">${cur.name} · 主动攻击</h3>
    ${weapons.length ? `<table class="damagetable">
      <thead><tr><th>武器</th><th class="num">人物伤害</th>
      <th class="num">护甲伤害</th><th class="num">穿透</th><th class="num">射速(发/分)</th></tr></thead>
      <tbody>${weaponRows}</tbody>
    </table>` : '<div class="owner">该载具没有配置主动攻击武器。</div>'}
    <h3 style="margin:16px 0 6px;font-size:13px">${cur.name} · 弹药穿透等级 → 枪械伤害倍率</h3>
    <table class="damagetable">
      <thead><tr><th>实际倍率</th>${penHeads}</tr></thead>
      <tbody><tr><td>对枪械</td>${penCells}</tr></tbody>
    </table>
    <div class="owner">点左侧列表切换载具，总览会跟着换。</div>`;
}

function renderSolGun(area) {
  const guns = solGuns();
  if (!guns.length) { area.innerHTML = '暂无枪械数据'; return; }
  const vehicle = state.vehicle;
  if (!state.solGun || !guns.some((g) => g.name === state.solGun)) state.solGun = guns[0].name;
  const gun = guns.find((g) => g.name === state.solGun) || guns[0];
  const tiers = Object.keys(gun.tiers).sort((a, b) => Number(a) - Number(b));
  if (!tiers.includes(String(state.solTier))) state.solTier = tiers[tiers.length - 1];
  const tier = String(state.solTier);
  const info = gun.tiers[tier];
  const vid = String(vehicle.id);
  const curve = (state.data.penetrationCurve[tier] || {})[vid] ?? 1;
  const dmg = info.perShot[vid] ?? 0;
  const btk = dmg > 0 ? Math.ceil(vehicle.hp / dmg) : null;
  const timing = btk != null ? solTtk(gun, solMagOf(gun), btk) : null;
  const ttk = timing ? timing.ttk : null;

  const gunOpts = guns.map((g) =>
    `<option value="${g.name}" ${g.name === gun.name ? 'selected' : ''}>${g.category} · ${g.name}</option>`).join('');
  const tierChips = tiers.map((t) => {
    const ammo = gun.tiers[t];
    return `<button class="chip ${t === tier ? 'on' : ''}" data-tier="${t}"
      title="${ammo.ammoName}">${t} 级</button>`;
  }).join('');
  const cmp = state.data.vehicles.map((v) => {
    const d = info.perShot[String(v.id)] ?? 0;
    return `<tr class="${v.id === vehicle.id ? 'clickable' : ''}"><td>${v.name}</td>
      <td class="num">×${(info.multipliers[String(v.id)] ?? 0).toFixed(3)}</td>
      <td class="num primary">${d.toFixed(1)}</td>
      <td class="num">${d > 0 ? Math.ceil(v.hp / d) : '—'}</td></tr>`;
  }).join('');

  area.innerHTML = `
    <div class="sol2">
      <div class="simctl">
        <div class="row"><span class="lbl">打谁</span>
          <span class="pill">${vehicle.name}</span>
          <span class="pill">${vehicle.armor}</span>
          <span class="owner">耐久 ${vehicle.hp}　枪械系数 ×${Number(vehicle.gunFactor).toFixed(2)}</span>
        </div>
        <div class="row"><span class="lbl">用什么打</span>
          <select id="solGunSel" class="sol-select">${gunOpts}</select>
        </div>
        <div class="row"><span class="lbl">弹药等级</span><div class="chiprow">${tierChips}</div></div>
        <div class="row"><span class="lbl">代表弹种</span><span class="pill">${info.ammoName}</span>
          <span class="owner">伤害倍率 ×${info.damageRate}　弹丸数 ${info.projectileNum}</span>
        </div>
        <div class="explainbox">
          <div class="formula">${gun.baseDamage} × ${info.damageRate} × ${curve} × ${Number(vehicle.gunFactor).toFixed(2)}${info.projectileNum !== 1 ? ` × ${info.projectileNum}` : ''}</div>
          <div class="owner">基础载具伤害 × 弹药伤害倍率 × 穿透修正 × 装甲修正${info.projectileNum !== 1 ? ' × 弹丸数' : ''}</div>
        </div>
      </div>
      <div>
        <div class="simhead">
          <div><b>${gun.name}</b> → ${vehicle.name} · ${tier} 级弹</div>
          <div class="bigres">${dmg.toFixed(1)} <span>点 / 发</span></div>
          <div class="owner">掉 ${((dmg / vehicle.hp) * 100).toFixed(2)}% 总耐久　→　血条显示 <b>${(100 - (dmg / vehicle.hp) * 100).toFixed(1)}</b></div>
          <div class="ttkline">
            <span class="ttk-num">BTK ${btk ?? '—'} 发</span>
            <span class="ttk-num">TTK ${ttk != null ? `${ttk.toFixed(2)} 秒` : '—'}</span>
            <span class="owner">射速 ${solRpm(gun) ?? '—'} 发/分　换弹 ${timing ? timing.reloads : '—'} 次</span>
          </div>
        </div>
        <table class="damagetable">
          <thead><tr><th>目标</th><th class="num">实际倍率</th><th class="num primary">单发</th><th class="num">击毁发数</th></tr></thead>
          <tbody>${cmp}</tbody>
        </table>
        <div class="owner">TTK 含换弹（击毁发数 − 1 个射击间隔 + 换弹时间，第一发不占冷却）；不含未命中；灰色目标仅作横向对照。</div>
        <div style="margin-top:10px">
          <button class="chip" id="solGotoSim">用这组配置去命中模拟 →</button>
        </div>
      </div>
    </div>`;

  document.getElementById('solGunSel').addEventListener('change', (e) => {
    state.solGun = e.target.value;
    renderTable();
  });
  area.querySelectorAll('.chip[data-tier]').forEach((chip) => {
    chip.addEventListener('click', () => {
      state.solTier = chip.dataset.tier;
      renderTable();
    });
  });
  const goto = document.getElementById('solGotoSim');
  if (goto) {
    goto.addEventListener('click', () => {
      const rep = (gun.tiers[tier] || {}).ammoName;
      const list = solAmmoOf(gun);
      const pick = list.find((a) => a.name === rep) || list[0];
      state.solAmmo = pick ? String(pick.itemId) : '';
      const tab = document.querySelector('.tab[data-tab="solSim"]');
      if (tab) tab.click();
    });
  }
}

/* 烽火命中模拟：枪 + 弹 + 距离 → 打在载具上的结果 */

function solGunByName(name) {
  const guns = solGuns();
  return guns.find((g) => g.name === name) || guns[0] || null;
}

function solAmmoOf(gun) {
  if (!gun) return [];
  return (state.data.ammo || []).filter((a) => a.type === gun.ammoType);
}

function solShot(gun, ammo, vehicle, distanceM) {
  const fall = bulletFalloff(gun, distanceM);
  const multi = Number((ammo.multipliers || {})[String(vehicle.id)] ?? 0);
  const pellets = Number(gun.projectileNumPerShot) || 1;
  const per = (gun.baseDamage || 0) * pellets * (ammo.damageRate || 0) * multi
    * (ammo.projectileNum || 1) * fall.rate;
  return { per, multi, fall };
}

/** 每分钟射速：枪械看 FireInterval（秒/发），换算成发/分更直观。 */
function solRpm(gun) {
  const interval = Number(gun && gun.fireInterval);
  return interval > 0 ? Math.round(60 / interval) : null;
}

/** 当前选中的弹匣（默认第一个 = 默认弹匣）。 */
function solMagOf(gun) {
  const list = gun.magazines || [];
  const found = list.find((m) => String(m.capacity) === String(state.solMag));
  return found || list.find((m) => m.base) || list[0]
    || { itemId: 0, name: '默认弹匣', capacity: gun.clipAmmo || 0, reloadMult: 0 };
}

/** 空仓换弹时间：基础值 × (1 + 弹匣换弹倍率)。 */
function solReloadTime(gun, mag) {
  const base = Number(gun.reloadEmpty) || Number(gun.reloadTactical) || 0;
  return base * (1 + (Number(mag.reloadMult) || 0));
}

/** TTK = (击毁发数 − 1) × 射击间隔 + 换弹次数 × 单次换弹时间（首发在 t=0 不占冷却，开局满弹匣）。 */
function solTtk(gun, mag, shots) {
  const interval = Number(gun.fireInterval) || 0;
  const cap = Math.max(1, Number(mag.capacity) || 1);
  const reloads = Math.max(0, Math.ceil(shots / cap) - 1);
  const reloadTime = solReloadTime(gun, mag);
  return {
    ttk: Math.max(0, shots - 1) * interval + reloads * reloadTime,
    reloads, reloadTime, interval,
  };
}

/**
 * 烽火里子弹要花钱：先找「击毁成本」最低的弹种。
 * 成本指数 = 击毁发数 × (弹种等级 + 1)：发数越少、等级越低越省。
 * 客户端数据里没有弹药售价，这里用等级做成本代理。
 */
function solBestTier(gun, vid, hp) {
  const tiers = Object.keys(gun.tiers || {}).map(Number).sort((a, b) => a - b);
  let best = null;
  for (const t of tiers) {
    const info = gun.tiers[String(t)];
    const per = info ? (info.perShot[vid] ?? 0) : 0;
    if (per <= 0) continue;
    const btk = Math.ceil(hp / per);
    const cost = btk * (t + 1);
    if (!best || cost < best.cost || (cost === best.cost && btk < best.btk)) {
      best = { tier: t, info, per, btk, cost };
    }
  }
  return best;
}

function solSimRightHtml(gun, ammo, vehicle) {
  const shot = solShot(gun, ammo, vehicle, state.solDistance);
  const hp = vehicle.hp || 1;
  const btk = shot.per > 0 ? Math.ceil(hp / shot.per) : null;
  const timing = btk != null ? solTtk(gun, solMagOf(gun), btk) : null;
  const ttk = timing ? timing.ttk : null;
  const share = hp > 0 ? (shot.per / hp) * 100 : 0;
  const mag = solMagOf(gun);
  // 第一发在 t=0 打出、不占冷却：理论 TTK 只有 (击毁发数 − 1) 个射击间隔
  const theory = btk != null && gun.fireInterval ? Math.max(0, btk - 1) * gun.fireInterval : null;
  const rawPer = (Number(gun.baseDamage) || 0) * (Number(gun.projectileNumPerShot) || 1)
    * (Number(vehicle.gunFactor) || 0);
  const rawBtk = rawPer > 0 ? Math.ceil(hp / rawPer) : null;
  return `
    <div class="simhead">
      <div><b>${gun.name}</b> · ${ammo.name} → ${vehicle.name}</div>
      <div class="bigres">${shot.per.toFixed(1)} <span>点 / 发</span></div>
      <div class="owner">掉 ${share.toFixed(2)}% 总耐久　→　血条显示 <b>${(100 - share).toFixed(1)}</b></div>
      <div class="ttkline">
        <span class="ttk-num">BTK ${btk ?? '—'} 发</span>
        <span class="ttk-num">TTK ${ttk != null ? `${ttk.toFixed(2)} 秒` : '—'}</span>
        <span class="owner">射速 ${solRpm(gun) ?? '—'} 发/分</span>
      </div>
    </div>
    <div class="owner">换弹 ${timing ? timing.reloads : '—'} 次 × ${timing ? timing.reloadTime.toFixed(2) : '—'} 秒
      （弹匣 ${mag.capacity} 发）。理论 TTK = (击毁发数 − 1) × 射击间隔（第一发不占冷却）；含换弹 TTK 另加换弹时间。</div>
    <table class="damagetable simtable">
      <thead><tr><th>目标</th><th class="num">单发</th><th class="num">击毁发数</th>
      <th class="num">理论TTK</th><th class="num primary">含换弹TTK</th></tr></thead>
      <tbody><tr>
        <td>${vehicle.name}</td>
        <td class="num">${shot.per.toFixed(1)}</td>
        <td class="num">${btk ?? '—'}</td>
        <td class="num">${theory != null ? theory.toFixed(2) : '—'}</td>
        <td class="num primary">${ttk != null ? ttk.toFixed(2) : '—'}</td>
      </tr></tbody>
    </table>
    <div class="owner">数据总览的原始伤害 BTK ${rawBtk ?? '—'} 发；这里的 BTK ${btk ?? '—'} 发计入当前弹药、穿透/装甲和距离。</div>
    <div class="explainbox simnote">
      <div class="owner">距离 ${Math.round(state.solDistance)} 米：弹道 ×${shot.fall.rate.toFixed(3)}；
      穿透/装甲 ×${shot.multi.toFixed(3)}。${shot.fall.note || ''}</div>
    </div>`;
}

function renderSolSim(area) {
  const gun = solGunByName(state.solGun);
  if (!gun) { area.innerHTML = '暂无枪械数据'; return; }
  const vehicle = state.vehicle;
  const ammos = solAmmoOf(gun);
  if (!ammos.some((a) => String(a.itemId) === String(state.solAmmo))) {
    const rep = (gun.tiers[state.solTier] || {}).ammoName;
    const pick = ammos.find((a) => a.name === rep) || ammos[ammos.length - 1];
    state.solAmmo = pick ? String(pick.itemId) : '';
  }
  const ammo = ammos.find((a) => String(a.itemId) === String(state.solAmmo)) || ammos[0];
  if (!ammo) { area.innerHTML = '这把枪没有可用弹种'; return; }

  // 距离档位：只用「满伤距离 + 衰减点」，不把弹道表的 1000m 兜底值当档位
  const b = gun.ballistics || {};
  const full = Number(b.fullDamageRangeM) || 0;
  const rawPts = b.falloff || [];
  const distOpts = [...new Set([
    0,
    ...(full > 0 ? [full] : []),
    ...rawPts.map((p) => p.distanceM).filter((d) => d > 0 && d < 500),
  ])].sort((a, b2) => a - b2);
  if (!distOpts.includes(Number(state.solDistance))) state.solDistance = 0;
  const shot = solShot(gun, ammo, vehicle, state.solDistance);

  const gunOpts = solGuns().map((g) =>
    `<option value="${g.name}" ${g.name === gun.name ? 'selected' : ''}>${g.category} · ${g.name}</option>`).join('');
  const ammoOpts = ammos.map((a) =>
    `<option value="${a.itemId}" ${String(a.itemId) === String(ammo.itemId) ? 'selected' : ''}>${a.name}（穿透 ${a.penetrateLevel}）</option>`).join('');
  const mag = solMagOf(gun);
  const magOpts = (gun.magazines || []).map((m) =>
    `<option value="${m.capacity}" ${m.capacity === mag.capacity ? 'selected' : ''}>`
    + `${m.name}（${m.capacity} 发）</option>`).join('');
  const magReload = solReloadTime(gun, mag);
  const pts = (gun.ballistics && gun.ballistics.falloff) || [];
  const shownPts = pts.filter((p) => p.distanceM < 500);
  const fallNote = shownPts.length
    ? `${shownPts.map((p) => `${p.distanceM} 米 ×${p.rate}`).join(' → ')}`
    : '该枪无距离衰减';
  const distChips = distOpts.map((d) => {
    const f = bulletFalloff(gun, d);
    // 满伤（倍率 1）不写 ×1.00，避免和 0 米重复表达
    const label = f.rate >= 0.999 ? `${d} 米` : `${d} 米 · ×${f.rate.toFixed(2)}`;
    return `<button class="chip ${Number(state.solDistance) === d ? 'on' : ''}"`
      + ` data-dist="${d}">${label}</button>`;
  }).join('');

  area.innerHTML = `
    <div class="sol2">
      <div class="simctl">
        <div class="row"><span class="lbl">打谁</span>
          <span class="pill">${vehicle.name}</span>
          <span class="pill">${vehicle.armor}</span>
          <span class="owner">耐久 ${vehicle.hp}　枪械系数 ×${Number(vehicle.gunFactor).toFixed(2)}</span>
        </div>
        <div class="row"><span class="lbl">枪械</span>
          <select id="solSimGun" class="sol-select">${gunOpts}</select>
        </div>
        <div class="row"><span class="lbl">弹药</span>
          <select id="solSimAmmo" class="sol-select">${ammoOpts}</select>
        </div>
        <div class="row"><span class="lbl">弹匣</span>
          <select id="solSimMag" class="sol-select">${magOpts}</select>
          <span class="owner">${mag.capacity} 发 · 空仓换弹 ${magReload.toFixed(2)} 秒</span>
        </div>
        <div class="row"><span class="lbl">距离</span>
          <div class="chiprow">${distChips}</div>
          <span class="owner">未标倍率的档位为满伤（×1.00）　${fallNote}</span>
        </div>
        <div class="explainbox">
          <div class="formula">${gun.baseDamage}${Number(gun.projectileNumPerShot) > 1 ? ` × ${gun.projectileNumPerShot}` : ''} × ${ammo.damageRate} × ${shot.multi.toFixed(3)} × ${shot.fall.rate.toFixed(3)}${ammo.projectileNum !== 1 ? ` × ${ammo.projectileNum}` : ''}</div>
          <div class="owner">基础${Number(gun.projectileNumPerShot) > 1 ? ' × 弹丸数' : ''} × 弹药伤害倍率 × 穿透/装甲 × 距离衰减${ammo.projectileNum !== 1 ? ' × 弹药弹丸系数' : ''}</div>
        </div>
      </div>
      <div class="simout" id="solSimOut">${solSimRightHtml(gun, ammo, vehicle)}</div>
    </div>`;

  document.getElementById('solSimGun').addEventListener('change', (e) => {
    state.solGun = e.target.value;
    state.solAmmo = '';
    state.solMag = '';
    renderTable();
  });
  document.getElementById('solSimMag').addEventListener('change', (e) => {
    state.solMag = e.target.value;
    renderTable();
  });
  document.getElementById('solSimAmmo').addEventListener('change', (e) => {
    state.solAmmo = e.target.value;
    renderTable();
  });
  area.querySelectorAll('.chip[data-dist]').forEach((chip) => {
    chip.addEventListener('click', () => {
      state.solDistance = Number(chip.dataset.dist);
      renderTable();
    });
  });
}

function renderSolTable(area) {
  const data = state.data;
  const vehicle = state.vehicle;
  const categories = [...new Set(data.guns.map((g) => g.category).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'zh-CN'));
  if (state.solGunCategory && !categories.includes(state.solGunCategory)) state.solGunCategory = '';
  // 一张榜：只按枪械原始伤害算「几发打掉」，不掺弹种
  const factor = Number(vehicle.gunFactor) || 0;
  const ranked = data.guns.filter((g) => !state.solGunCategory || g.category === state.solGunCategory)
    .map((g) => {
    const pellets = Number(g.projectileNumPerShot) || 1;
    const per = (g.baseDamage || 0) * pellets * factor;
    if (per <= 0) return null;
    const btk = Math.ceil(vehicle.hp / per);
    const rpm = solRpm(g);
    // 总览只给理论 TTK：(击毁发数 − 1) × 射击间隔（第一发不占冷却），不含换弹
    const ttk = g.fireInterval ? Math.max(0, btk - 1) * g.fireInterval : null;
    return { g, per, btk, rpm, ttk };
  }).filter(Boolean)
    .sort((a, b) => a.btk - b.btk || (b.rpm || 0) - (a.rpm || 0));

  const body = ranked.map((r, i) => `<tr class="clickable" data-gun="${r.g.name}"
      title="点这一行 → 带这把枪进命中模拟">
    <td class="num">${i + 1}</td>
    <td>${r.g.name}</td>
    <td>${r.g.category}</td>
    <td class="num">${r.g.baseDamage}${Number(r.g.projectileNumPerShot) > 1 ? ` ×${r.g.projectileNumPerShot}` : ''}</td>
    <td class="num primary">${r.per.toFixed(1)}</td>
    <td class="num primary">${r.btk}</td>
    <td class="num">${r.rpm ?? '—'}</td>
    <td class="num">${r.ttk != null ? r.ttk.toFixed(2) : '—'}</td>
  </tr>`).join('');

  area.innerHTML = `
    <div class="explainbox">
      <div class="formula">发数榜：击毁「${vehicle.name}」需要几发，从少到多</div>
      <div class="owner">只算枪械原始伤害 × 弹丸数 × 该载具的枪械系数，不掺弹种；
      霰弹枪的「×8」就是每发 8 颗弹丸。发数 = 向上取整（耐久 ÷ 单发）。
      理论 TTK = (击毁发数 − 1) × 射击间隔（<b>第一发不占冷却</b>），<b>不含换弹</b>；含换弹的 TTK 看「命中模拟」。</div>
    </div>
    <div class="row"><label class="lbl" for="solGunCategory">枪械种类</label>
      <select id="solGunCategory" class="sol-select">
        <option value="">全部枪械</option>
        ${categories.map((category) => `<option value="${category}" ${state.solGunCategory === category ? 'selected' : ''}>${category}</option>`).join('')}
      </select>
    </div>
    <div class="ammo-table"><table class="damagetable">
      <thead><tr><th class="num">#</th><th>武器</th><th>类别</th><th class="num">基础伤害</th>
      <th class="num primary">单发</th><th class="num primary">击毁发数</th>
      <th class="num">射速(发/分)</th>
      <th class="num">理论TTK</th></tr></thead>
      <tbody>${body}</tbody></table></div>
    <div class="owner">${state.solGunCategory || '全部枪械'}：${ranked.length} 把；发数相同时按射速从高到低排。</div>`;

  area.querySelector('#solGunCategory').addEventListener('change', (event) => {
    state.solGunCategory = event.target.value;
    renderTable();
  });

  area.querySelectorAll('tr[data-gun]').forEach((tr) => {
    tr.addEventListener('click', () => {
      state.solGun = tr.dataset.gun;
      state.solAmmo = '';
      const tab = document.querySelector('.tab[data-tab="solSim"]');
      if (tab) tab.click();
    });
  });
}
