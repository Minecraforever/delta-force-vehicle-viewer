import * as T from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const asset = file => new URL(file, import.meta.url).href + (file.endsWith('.json') ? new URL(import.meta.url).search : '');
async function read(file) {
  const response = await fetch(asset(file));
  if (!response.ok) throw Error(file);
  return response.json();
}
async function loadRoy() {
  const loader = new T.TextureLoader();
  const [model, poses, skin, hair, lamp] = await Promise.all([
    new GLTFLoader().loadAsync(asset('M_Roy_016_Body_3P_HD_LOD1.glb')),
    read('poses.json'),
    ...['M_Roy_016_C.png','M_Roy_016_Body_Hair_C.png','Signal_lamp_001_C_HD.png']
      .map(file => loader.loadAsync(asset(file))),
  ]);
  for (const map of [skin,hair,lamp]) {
    map.flipY = false;
    map.colorSpace = T.SRGBColorSpace;
  }
  model.scene.traverse(mesh => {
    if (!mesh.isMesh) return;
    const name = mesh.material.name;
    const map = name.includes('Hair') ? hair : name.includes('lamp') ? lamp : skin;
    mesh.material = new T.MeshStandardMaterial({
      map, color: map === hair ? 0x514439 : 0xffffff, roughness: 0.85, metalness: 0, side: T.DoubleSide,
      alphaTest: map === hair ? 0.45 : 0, emissiveMap: map, emissive: 0x393939,
    });
    mesh.frustumCulled = false;
  });
  return { template: model.scene, poses };
}

// Share geometry and textures, but each occupant needs its own bone hierarchy.
function occupant({template, poses}, seat) {
  const root = template.clone(true);
  const copies = new Map();
  function pair(src, dst) {
    copies.set(src,dst);
    src.children.forEach((child,i) => pair(child,dst.children[i]));
  }
  pair(template,root);
  for (const [src,dst] of copies) {
    if (src.isSkinnedMesh) {
      const skeleton = src.skeleton;
      dst.bind(new T.Skeleton(skeleton.bones.map(b => copies.get(b)),skeleton.boneInverses),src.bindMatrix);
    }
    if (!src.isBone) continue;
    const track = poses[seat.pose][src.name];
    if (!track) continue;
    const [x,y,z,w,i,j,k] = track;
    dst.position.set(x/100,z/100,-y/100);
    dst.quaternion.set(i,k,-j,w).normalize();
  }
  const [x,y,z] = seat.xyz;
  root.position.set(x/100,z/100,y/100);
  root.rotation.y = T.MathUtils.degToRad(90-seat.yaw);
  return root;
}

export function createCrew(scene, focus, reset) {
  const panel = document.querySelector('#crew');
  const overlay = new T.Scene();
  overlay.add(new T.HemisphereLight(0xffffff,0xb9c8df,2.1));
  const key = new T.DirectionalLight(0xffffff,2.4);
  key.position.set(4,6,3);
  overlay.add(key);
  const group = new T.Group();
  let config, assets, current, revision = 0, enabled = new URLSearchParams(location.search).get("crew") === "1", xray = true, selected = -1;
  let focused = false;
  function clear() {
    group.removeFromParent();
    group.traverse(o => o.skeleton?.dispose());
    group.clear();
  }
  function update() {
    (xray ? overlay : scene).add(group);
    group.children.forEach((o,i) => o.visible = selected < 0 || i === selected);
    panel.querySelectorAll('[data-seat]').forEach(b => b.setAttribute('aria-pressed', +b.dataset.seat === selected));
    const seats = current.seats;
    const row = seats[selected];
    const note = panel.querySelector('small');
    const shown = row ? [row] : seats;
    const lines = [current.note || (row ? (row.borrow ? '借用动作' : '同车型动作') : '第三人称待机姿势')];
    if (row?.borrow) {
      const source = {WheeledTank:'FSV 轮式突击炮',LSOV:'轻型战术车',MotorBoat:'摩托艇',Player:'黑鹰'};
      lines.push(source[row.pose.split('_')[0]]);
    }
    if (!row && seats.some(s=>s.borrow)) lines.push('含借用动作');
    if (shown.some(s=>s.hidden)) lines.push('含游戏中隐藏的乘员');
    if (shown.some((s,i)=>shown.slice(i+1).some(t=>Math.hypot(...t.xyz.map((v,k)=>v-s.xyz[k]))<30))) lines.push('座位挂点重叠，建议单座查看');
    lines.push('挂点与姿势为预览，未实机校准');
    note.textContent = lines.join(' · ');
    note.title = current.bp + '\n' + shown.map(s=>s.key+' / '+s.pose).join('\n');
  }
  async function select(vehicle, initialSeat = -1) {
    const ticket = ++revision;
    clear();
    focused = false;
    selected = -1;
    panel.hidden = true;
    try {
      config ??= read('seats.json').catch(e=>{config=null;throw e;});
      const data = await config;
      if (ticket !== revision) return;
      current = data[vehicle.id];
      if (!current) return;
      const fixed = current.seats[0]?.role === 'Operate';
      panel.hidden = false;
      panel.innerHTML = '<label><input type="checkbox"> 蜂医 · '+(fixed?'操作员预览':'乘员预览')+'</label><span>'+(fixed?'1 个操作位':current.seats.length+' 座')+'</span><div></div>';
      const toggle = panel.querySelector('input');
      const body = panel.querySelector('div');
      toggle.checked = enabled;
      toggle.onchange = () => {
        enabled = toggle.checked;
        if (focused || fixed) reset();
        select(vehicle);
      };
      const rows = current.seats.map((s,i) => {
        const role = s.role==='Drive' ? '驾驶' : current.bp==='BlackHawk_V2' && i<2 ? '机枪' : '乘员';
        const name = fixed ? '操作员' : (s.order+1)+' '+role;
        const damage = s.ignoreDamage == null ? '未知' : s.ignoreDamage ? '否' : '是';
        const visible = fixed || s.hidden == null ? '未知' : s.hidden ? '隐藏' : '显示';
        return `<tr><th scope="row"><button data-seat="${i}" title="${s.key} · ${s.pose}">${name}</button></th>
          <td class="${damage==='是'?'exposed':''}">${damage}</td><td>${visible}</td></tr>`;
      }).join('');
      body.innerHTML = `<table aria-label="座位属性"><thead><tr><th>座位</th><th>可受伤</th><th>第三人称</th></tr></thead>
        <tbody>${rows}</tbody></table>
        <div class="seatHint">${fixed?'操作位缺少座位属性配置。':'按座位配置显示，特殊技能伤害待实测。'}</div>
        <nav><button data-seat="-1">${fixed?'全景':'全员'}</button><label><input type="checkbox"> ${fixed?'操作员':'乘员'}透视</label></nav><small></small>`;
      body.querySelectorAll('tbody tr').forEach(tr => {
        tr.onclick = e => { if (!e.target.closest('button')) tr.querySelector('button').click(); };
      });
      if (!enabled) {
        body.querySelector('nav').hidden = true;
        body.querySelectorAll('tbody button').forEach(b => b.onclick = () => {
          enabled = true;
          select(vehicle, +b.dataset.seat);
        });
        return;
      }
      body.querySelector('small').textContent = '正在加载蜂医模型…';
      body.querySelectorAll('button,input').forEach(el => el.disabled = true);
      assets ??= loadRoy().catch(e=>{assets=null;throw e;});
      const roy = await assets;
      if (ticket !== revision) return;
      current.seats.forEach(s=>group.add(occupant(roy,s)));
      body.querySelectorAll('button,input').forEach(el => el.disabled = false);
      const through = body.querySelector('input');
      through.checked = xray;
      through.onchange = () => { xray = through.checked; update(); };
      body.querySelectorAll('button').forEach(button => button.onclick = () => {
        selected = +button.dataset.seat;
        update();
        focused = selected >= 0;
        if (!focused) return reset();
        const actor = group.children[selected];
        const hips = actor.getObjectByName('Hips') || actor;
        focus(hips.getWorldPosition(new T.Vector3()).add(new T.Vector3(0,0.17,0)));
      });
      update();
      if (fixed) reset();
      if (initialSeat >= 0) body.querySelector(`[data-seat="${initialSeat}"]`).click();
    } catch (error) {
      if (ticket !== revision) return;
      clear();
      panel.hidden = false;
      panel.innerHTML = '<button>乘员加载失败，点击重试</button>';
      panel.querySelector('button').onclick = () => select(vehicle);
      console.error(error);
    }
  }
  return {select, includeOperator(box) {
    if (!enabled || current?.seats[0]?.role !== 'Operate') return;
    const actor = group.children[0];
    if (!actor) return;
    actor.updateMatrixWorld(true);
    const point = new T.Vector3();
    actor.traverse(node => {
      if (!node.isBone || !/^(Head|Hips|LeftFoot|RightFoot|LeftHand|RightHand)$/.test(node.name)) return;
      point.setFromMatrixPosition(node.matrixWorld);
      box.expandByPoint(point.clone().addScalar(0.23));
      box.expandByPoint(point.clone().subScalar(0.23));
    });
  }, draw(renderer,camera) {
    if (group.parent !== overlay) return;
    const auto = renderer.autoClear;
    renderer.autoClear = false;
    renderer.clearDepth();
    renderer.render(overlay,camera);
    renderer.autoClear = auto;
  }};
}
