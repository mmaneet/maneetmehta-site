// The 3D body: one mesh per muscle group in body.glb (credits in body.LICENSE.md).
// lifts.js decides what every muscle means; this file only draws it, turns it and reports hovers and taps.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';

// Where to stand to see each muscle, in degrees around the body. 0 is the front.
const VIEW = {
  chest: 15, 'front delts': 35, 'side delts': 75, 'rear delts': 145, traps: 165, 'upper back': 170, lats: 145, 'lower back': 180, biceps: 25, triceps: 140, forearms: 30,
  abs: 0, obliques: 50, serratus: 65, glutes: 155, quads: 20, hamstrings: 165, adductors: 5, calves: 160, shins: 30,
};
const HEIGHT = 0.87, FAR = 4.6;
const still = matchMedia('(prefers-reduced-motion: reduce)');
const holder = document.getElementById('body');
const parts = {}, middle = {};
let renderer, scene, camera, controls, look = {}, flight, dirty = true, onScreen = true, touched = still.matches;

const color = name => new THREE.Color(getComputedStyle(document.documentElement).getPropertyValue(name).trim());
const place = (degrees, height, distance) => new THREE.Vector3(Math.sin(degrees * Math.PI / 180) * distance, height + distance * 0.05, Math.cos(degrees * Math.PI / 180) * distance);

function fly(degrees, height = HEIGHT, distance = FAR) {
  const from = new THREE.Spherical().setFromVector3(camera.position.clone().sub(controls.target));
  const to = new THREE.Spherical().setFromVector3(place(degrees, 0, distance));
  // Turn whichever way is shorter.
  to.theta = from.theta + Math.atan2(Math.sin(to.theta - from.theta), Math.cos(to.theta - from.theta));
  flight = { from, to, fromY: controls.target.y, toY: height, start: performance.now(), length: still.matches ? 1 : 900 };
}

// levels: {muscle: 0-5}, focus: the muscles to light up, {muscle: share}, or null for all of them.
function paint(levels, focus) {
  const skin = color('--skin'), glow = color('--glow');
  for (const [name, mesh] of Object.entries(parts)) {
    const level = levels[name] ?? 5, lit = !focus || focus[name];
    const base = name === 'skin' || name === 'rest' ? skin : name === 'tendon' ? color('--tendon') : color(`--l${level}`);
    look[name] = { color: lit || name === 'skin' || name === 'rest' ? base.clone() : base.clone().lerp(skin, name === 'tendon' ? 0.6 : 0.82), glow: focus?.[name] ? 0.16 * focus[name] : 0, hot: level === 0 && lit };
    mesh.material.emissive.copy(level === 0 && !focus ? color('--l0') : glow);
  }
  dirty = true;
}

// A small picture of the body with some muscles lit, for the cards.
function thumbnail(works) {
  const main = Object.keys(works).sort((a, b) => works[b] - works[a]).filter(m => middle[m]), size = renderer.getSize(new THREE.Vector2()), ratio = renderer.getPixelRatio();
  const was = Object.values(parts).map(m => [m.material, m.material.color.clone(), m.material.emissiveIntensity]);
  for (const [name, mesh] of Object.entries(parts)) {
    mesh.material.emissiveIntensity = 0;
    mesh.material.color.copy(works[name] ? color('--accent').lerp(color('--l5'), works[name] >= 1 ? 0 : 0.6) : color(name === 'tendon' ? '--l5' : '--skin'));
  }
  const { position, quaternion, fov, aspect } = camera.clone(), y = main.length ? Math.max(0.5, Math.min(1.32, middle[main[0]].y)) : HEIGHT;
  Object.assign(camera, { fov: 24, aspect: 1 }).updateProjectionMatrix();
  camera.position.copy(place(VIEW[main[0]] ?? 0, y, main.length ? 2.1 : FAR));
  camera.lookAt(0, y, 0);
  renderer.setPixelRatio(1);
  renderer.setSize(224, 224, false);
  renderer.render(scene, camera);
  const canvas = Object.assign(document.createElement('canvas'), { width: 224, height: 224, className: 'thumb' });
  canvas.getContext('2d').drawImage(renderer.domElement, 0, 0);
  for (const [material, c, e] of was) { material.color.copy(c); material.emissiveIntensity = e }
  camera.position.copy(position);
  camera.quaternion.copy(quaternion);
  Object.assign(camera, { fov, aspect }).updateProjectionMatrix();
  renderer.setPixelRatio(ratio);
  renderer.setSize(size.x, size.y, false);
  dirty = true;
  return canvas;
}

function frame(now) {
  requestAnimationFrame(frame);
  if (!onScreen) return;
  if (flight) {
    const t = Math.min(1, (now - flight.start) / flight.length), k = t < 0 ? 0 : 1 - (1 - t) ** 3, mix = THREE.MathUtils.lerp;
    controls.target.y = mix(flight.fromY, flight.toY, k);
    camera.position.setFromSpherical(new THREE.Spherical(mix(flight.from.radius, flight.to.radius, k), mix(flight.from.phi, flight.to.phi, k), mix(flight.from.theta, flight.to.theta, k))).add(controls.target);
    if (t === 1) flight = null;
    dirty = true;
  }
  controls.autoRotate = !touched && !flight;
  if (controls.update()) dirty = true;
  const beat = still.matches ? 0.5 : 0.5 + 0.5 * Math.sin(now / 420);
  for (const [name, mesh] of Object.entries(parts)) {
    const want = look[name];
    if (!want) continue;
    const c = mesh.material.color, glow = want.glow + (want.hot ? 0.12 + 0.4 * beat : 0);
    if (Math.abs(c.r - want.color.r) + Math.abs(c.g - want.color.g) + Math.abs(c.b - want.color.b) > 0.002) { c.lerp(want.color, still.matches ? 1 : 0.16); dirty = true }
    if (Math.abs(mesh.material.emissiveIntensity - glow) > 0.004) { mesh.material.emissiveIntensity += (glow - mesh.material.emissiveIntensity) * (still.matches ? 1 : 0.2); dirty = true }
  }
  if (dirty) { renderer.render(scene, camera); dirty = false }
}

function resize() {
  const { clientWidth: w, clientHeight: h } = holder;
  if (!w || !h) return;
  camera.aspect = w / h;
  // Keep the whole body, hands included, in a narrow frame.
  camera.fov = 2 * Math.atan(Math.max(0.205, 0.088 / camera.aspect)) * 180 / Math.PI;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h, false);
  dirty = true;
}

const ray = new THREE.Raycaster();
function muscleAt(e) {
  const box = renderer.domElement.getBoundingClientRect();
  ray.setFromCamera(new THREE.Vector2((e.clientX - box.left) / box.width * 2 - 1, 1 - (e.clientY - box.top) / box.height * 2), camera);
  // Tendons are thin and sit on top of muscle, so look through them.
  const hit = ray.intersectObjects(Object.values(parts).filter(m => m.name !== 'tendon'), false)[0];
  return hit && VIEW[hit.object.name] !== undefined ? hit.object.name : null;
}

// events: {hover(muscle, event), tap(muscle)}
async function start(events) {
  renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(2, devicePixelRatio));
  const model = (await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).loadAsync('/health/body.glb')).scene;
  scene = new THREE.Scene();
  scene.add(model);
  model.updateMatrixWorld(true);
  model.traverse(mesh => {
    if (!mesh.isMesh) return;
    mesh.name = mesh.name.replaceAll('_', ' ');
    mesh.material = new THREE.MeshStandardMaterial({ roughness: 0.55, side: THREE.DoubleSide, emissiveIntensity: 0 });
    parts[mesh.name] = mesh;
    middle[mesh.name] = new THREE.Box3().setFromObject(mesh).getCenter(new THREE.Vector3());
  });
  camera = new THREE.PerspectiveCamera(24, 1, 0.1, 30);
  camera.position.copy(place(-25, HEIGHT, FAR));
  // The lights travel with the camera, so every side you turn to is lit the same way.
  scene.add(new THREE.HemisphereLight('#ffffff', '#6a6a72', 1.25), camera);
  for (const [x, y, z, power] of [[-1.8, 2, 0.6, 1.7], [2.4, 0.4, -2, 0.7]]) {
    const light = new THREE.DirectionalLight('#ffffff', power);
    light.position.set(x, y, z);
    light.target.position.set(0, 0, -FAR);
    camera.add(light, light.target);
  }
  const canvas = renderer.domElement;
  canvas.setAttribute('role', 'img');
  canvas.ariaLabel = 'A 3D body colored by how sore each muscle should be. The list beside it says the same in words.';
  holder.replaceChildren(canvas);
  controls = new OrbitControls(camera, canvas);
  Object.assign(controls, { enablePan: false, enableDamping: true, minDistance: 1.4, maxDistance: 6, minPolarAngle: 0.7, maxPolarAngle: 2, autoRotateSpeed: 1.1 });
  controls.target.set(0, HEIGHT, 0);
  // Sideways drags turn the body; up and down still scrolls the page, and the wheel only zooms with ctrl or a pinch.
  canvas.style.touchAction = 'pan-y';
  holder.addEventListener('wheel', e => { if (!e.ctrlKey && !e.metaKey) e.stopPropagation() }, { capture: true });
  controls.addEventListener('start', () => { touched = true; flight = null });

  let down, queued;
  canvas.addEventListener('pointerdown', e => { down = [e.clientX, e.clientY] });
  canvas.addEventListener('pointerup', e => { if (down && Math.hypot(e.clientX - down[0], e.clientY - down[1]) < 6) events.tap(muscleAt(e)); down = null });
  canvas.addEventListener('pointercancel', () => { down = null });
  canvas.addEventListener('pointermove', e => {
    if (e.pointerType !== 'mouse' || down || queued) return;
    touched = true;
    queued = requestAnimationFrame(() => { queued = 0; const m = muscleAt(e); canvas.style.cursor = m ? 'pointer' : 'grab'; events.hover(m, e) });
  });
  canvas.addEventListener('pointerleave', () => { cancelAnimationFrame(queued); queued = 0; events.hover(null) });
  new ResizeObserver(resize).observe(holder);
  new IntersectionObserver(([e]) => { onScreen = e.isIntersecting }).observe(holder);
  resize();
  requestAnimationFrame(frame);
}

window.body3d = {
  start, paint, thumbnail,
  turn: degrees => { touched = true; fly(degrees) },
  // Fly to the middle of some muscles, or back out to the whole body.
  visit(muscles) {
    muscles = muscles.filter(m => middle[m]);
    if (!muscles.length) return fly(Math.atan2(camera.position.x, camera.position.z) * 180 / Math.PI);
    touched = true;
    const y = muscles.reduce((t, m) => t + middle[m].y, 0) / muscles.length;
    fly(VIEW[muscles[0]], HEIGHT + (y - HEIGHT) * 0.75, 3);
  },
};
window.dispatchEvent(new Event('body3d'));
