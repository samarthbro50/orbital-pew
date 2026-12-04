import * as THREE from "/vendor/three.module.js";

const $ = (id) => document.getElementById(id);
const canvas = $("game");
const lobby = $("lobby");
const hud = $("gameHud");
const zoneNames = { city: "Boardwalk", diner: "Cove Diner", hotel: "Palm Key · Room 204", fuel: "Comet Fuel Stop" };
const zoneCodes = ["city", "diner", "hotel", "fuel"];
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const distance2 = (ax, az, bx, bz) => Math.hypot(ax - bx, az - bz);

let renderer;
let scene;
let camera;
let socket;
let started = false;
let joined = false;
let playerId = null;
let myName = "Wanderer";
let roomCode = "COAST";
let currentZone = "city";
let player = { x: 0, z: 0, yaw: 0, action: "idle", energy: 82, moments: 0 };
let localAvatar;
let cameraYaw = 0;
let cameraDistance = 10.5;
let pointerDown = false;
let pointerX = 0;
let pointerMoved = false;
let lastPointerTime = 0;
let jumpHeight = 0;
let jumpVelocity = 0;
let actionUntil = 0;
let lastNetSend = 0;
let lastMapDraw = 0;
let lastStatsDraw = 0;
let lastClosestId = "";
let toastTimer;
let fpsFrames = 0;
let fpsStart = performance.now();
let fpsAverage = 60;
let lastQualityAdjust = fpsStart;
let renderScale = Math.min(devicePixelRatio || 1, innerWidth < 700 ? 1.15 : 1.45);
let timeNow = 0;
const keys = new Set();
const touchMoves = new Set();
const remotes = new Map();
const npcs = [];
const targets = [];
const solidRects = [];
const sharedMaterials = new Map();
const worldGroups = Object.fromEntries(zoneCodes.map((zone) => [zone, new THREE.Group()]));
const colors = {
  sky: 0x9ac6c4,
  grass: 0x779b79,
  sand: 0xe6c994,
  road: 0x5b6e6b,
  sidewalk: 0xbebd9d,
  leaf: 0x4c8064,
  ocean: 0x418b8a,
  light: 0xf6d99d
};

function material(color, extra = {}) {
  const key = `${color}:${JSON.stringify(extra)}`;
  let shared = sharedMaterials.get(key);
  if (!shared) {
    shared = new THREE.MeshStandardMaterial({ color, roughness: 0.88, ...extra });
    sharedMaterials.set(key, shared);
  }
  return shared;
}

function box(group, x, y, z, width, height, depth, color, extra = {}) {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(width, height, depth), material(color, extra));
  mesh.position.set(x, y, z);
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.userData.staticGeometry = true;
  group.add(mesh);
  return mesh;
}

function ground(group, x, y, z, width, depth, color, extra = {}) {
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(width, depth), material(color, extra));
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.set(x, y, z);
  mesh.userData.staticGeometry = true;
  group.add(mesh);
  return mesh;
}

// Collapse the many small, fixed town meshes into a few material batches.
// This keeps the hand-built shapes while cutting WebGL draw calls sharply.
function mergeStaticMeshes(group) {
  const batches = new Map();
  for (const mesh of [...group.children]) {
    if (!mesh.isMesh || !mesh.userData.staticGeometry || Array.isArray(mesh.material)) continue;
    const material = mesh.material;
    if (!batches.has(material)) batches.set(material, []);
    batches.get(material).push(mesh);
  }
  for (const [material, meshes] of batches) {
    if (meshes.length < 2) continue;
    const positions = [];
    const normals = [];
    const uvs = [];
    for (const mesh of meshes) {
      mesh.updateMatrix();
      const geometry = mesh.geometry;
      const position = geometry.getAttribute("position");
      const normal = geometry.getAttribute("normal");
      const uv = geometry.getAttribute("uv");
      const index = geometry.index;
      const normalMatrix = new THREE.Matrix3().getNormalMatrix(mesh.matrix);
      const vertex = new THREE.Vector3();
      const normalValue = new THREE.Vector3();
      const count = index ? index.count : position.count;
      for (let i = 0; i < count; i++) {
        const vertexIndex = index ? index.getX(i) : i;
        vertex.fromBufferAttribute(position, vertexIndex).applyMatrix4(mesh.matrix);
        positions.push(vertex.x, vertex.y, vertex.z);
        if (normal) {
          normalValue.fromBufferAttribute(normal, vertexIndex).applyMatrix3(normalMatrix).normalize();
          normals.push(normalValue.x, normalValue.y, normalValue.z);
        }
        if (uv) uvs.push(uv.getX(vertexIndex), uv.getY(vertexIndex));
      }
      group.remove(mesh);
      geometry.dispose();
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    if (normals.length) geometry.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
    if (uvs.length) geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
    geometry.computeBoundingSphere();
    const merged = new THREE.Mesh(geometry, material);
    merged.castShadow = false;
    merged.receiveShadow = false;
    merged.matrixAutoUpdate = false;
    merged.updateMatrix();
    group.add(merged);
  }
}

function makeSign(group, x, y, z, label, tint = "#274a48") {
  const c = document.createElement("canvas");
  c.width = 512;
  c.height = 128;
  const ctx = c.getContext("2d");
  ctx.fillStyle = tint;
  ctx.beginPath();
  ctx.roundRect(5, 5, 502, 118, 18);
  ctx.fill();
  ctx.strokeStyle = "rgba(250,229,186,.56)";
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.fillStyle = "#fff2d5";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = "700 37px Georgia, serif";
  ctx.fillText(label.toUpperCase(), 256, 62, 465);
  const texture = new THREE.CanvasTexture(c);
  texture.colorSpace = THREE.SRGBColorSpace;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(7.2, 1.8), new THREE.MeshBasicMaterial({ map: texture, transparent: true, side: THREE.DoubleSide }));
  mesh.position.set(x, y, z);
  group.add(mesh);
  return mesh;
}

function seedRand(seed) {
  let value = seed >>> 0;
  return () => {
    value = (value * 1664525 + 1013904223) >>> 0;
    return value / 4294967296;
  };
}

function createBuilding(group, spec, rng) {
  const { x, z, w = 16, d = 16, h = 10 + rng() * 10, name, color = [0xd7b991, 0xe0c9a3, 0xc9a98a, 0xb9c6af][Math.floor(rng() * 4)] } = spec;
  box(group, x, h / 2 + 0.3, z, w, h, d, color);
  box(group, x, h + 0.63, z, w + 0.45, 0.68, d + 0.45, 0x546f67);
  box(group, x, 0.35, z, w + 0.8, 0.7, d + 0.8, 0xd0b48b);
  const windowColors = [0x98c5bd, 0x80aaa6, 0xe5d09f];
  const cols = Math.max(2, Math.floor(w / 4.3));
  const rows = Math.max(1, Math.floor((h - 3) / 3.6));
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const wx = x - w / 2 + (col + 0.5) * (w / cols);
      const wy = 2.1 + row * 3.45;
      const wc = windowColors[Math.floor(rng() * windowColors.length)];
      box(group, wx, wy, z + d / 2 + 0.035, 1.45, 1.75, 0.08, wc, { emissive: wc, emissiveIntensity: 0.1, roughness: 0.4 });
      box(group, wx, wy, z - d / 2 - 0.035, 1.45, 1.75, 0.08, wc, { emissive: wc, emissiveIntensity: 0.1, roughness: 0.4 });
    }
  }
  if (name) makeSign(group, x, Math.min(h - 0.4, 7.6), z + d / 2 + 0.07, name);
  solidRects.push({ x1: x - w / 2 - 1, x2: x + w / 2 + 1, z1: z - d / 2 - 1, z2: z + d / 2 + 1 });
}

function addPalm(group, x, z, scale = 1, tilt = 0) {
  const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.21 * scale, 0.38 * scale, 4.3 * scale, 7), material(0x896946));
  trunk.position.set(x, 2.1 * scale, z);
  trunk.rotation.z = tilt;
  trunk.userData.staticGeometry = true;
  group.add(trunk);
  const top = new THREE.Vector3(x + Math.sin(tilt) * 1.8 * scale, 4.1 * scale, z);
  for (let i = 0; i < 6; i++) {
    const frond = new THREE.Mesh(new THREE.ConeGeometry(1.2 * scale, 0.34 * scale, 5), material(i % 2 ? 0x448361 : 0x5b9972));
    frond.position.set(top.x + Math.cos(i * Math.PI / 3) * 0.8 * scale, top.y - 0.1 * scale, top.z + Math.sin(i * Math.PI / 3) * 0.75 * scale);
    frond.rotation.z = Math.cos(i * Math.PI / 3) * 0.48;
    frond.rotation.x = Math.sin(i * Math.PI / 3) * 0.42;
    frond.rotation.y = i * Math.PI / 3;
    frond.userData.staticGeometry = true;
    group.add(frond);
  }
}

function createAvatar(color = "#edbd84", named = false) {
  const group = new THREE.Group();
  const outfit = material(color);
  const dark = material(0x344a47);
  const skin = material(0xd9a978);
  const hair = material(named ? 0x344139 : 0x443834);
  const body = new THREE.Mesh(new THREE.CylinderGeometry(0.34, 0.42, 0.88, 7), outfit);
  body.position.y = 1.24;
  group.add(body);
  const shoulders = new THREE.Mesh(new THREE.SphereGeometry(0.39, 8, 6), outfit);
  shoulders.position.set(0, 1.58, 0);
  shoulders.scale.set(1, 0.52, 0.8);
  group.add(shoulders);
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.32, 10, 8), skin);
  head.position.set(0, 2.0, 0.02);
  group.add(head);
  const hairCap = new THREE.Mesh(new THREE.SphereGeometry(0.325, 9, 6, 0, Math.PI * 2, 0, Math.PI * 0.49), hair);
  hairCap.position.set(0, 2.05, -0.01);
  group.add(hairCap);
  for (const side of [-1, 1]) {
    const eye = new THREE.Mesh(new THREE.SphereGeometry(0.035, 5, 4), dark);
    eye.position.set(side * 0.115, 2.04, 0.301);
    group.add(eye);
    const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.14, 0.72, 6), outfit);
    arm.position.set(side * 0.45, 1.25, 0.02);
    arm.rotation.z = side * -0.17;
    group.add(arm);
    const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.17, 0.67, 6), dark);
    leg.position.set(side * 0.18, 0.43, 0);
    group.add(leg);
  }
  const shadow = new THREE.Mesh(new THREE.CircleGeometry(0.52, 14), new THREE.MeshBasicMaterial({ color: 0x284945, transparent: true, opacity: 0.18, depthWrite: false }));
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = 0.035;
  group.add(shadow);
  group.userData.body = body;
  group.userData.head = head;
  group.userData.shadow = shadow;
  return group;
}

function addNpc({ name, role, zone, x, z, color = "#d4b783", line, route = 0, interact = true }) {
  const root = createAvatar(color, true);
  root.position.set(x, 0, z);
  worldGroups[zone].add(root);
  const npc = {
    id: `npc-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
    name,
    role,
    zone,
    x,
    z,
    root,
    line,
    route,
    interact,
    yaw: 0,
    phase: Math.random() * Math.PI * 2
  };
  npcs.push(npc);
  return npc;
}

function addTarget(spec) {
  targets.push({ radius: 2.5, ...spec });
}

function createCity() {
  const group = worldGroups.city;
  ground(group, 0, -0.2, 0, 220, 148, colors.grass);
  ground(group, 0, -0.08, 64, 190, 39, colors.sand);
  const ocean = ground(group, 0, -0.12, 112, 230, 66, colors.ocean, { metalness: 0.16, roughness: 0.37 });
  ocean.material.color.setHex(0x3e8889);
  for (let i = 0; i < 15; i++) {
    const foam = new THREE.Mesh(new THREE.PlaneGeometry(4 + (i % 3) * 2, 0.17), new THREE.MeshBasicMaterial({ color: 0xd4ddbe, transparent: true, opacity: 0.37 }));
    foam.rotation.x = -Math.PI / 2;
    foam.position.set(-90 + i * 12, 0.02, 83 + (i % 4) * 5);
    foam.userData.phase = i * 0.63;
    group.add(foam);
  }
  for (const z of [-52, -26, 0, 26, 52]) {
    box(group, 0, -0.035, z, 202, 0.11, 7.5, colors.road);
    for (let x = -93; x < 95; x += 12) box(group, x, 0.03, z, 4.6, 0.018, 0.15, 0xe5d6a7);
  }
  for (const x of [-78, -52, -26, 0, 26, 52, 78]) {
    box(group, x, -0.03, -1, 7, 0.12, 116, colors.road);
    for (let z = -54; z < 53; z += 12) box(group, x, 0.03, z, 0.15, 0.018, 4.2, 0xe5d6a7);
  }
  for (const z of [-56, -30, -4, 22, 48]) {
    box(group, 0, 0.01, z - 5, 196, 0.16, 1.4, colors.sidewalk);
    box(group, 0, 0.01, z + 5, 196, 0.16, 1.4, colors.sidewalk);
  }

  const specials = [
    { x: -39, z: -39, w: 17, d: 16, h: 10, name: "Cove Diner", color: 0xe0b987, zone: "diner", doorX: -39, doorZ: -29 },
    { x: 39, z: -13, w: 17, d: 17, h: 21, name: "Palm Key Hotel", color: 0xd7c2a1, zone: "hotel", doorX: 39, doorZ: -3 },
    { x: 39, z: 39, w: 17, d: 16, h: 8, name: "Comet Fuel", color: 0xc5c29e, zone: "fuel", doorX: 39, doorZ: 49 }
  ];
  const rng = seedRand(87219);
  const specialCoords = new Set(specials.map((s) => `${s.x},${s.z}`));
  for (const z of [-39, -13, 13, 39]) {
    for (const x of [-65, -39, -13, 13, 39, 65]) {
      if (specialCoords.has(`${x},${z}`)) continue;
      createBuilding(group, { x, z, w: 15 + rng() * 2, d: 15 + rng() * 2, h: 9 + rng() * 13, color: [0xd7b991, 0xe0c9a3, 0xc9a98a, 0xb9c6af, 0xb7c9c0][Math.floor(rng() * 5)] }, rng);
    }
  }
  for (const spec of specials) {
    createBuilding(group, spec, rng);
    const door = new THREE.Mesh(new THREE.TorusGeometry(1.05, 0.11, 5, 16, Math.PI), new THREE.MeshBasicMaterial({ color: 0xf4d69a }));
    door.rotation.z = Math.PI;
    door.position.set(spec.doorX, 1.5, spec.doorZ);
    group.add(door);
    box(group, spec.doorX, 1.1, spec.doorZ + 0.1, 1.6, 2.15, 0.13, 0x48635c);
    addTarget({ id: `door-${spec.zone}`, zone: "city", kind: "door", x: spec.doorX, z: spec.doorZ + 1.3, radius: 4.5, label: "GO INSIDE", detail: spec.name, destination: spec.zone, actionText: `You step into ${spec.name}.`, action: "enter" });
  }

  // The gas stop has visible pumps outside the shop.
  for (let i = 0; i < 3; i++) {
    const px = 31 + i * 7;
    box(group, px, 0.8, 52, 1.1, 1.5, 1.0, 0xe8e0c5);
    box(group, px, 1.63, 52, 1.15, 0.23, 1.04, i === 1 ? 0xe78468 : 0x6c9c81);
    box(group, px - 0.42, 0.95, 52.49, 0.1, 0.68, 0.1, 0x38514b);
  }
  box(group, 39, 0.45, 56, 24, 0.4, 2.0, 0xb8aa83);

  // Beach club deck, loungers, parasols and a tiny lookout tower.
  box(group, 0, 0.05, 51.8, 126, 0.16, 2.5, 0x9b805b);
  for (let x = -78; x <= 78; x += 14) addPalm(group, x, 56 + (x % 3) * 0.7, 0.9 + ((x + 80) % 3) * 0.08, (x % 2 ? -1 : 1) * 0.15);
  const towelColors = [0x94c6b2, 0xe29c79, 0xe8d095, 0x91a9d0];
  for (let i = 0; i < 8; i++) {
    const x = -45 + i * 13;
    const z = 68 + (i % 2) * 5;
    box(group, x, 0.04, z, 2.3, 0.07, 4.0, towelColors[i % towelColors.length]);
    const umbrella = new THREE.Mesh(new THREE.ConeGeometry(1.65, 0.6, 8, 1), material([0xe39773, 0x6ba99a, 0xd8b766][i % 3]));
    umbrella.position.set(x + 3, 1.9, z);
    umbrella.rotation.x = Math.PI;
    group.add(umbrella);
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.05, 1.8, 5), material(0x877253));
    pole.position.set(x + 3, 0.95, z);
    group.add(pole);
  }
  box(group, 68, 1.3, 68, 6, 2.5, 5, 0xb58263);
  box(group, 68, 2.75, 68, 7.2, 0.42, 6.2, 0xefd39e);
  box(group, 68, 2.5, 67, 5.2, 1.1, 3.4, 0x7faaa0);
  for (let x = -62; x <= 62; x += 25) {
    box(group, x, 4.6, 45, 0.14, 9, 0.14, 0x526356);
    const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.23, 7, 6), new THREE.MeshBasicMaterial({ color: 0xffd79e }));
    lamp.position.set(x, 9.1, 45);
    group.add(lamp);
  }

  addNpc({ name: "Mira", role: "Boardwalk guide", zone: "city", x: -1, z: 47, color: "#dfa979", line: "The water looks like glass just before sunset. The little lookout by the beach is my favorite spot.", route: 3 });
  addNpc({ name: "Nico", role: "Local musician", zone: "city", x: 17, z: 46, color: "#8fb8b3", line: "I keep a little list of songs for slow days. Today it is all warm guitar and sea air.", route: 4 });
  addNpc({ name: "Asha", role: "Regular at the diner", zone: "city", x: -51, z: -30, color: "#c3a1d9", line: "The booth by the window has the best view. Ask Jules what is fresh from the bakery.", route: 2 });
  addNpc({ name: "Theo", role: "Popsicle cart", zone: "city", x: -23, z: 47, color: "#84be9c", line: "Mango-lime is the house favorite. I have a tiny umbrella for every cup, too.", route: 2 });
  addNpc({ name: "Rafi", role: "Skateboarder", zone: "city", x: 54, z: -2, color: "#e4a66f", line: "That road is smooth enough for a gentle lap. Sunset looks different from every corner.", route: 3 });
  addNpc({ name: "Lena", role: "Beach photographer", zone: "city", x: 38, z: 67, color: "#e4b8a3", line: "Stand where the tide leaves those little ripples. The light does all the work.", route: 3 });
  addNpc({ name: "Jules", role: "Diner cook", zone: "diner", x: 1.4, z: -5.1, color: "#d39770", line: "Welcome in! The lemon cake is still warm, and there is room at the sunny table." });
  addNpc({ name: "Omar", role: "Hotel host", zone: "hotel", x: -5.5, z: -5.5, color: "#84ada3", line: "Room 204 is ready. It is quiet up here, with a view all the way to the lighthouse." });
  addNpc({ name: "Lee", role: "Fuel stop attendant", zone: "fuel", x: 1.2, z: -5.3, color: "#e0bd76", line: "Cold drinks are in the blue cooler. Take one for the walk to the pier." });
  addTarget({ id: "beach-towel", zone: "city", kind: "activity", x: 5, z: 69, radius: 4.2, label: "TAKE A BREATHER", detail: "Settle in on the sand", actionText: "You find a quiet patch of sand and let the day slow down.", action: "beach" });
  addTarget({ id: "lookout", zone: "city", kind: "lookout", x: 68, z: 67, radius: 5, label: "TAKE IN THE VIEW", detail: "The whole bay opens up here", actionText: "Salt air, warm light, and a very good view.", action: "beach" });
}

function createInteriors() {
  const diner = worldGroups.diner;
  ground(diner, 0, 0, 0, 21, 18, 0xc9a978);
  box(diner, 0, 5, -8.7, 21, 10, 0.5, 0xe1cda5);
  box(diner, -10.25, 5, 0, 0.5, 10, 18, 0xe0c89d);
  box(diner, 10.25, 5, 0, 0.5, 10, 18, 0xe0c89d);
  box(diner, 0, 0.15, -6.3, 17.5, 0.3, 2.3, 0x455f57);
  box(diner, 0, 1.3, -6.3, 17.5, 2.0, 0x936e51);
  makeSign(diner, 0, 2.35, -5.05, "Good things, slowly", "#365b53");
  for (const [x, z] of [[-5, -1.5], [0, -1.5], [5, -1.5], [-5, 3.1], [0, 3.1], [5, 3.1]]) {
    const table = new THREE.Mesh(new THREE.CylinderGeometry(1.05, 1.05, 0.18, 10), material(0xe8d4a8));
    table.position.set(x, 1.35, z); diner.add(table);
    const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.16, 1.2, 6), material(0x52645b));
    leg.position.set(x, 0.7, z); diner.add(leg);
    for (const side of [-1, 1]) {
      const seat = box(diner, x + side * 1.5, 0.7, z, 0.9, 0.35, 0.9, 0x769485);
      seat.rotation.y = side * -0.2;
    }
  }
  for (const x of [-8, 8]) {
    box(diner, x, 3.4, -8.38, 3.0, 2.0, 0.1, 0x92bdb0, { emissive: 0x456a61, emissiveIntensity: 0.15 });
    box(diner, x, 2.35, -8.27, 3.25, 0.14, 0.22, 0xe9d3a4);
  }
  box(diner, 0, 0.13, 8.2, 5, 0.26, 0.3, 0x70998b);
  addTarget({ id: "diner-exit", zone: "diner", kind: "exit", x: 0, z: 6.4, radius: 2.4, label: "HEAD BACK OUT", detail: "Return to the boardwalk", destination: "city", actionText: "Back out in the golden light.", action: "exit" });
  addTarget({ id: "diner-meal", zone: "diner", kind: "activity", x: 0, z: 1, radius: 2.0, label: "HAVE A MEAL", detail: "Take the sunny table", actionText: "A little lemon cake and a slow lunch. That hit the spot.", action: "meal" });

  const hotel = worldGroups.hotel;
  ground(hotel, 0, 0, 0, 21, 18, 0xb59a78);
  box(hotel, 0, 5, -8.7, 21, 10, 0.5, 0xcfc1a6);
  box(hotel, -10.25, 5, 0, 0.5, 10, 18, 0xcdbfa5);
  box(hotel, 10.25, 5, 0, 0.5, 10, 18, 0xcdbfa5);
  box(hotel, 0, 0.14, -8.35, 8, 0.22, 0.18, 0x6f9b8c);
  box(hotel, 0, 3.1, -8.4, 8.5, 3.5, 0x8eb8b5, { emissive: 0x446965, emissiveIntensity: 0.18 });
  box(hotel, 0, 1.3, -4.0, 6.8, 0.55, 3.0, 0x6e5748);
  box(hotel, 0, 1.78, -4.0, 6.8, 0.45, 3.0, 0xf1ddbb);
  box(hotel, -1.4, 2.12, -4.0, 1.35, 0.3, 1.0, 0xe8d6b5);
  box(hotel, 0, 1.98, -4.0, 0.13, 0.1, 3, 0xc17d5b);
  box(hotel, 5.2, 0.8, -4.0, 1.4, 1.4, 1.2, 0x53685a);
  box(hotel, -5.4, 0.8, -4.3, 1.8, 1.4, 1.6, 0x738174);
  box(hotel, -5.4, 1.55, -4.3, 2.0, 0.15, 1.7, 0xd9bd91);
  makeSign(hotel, 0, 4.9, -8.37, "Room 204 · Palm Key", "#435e5d");
  box(hotel, 0, 0.12, 8.2, 5, 0.24, 0.3, 0x70998b);
  addTarget({ id: "hotel-exit", zone: "hotel", kind: "exit", x: 0, z: 6.4, radius: 2.4, label: "HEAD BACK OUT", detail: "Return to the boardwalk", destination: "city", actionText: "The sea breeze finds you again.", action: "exit" });
  addTarget({ id: "hotel-bed", zone: "hotel", kind: "activity", x: 0, z: -3.4, radius: 2.1, label: "REST A WHILE", detail: "Room 204 is all yours", actionText: "You take a proper rest. No rush, nowhere to be.", action: "rest" });

  const fuel = worldGroups.fuel;
  ground(fuel, 0, 0, 0, 21, 18, 0xb8aa85);
  box(fuel, 0, 5, -8.7, 21, 10, 0.5, 0xd2c5a1);
  box(fuel, -10.25, 5, 0, 0.5, 10, 18, 0xc6b893);
  box(fuel, 10.25, 5, 0, 0.5, 10, 18, 0xc6b893);
  box(fuel, 0, 2.0, -5.3, 16.7, 3.1, 2.0, 0x62796c);
  box(fuel, 0, 3.72, -5.3, 17, 0.28, 2.1, 0xe4d19d);
  makeSign(fuel, 0, 3.7, -4.2, "A good place to pause", "#345d53");
  for (let i = 0; i < 3; i++) {
    const x = -5.6 + i * 5.6;
    box(fuel, x, 1.7, 1.5, 2.2, 3.0, 1.1, 0xe5dbc0);
    box(fuel, x, 2.5, 2.08, 2.0, 0.95, 0x78a2a0, { emissive: 0x2a6260, emissiveIntensity: 0.12 });
    box(fuel, x, 0.18, 1.5, 2.5, 0.2, 1.4, 0x6b6251);
  }
  box(fuel, 0, 0.12, 8.2, 5, 0.24, 0.3, 0x70998b);
  addTarget({ id: "fuel-exit", zone: "fuel", kind: "exit", x: 0, z: 6.4, radius: 2.4, label: "HEAD BACK OUT", detail: "Return to the boardwalk", destination: "city", actionText: "You step back out by the pumps.", action: "exit" });
  addTarget({ id: "fuel-drink", zone: "fuel", kind: "activity", x: 0, z: 1.3, radius: 2.2, label: "GRAB A COOL DRINK", detail: "A small stop for the road", actionText: "Cool citrus soda. A nice little reset.", action: "drink" });
}

function initScene() {
  scene = new THREE.Scene();
  scene.background = new THREE.Color(colors.sky);
  scene.fog = new THREE.Fog(colors.sky, 78, 185);
  for (const group of Object.values(worldGroups)) {
    group.visible = group === worldGroups.city;
    scene.add(group);
  }
  const sky = new THREE.HemisphereLight(0xf8e3bd, 0x557167, 2.05);
  scene.add(sky);
  const sun = new THREE.DirectionalLight(0xffdfb2, 2.3);
  sun.position.set(-40, 74, -35);
  scene.add(sun);
  const fill = new THREE.DirectionalLight(0x9bd5d0, 0.55);
  fill.position.set(47, 22, 53);
  scene.add(fill);
  createCity();
  createInteriors();
  for (const group of Object.values(worldGroups)) mergeStaticMeshes(group);
  localAvatar = createAvatar("#e9bf8e");
  worldGroups.city.add(localAvatar);
  camera = new THREE.PerspectiveCamera(53, innerWidth / innerHeight, 0.1, 280);
  camera.position.set(0, 8, -12);
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance", alpha: false });
  renderer.setPixelRatio(renderScale);
  renderer.setSize(innerWidth, innerHeight, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.info.autoReset = true;
}

function addRemote(person) {
  if (!person || person.id === playerId) return;
  let remote = remotes.get(person.id);
  if (!remote) {
    const root = createAvatar(person.color || "#91b7a4");
    (worldGroups[person.zone] || worldGroups.city).add(root);
    remote = { root, zone: person.zone || "city", target: { x: person.x || 0, z: person.z || 0, yaw: person.yaw || 0 }, name: person.name || "Guest", color: person.color || "#91b7a4", action: "idle" };
    const tag = makeNameTag(remote.name, remote.color);
    tag.position.set(0, 2.65, 0);
    root.add(tag);
    remotes.set(person.id, remote);
  }
  const zone = zoneCodes.includes(person.zone) ? person.zone : "city";
  if (remote.zone !== zone) {
    remote.root.parent?.remove(remote.root);
    worldGroups[zone].add(remote.root);
    remote.zone = zone;
  }
  remote.name = String(person.name || remote.name).slice(0, 18);
  remote.target = { x: Number(person.x) || 0, z: Number(person.z) || 0, yaw: Number(person.yaw) || 0 };
  remote.action = person.action || "idle";
}

function makeNameTag(name, color) {
  const c = document.createElement("canvas");
  c.width = 256; c.height = 64;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "rgba(11,37,41,.77)";
  ctx.beginPath(); ctx.roundRect(7, 7, 242, 50, 25); ctx.fill();
  ctx.fillStyle = color;
  ctx.beginPath(); ctx.arc(31, 32, 8, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = "#f5f0dd";
  ctx.font = "600 22px Arial, sans-serif";
  ctx.textBaseline = "middle";
  ctx.fillText(String(name).slice(0, 16), 49, 33, 181);
  const texture = new THREE.CanvasTexture(c);
  texture.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, transparent: true, depthTest: false }));
  sprite.scale.set(2.4, 0.6, 1);
  return sprite;
}

function updatePeople() {
  const list = $("peopleList");
  if (!list) return;
  list.replaceChildren();
  const players = [{ id: playerId || "you", name: myName, color: "#e9bf8e", you: true }, ...[...remotes].map(([id, p]) => ({ id, ...p }))];
  const count = joined ? Math.max(players.length, 1) : 1;
  $("peopleCount").textContent = `${count} ${count === 1 ? "here" : "here"}`;
  for (const person of players) {
    const row = document.createElement("div");
    row.className = "person-row";
    const dot = document.createElement("i");
    dot.className = "person-swatch";
    dot.style.background = person.color;
    const label = document.createElement("span");
    label.textContent = person.name + (person.you ? " (you)" : "");
    row.append(dot, label);
    if (person.you) { const you = document.createElement("span"); you.className = "you-tag"; you.textContent = "YOU"; row.append(you); }
    list.append(row);
  }
}

function setConnection(label, online) {
  const el = $("connectionStatus");
  el.classList.toggle("online", online);
  el.querySelector("span").textContent = label;
}

function initMultiplayer() {
  if (!window.io) {
    setConnection("Solo · no realtime link", false);
    updatePeople();
    return;
  }
  socket = window.io({ reconnection: true, reconnectionDelayMax: 5000 });
  socket.on("connect", () => {
    setConnection("Joining room", false);
    socket.emit("room:join", { name: myName, room: roomCode, x: player.x, z: player.z }, (response) => {
      if (!response?.ok) {
        setConnection(response?.reason === "full" ? "Room is full" : "Solo · reconnecting", false);
        showToast(response?.reason === "full" ? "That room has 16 people. Try another room code." : "Could not join that room yet.");
        return;
      }
      joined = true;
      roomCode = response.room;
      playerId = response.self.id;
      $("roomLabel").textContent = roomCode;
      setConnection("Together in South Bay", true);
      response.players.forEach(addRemote);
      updatePeople();
      drawMap(true);
      if (location.search.includes("room=")) history.replaceState(null, "", `${location.pathname}?room=${encodeURIComponent(roomCode)}`);
    });
  });
  socket.on("disconnect", () => {
    joined = false;
    setConnection("Reconnecting", false);
    updatePeople();
  });
  socket.on("connect_error", () => setConnection("Trying again", false));
  socket.on("world:state", (people) => {
    for (const person of people) addRemote(person);
    const active = new Set(people.map((p) => p.id));
    for (const [id, remote] of remotes) if (!active.has(id)) {
      remote.root.parent?.remove(remote.root);
      remotes.delete(id);
    }
    updatePeople();
  });
  socket.on("player:joined", (person) => {
    addRemote(person);
    updatePeople();
    if (person.id !== playerId) showToast(`${person.name} joined the room.`);
  });
  socket.on("player:left", () => updatePeople());
  socket.on("room:count", () => updatePeople());
  socket.on("chat:message", addChatLine);
  socket.on("room:activity", (activity) => {
    if (activity.id !== playerId && activity.zone === currentZone) {
      const phrases = { meal: "sat down for a bite", rest: "found a quiet moment", beach: "is soaking up the seaside", drink: "grabbed a cool drink", wave: "waved hello", dance: "is doing a little groove" };
      showToast(`${activity.name} ${phrases[activity.type] || "is enjoying the day"}.`);
    }
  });
}

function addChatLine(message) {
  const holder = $("chatMessages");
  if (!holder || !message?.message) return;
  const note = holder.querySelector(".chat-note");
  note?.remove();
  const line = document.createElement("p");
  line.className = "chat-line";
  const name = document.createElement("strong");
  name.textContent = `${message.name || "Guest"}:`;
  const body = document.createElement("span");
  body.textContent = ` ${String(message.message).slice(0, 140)}`;
  line.append(name, body);
  if (message.id === playerId) { const time = document.createElement("small"); time.textContent = "YOU"; line.append(time); }
  holder.append(line);
  while (holder.children.length > 31) holder.firstElementChild.remove();
  holder.scrollTop = holder.scrollHeight;
}

function showToast(message) {
  const toast = $("toast");
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 2900);
}

function changeZone(zone, spawn = null) {
  const destination = zoneCodes.includes(zone) ? zone : "city";
  currentZone = destination;
  player.x = spawn?.x ?? 0;
  player.z = spawn?.z ?? (destination === "city" ? 0 : 5.4);
  player.yaw = 0;
  player.action = "idle";
  cameraYaw = 0;
  for (const [name, group] of Object.entries(worldGroups)) group.visible = name === currentZone;
  if (localAvatar.parent) localAvatar.parent.remove(localAvatar);
  worldGroups[currentZone].add(localAvatar);
  $("locationLabel").textContent = zoneNames[currentZone];
  $("interactionHint").classList.add("is-hidden");
  $("dialogue").classList.add("is-hidden");
  showToast(currentZone === "city" ? "Back out on the boardwalk." : `You made it to ${zoneNames[currentZone]}.`);
  updateNetwork();
}

function openDialogue(npc) {
  $("dialogueName").textContent = npc.name;
  $("dialogueRole").textContent = npc.role.toUpperCase();
  $("dialogueLine").textContent = npc.line;
  $("dialogueAvatar").textContent = npc.name.slice(0, 1);
  $("dialogue").classList.remove("is-hidden");
  $("chatPanel").classList.add("is-hidden");
  player.action = "talk";
  actionUntil = performance.now() + 2500;
  socket?.emit("activity:send", { type: "wave" });
}

function doActivity(target) {
  if (target.destination) {
    changeZone(target.destination);
    return;
  }
  const actionFor = { meal: "eat", rest: "rest", drink: "eat", beach: "rest", lookout: "idle" };
  player.action = actionFor[target.action] || "wave";
  actionUntil = performance.now() + (target.action === "rest" || target.action === "beach" ? 4200 : 2500);
  if (target.action === "meal" || target.action === "drink") player.energy = Math.min(100, player.energy + 16);
  if (target.action === "rest" || target.action === "beach") player.energy = Math.min(100, player.energy + 9);
  player.moments += 1;
  const percent = Math.min(100, player.energy);
  $("energyFill").style.width = `${percent}%`;
  $("vibeLabel").textContent = player.energy > 88 ? "Recharged" : player.energy < 35 ? "Taking it slow" : "Easygoing";
  showToast(target.actionText || "A nice little moment.");
  socket?.emit("activity:send", { type: target.action === "beach" || target.action === "lookout" ? "beach" : target.action });
  updateNetwork();
}

function interact() {
  const closest = findClosest();
  if (!closest) return;
  if (closest.type === "npc") {
    openDialogue(closest.item);
  } else if (closest.item.kind === "door") {
    changeZone(closest.item.destination);
  } else if (closest.item.kind === "exit") {
    changeZone("city");
  } else {
    doActivity(closest.item);
  }
}

function findClosest() {
  let best = null;
  let bestD = Infinity;
  for (const target of targets) {
    if (target.zone !== currentZone) continue;
    const d = distance2(player.x, player.z, target.x, target.z);
    if (d <= target.radius && d < bestD) { bestD = d; best = { type: "target", item: target, distance: d }; }
  }
  for (const npc of npcs) {
    if (!npc.interact || npc.zone !== currentZone) continue;
    const pos = getNpcPosition(npc);
    const d = distance2(player.x, player.z, pos.x, pos.z);
    if (d < 3.1 && d < bestD) { bestD = d; best = { type: "npc", item: npc, distance: d }; }
  }
  return best;
}

function updateHint() {
  const hint = $("interactionHint");
  const closest = findClosest();
  const id = closest ? `${closest.type}-${closest.item.id}` : "";
  if (id !== lastClosestId) {
    lastClosestId = id;
    if (!closest) hint.classList.add("is-hidden");
    else {
      hint.classList.remove("is-hidden");
      $("interactionLabel").textContent = closest.type === "npc" ? "SAY HELLO" : closest.item.label;
      $("interactionDetail").textContent = closest.type === "npc" ? `${closest.item.name} · ${closest.item.role}` : closest.item.detail;
    }
  }
}

function isSolid(x, z) {
  if (currentZone !== "city") return false;
  return solidRects.some((rect) => x > rect.x1 && x < rect.x2 && z > rect.z1 && z < rect.z2);
}

function getNpcPosition(npc) {
  if (!npc.route) return { x: npc.x, z: npc.z };
  const t = timeNow * (0.17 + npc.route * 0.01) + npc.phase;
  return { x: npc.x + Math.sin(t) * npc.route, z: npc.z + Math.cos(t * 0.7) * npc.route * 0.55 };
}

function updateNetwork() {
  if (!socket?.connected || !playerId) return;
  socket.emit("player:move", { x: player.x, z: player.z, yaw: player.yaw, zone: currentZone, action: player.action });
}

function doWave(kind = "wave") {
  player.action = kind;
  actionUntil = performance.now() + 1800;
  if (kind === "dance") actionUntil = performance.now() + 3600;
  socket?.emit("activity:send", { type: kind });
  showToast(kind === "dance" ? "A little groove never hurt." : "A friendly wave for the neighborhood.");
  updateNetwork();
}

function openChat(focus = true) {
  const panel = $("chatPanel");
  const willOpen = panel.classList.contains("is-hidden");
  panel.classList.toggle("is-hidden", !willOpen);
  if (willOpen && focus) $("chatInput").focus();
}

function setupUI() {
  $("roomCode").value = $("roomCode").value || "COAST";
  $("startButton").addEventListener("click", () => {
    const name = $("playerName").value.trim();
    if (!name) {
      $("lobbyError").textContent = "Add a name first, then meet us by the water.";
      $("playerName").focus();
      return;
    }
    myName = name.slice(0, 18);
    roomCode = $("roomCode").value.toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 10) || "COAST";
    player.x = 0; player.z = 0;
    started = true;
    lobby.classList.add("is-hidden");
    hud.classList.remove("is-hidden");
    if (innerWidth < 681) $("touchControls").classList.remove("is-hidden");
    initMultiplayer();
    updatePeople();
    showToast(`Welcome to South Bay, ${myName}.`);
  });
  $("playerName").addEventListener("keydown", (event) => { if (event.key === "Enter") $("startButton").click(); });
  $("roomCode").addEventListener("input", (event) => { event.target.value = event.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 10); });
  $("copyRoom").addEventListener("click", async () => {
    const invite = `${location.origin}${location.pathname}?room=${encodeURIComponent(roomCode)}`;
    try { await navigator.clipboard.writeText(invite); showToast("Invite link copied. Send it to a friend."); }
    catch { showToast(`Room code ${roomCode} is ready to share.`); }
  });
  $("peopleButton").addEventListener("click", () => $("peoplePanel").classList.toggle("is-hidden"));
  $("chatToggle").addEventListener("click", () => openChat());
  document.querySelectorAll("[data-close]").forEach((button) => button.addEventListener("click", () => $(button.dataset.close).classList.add("is-hidden")));
  $("chatForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const input = $("chatInput");
    const message = input.value.trim().slice(0, 140);
    if (!message) return;
    if (socket?.connected) socket.emit("chat:send", { message });
    else addChatLine({ name: "Town", message: "The room is reconnecting. You can keep roaming while it tries again." });
    input.value = "";
  });
  $("dialogueClose").addEventListener("click", () => $("dialogue").classList.add("is-hidden"));
  $("waveButton").addEventListener("click", () => doWave("wave"));
  $("danceButton").addEventListener("click", () => doWave("dance"));
  $("touchInteract").addEventListener("click", interact);
  $("touchWave").addEventListener("click", () => doWave("wave"));
  document.querySelectorAll("[data-move]").forEach((button) => {
    const move = button.dataset.move;
    const down = (event) => { event.preventDefault(); touchMoves.add(move); };
    const up = (event) => { event.preventDefault(); touchMoves.delete(move); };
    button.addEventListener("pointerdown", down);
    button.addEventListener("pointerup", up);
    button.addEventListener("pointercancel", up);
    button.addEventListener("pointerleave", up);
  });
  window.addEventListener("keydown", (event) => {
    if (!started || event.repeat) return;
    if (event.target instanceof HTMLInputElement) {
      if (event.key === "Escape") event.target.blur();
      return;
    }
    if (event.key === "Enter") { event.preventDefault(); openChat(); return; }
    const key = event.key.toLowerCase();
    if (["w", "a", "s", "d", "arrowup", "arrowdown", "arrowleft", "arrowright", "shift", " "].includes(key)) event.preventDefault();
    keys.add(key);
    if (key === "e") interact();
    if (key === "f") doWave("wave");
    if (key === "1") doActivity({ action: "meal", actionText: "A little lemon cake and a slow lunch. That hit the spot." });
    if (key === "2") doWave("dance");
    if (key === "escape") { $("dialogue").classList.add("is-hidden"); $("chatPanel").classList.add("is-hidden"); }
    if (key === " ") jumpVelocity = 5.4;
  });
  window.addEventListener("keyup", (event) => keys.delete(event.key.toLowerCase()));
  canvas.addEventListener("pointerdown", (event) => {
    if (!started || event.target !== canvas || event.button !== 0) return;
    pointerDown = true; pointerX = event.clientX; pointerMoved = false; lastPointerTime = performance.now();
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener("pointermove", (event) => {
    if (!pointerDown) return;
    const dx = event.clientX - pointerX;
    pointerX = event.clientX;
    if (Math.abs(dx) > 1) pointerMoved = true;
    cameraYaw -= dx * 0.005;
    cameraYaw = clamp(cameraYaw, -Math.PI * 0.93, Math.PI * 0.93);
  });
  canvas.addEventListener("pointerup", () => { pointerDown = false; lastPointerTime = performance.now(); });
  canvas.addEventListener("wheel", (event) => { cameraDistance = clamp(cameraDistance + event.deltaY * 0.007, 6.6, 15); }, { passive: true });
  window.addEventListener("resize", () => {
    if (!renderer || !camera) return;
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    renderScale = Math.min(devicePixelRatio || 1, innerWidth < 700 ? 1.15 : 1.45);
    renderer.setPixelRatio(renderScale);
    renderer.setSize(innerWidth, innerHeight, false);
    if (started) $("touchControls").classList.toggle("is-hidden", innerWidth >= 681);
  });
}

function movePlayer(dt) {
  if (!started) return;
  const forward = keys.has("w") || keys.has("arrowup") || touchMoves.has("forward");
  const back = keys.has("s") || keys.has("arrowdown") || touchMoves.has("back");
  const left = keys.has("a") || keys.has("arrowleft") || touchMoves.has("left");
  const right = keys.has("d") || keys.has("arrowright") || touchMoves.has("right");
  let mx = (right ? 1 : 0) - (left ? 1 : 0);
  let mz = (forward ? 1 : 0) - (back ? 1 : 0);
  const isMoving = mx !== 0 || mz !== 0;
  if (isMoving) {
    const length = Math.hypot(mx, mz) || 1;
    mx /= length; mz /= length;
    const speed = (keys.has("shift") ? 7.4 : 4.85) * dt;
    const cos = Math.cos(cameraYaw);
    const sin = Math.sin(cameraYaw);
    const worldX = (mx * cos + mz * sin) * speed;
    const worldZ = (-mx * sin + mz * cos) * speed;
    const nextX = clamp(player.x + worldX, -91, 91);
    const nextZ = clamp(player.z + worldZ, -79, 78);
    if (!isSolid(nextX, player.z)) player.x = nextX;
    if (!isSolid(player.x, nextZ)) player.z = nextZ;
    player.yaw = Math.atan2(worldX, worldZ);
    if (performance.now() > actionUntil) player.action = keys.has("shift") ? "jog" : "walk";
  } else if (performance.now() > actionUntil && ["walk", "jog"].includes(player.action)) {
    player.action = "idle";
  }
  if (jumpVelocity > 0 || jumpHeight > 0) {
    jumpHeight += jumpVelocity * dt;
    jumpVelocity -= 13 * dt;
    if (jumpHeight <= 0) { jumpHeight = 0; jumpVelocity = 0; }
  }
  player.energy = Math.max(12, player.energy - (keys.has("shift") && isMoving ? dt * 1.35 : dt * 0.05));
  localAvatar.position.set(player.x, jumpHeight, player.z);
  localAvatar.rotation.y = player.yaw;
  const stride = isMoving ? Math.sin(timeNow * (keys.has("shift") ? 15 : 10)) * 0.11 : 0;
  localAvatar.userData.body.scale.y = 1 + stride * 0.35;
  localAvatar.userData.body.position.y = 1.24 + Math.abs(stride) * 0.2;
  localAvatar.userData.head.position.y = 2.0 + Math.abs(stride) * 0.25;
}

function updateActors(dt) {
  for (const npc of npcs) {
    const position = getNpcPosition(npc);
    npc.root.position.set(position.x, Math.sin(timeNow * 2 + npc.phase) * 0.035, position.z);
    if (npc.route) npc.root.rotation.y = Math.atan2(Math.cos(timeNow * 0.2 + npc.phase) * 0.12, 0.8);
    npc.root.userData.body.position.y = 1.24 + Math.sin(timeNow * 2.3 + npc.phase) * 0.035;
  }
  for (const remote of remotes.values()) {
    const target = remote.target;
    remote.root.position.x = THREE.MathUtils.damp(remote.root.position.x, target.x, 7.5, dt);
    remote.root.position.z = THREE.MathUtils.damp(remote.root.position.z, target.z, 7.5, dt);
    let yawDiff = target.yaw - remote.root.rotation.y;
    yawDiff = Math.atan2(Math.sin(yawDiff), Math.cos(yawDiff));
    remote.root.rotation.y += yawDiff * Math.min(1, dt * 8);
    const moving = remote.action === "walk" || remote.action === "jog";
    remote.root.userData.body.position.y = 1.24 + (moving ? Math.sin(timeNow * 12 + remote.root.position.x) * 0.035 : 0);
  }
}

function updateCamera(dt) {
  const focus = new THREE.Vector3(player.x, 1.45 + jumpHeight, player.z);
  const desired = new THREE.Vector3(
    player.x + Math.sin(cameraYaw) * cameraDistance,
    4.4 + jumpHeight,
    player.z - Math.cos(cameraYaw) * cameraDistance
  );
  if (currentZone !== "city") desired.y = 4.15 + jumpHeight;
  camera.position.lerp(desired, 1 - Math.exp(-dt * 5.5));
  camera.lookAt(focus);
}

function drawMap(force = false) {
  const canvasMap = $("miniMap");
  const ctx = canvasMap.getContext("2d");
  const now = performance.now();
  if (!force && now - lastMapDraw < 450) return;
  lastMapDraw = now;
  const w = canvasMap.width;
  const h = canvasMap.height;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = currentZone === "city" ? "#99b38d" : "#806e59";
  ctx.fillRect(0, 0, w, h);
  if (currentZone === "city") {
    ctx.fillStyle = "#418388"; ctx.fillRect(0, h * 0.78, w, h * 0.22);
    ctx.fillStyle = "#e1ca9b"; ctx.fillRect(0, h * 0.64, w, h * 0.15);
    ctx.fillStyle = "#596d69";
    for (const z of [-52, -26, 0, 26, 52]) {
      const py = ((z + 74) / 148) * h;
      ctx.fillRect(0, py - 3, w, 6);
    }
    for (const x of [-78, -52, -26, 0, 26, 52, 78]) {
      const px = ((x + 110) / 220) * w;
      ctx.fillRect(px - 3, 0, 6, h * 0.78);
    }
    const points = [{ x: -39, z: -39, color: "#d78a68" }, { x: 39, z: -13, color: "#ddca9c" }, { x: 39, z: 39, color: "#e6a071" }];
    for (const point of points) {
      const px = ((point.x + 110) / 220) * w;
      const py = ((point.z + 74) / 148) * h;
      ctx.fillStyle = point.color; ctx.fillRect(px - 4, py - 4, 8, 8);
    }
    for (const npc of npcs.filter((n) => n.zone === "city")) {
      const pos = getNpcPosition(npc);
      const px = ((pos.x + 110) / 220) * w;
      const py = ((pos.z + 74) / 148) * h;
      ctx.fillStyle = "#f3d992"; ctx.beginPath(); ctx.arc(px, py, 2.4, 0, Math.PI * 2); ctx.fill();
    }
  } else {
    ctx.strokeStyle = "rgba(255,246,219,.22)"; ctx.lineWidth = 1;
    ctx.strokeRect(34, 24, w - 68, h - 48);
    ctx.fillStyle = "#a2b8a2"; ctx.fillRect(w / 2 - 19, h / 2 - 13, 38, 26);
    ctx.fillStyle = "#8ac4b4"; ctx.fillRect(w / 2 - 29, h / 2 + 29, 58, 3);
    ctx.fillStyle = "#e6d8ae"; ctx.font = "10px Arial"; ctx.textAlign = "center";
    ctx.fillText(zoneNames[currentZone], w / 2, 19);
  }
  const px = currentZone === "city" ? ((player.x + 110) / 220) * w : w / 2 + player.x * 4.2;
  const py = currentZone === "city" ? ((player.z + 74) / 148) * h : h / 2 + player.z * 2.8;
  ctx.fillStyle = "#fff3d3"; ctx.beginPath(); ctx.arc(px, py, 5, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = "#385d56"; ctx.lineWidth = 2; ctx.stroke();
  for (const remote of remotes.values()) if (remote.zone === currentZone) {
    const rx = currentZone === "city" ? ((remote.root.position.x + 110) / 220) * w : w / 2 + remote.root.position.x * 4.2;
    const rz = currentZone === "city" ? ((remote.root.position.z + 74) / 148) * h : h / 2 + remote.root.position.z * 2.8;
    ctx.fillStyle = remote.color; ctx.beginPath(); ctx.arc(rx, rz, 3.5, 0, Math.PI * 2); ctx.fill();
  }
}

function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.045);
  timeNow += dt;
  movePlayer(dt);
  updateActors(dt);
  updateCamera(dt);
  updateHint();
  drawMap();
  if (socket?.connected && performance.now() - lastNetSend > 80) {
    lastNetSend = performance.now();
    updateNetwork();
  }
  for (const child of worldGroups.city.children) if (child.geometry?.type === "PlaneGeometry" && child.userData.phase !== undefined) {
    child.position.x += Math.sin(timeNow * 0.5 + child.userData.phase) * dt * 0.1;
  }
  renderer.render(scene, camera);
  fpsFrames++;
  const now = performance.now();
  if (now - fpsStart > 600) {
    const fps = Math.round(fpsFrames * 1000 / (now - fpsStart));
    $("fpsLabel").textContent = String(clamp(fps, 1, 60));
    fpsAverage = fpsAverage * 0.72 + fps * 0.28;
    if (now - lastQualityAdjust > 1800) {
      const maxScale = Math.min(devicePixelRatio || 1, innerWidth < 700 ? 1.15 : 1.45);
      if (fpsAverage < 52) renderScale = Math.max(0.85, renderScale - 0.12);
      else if (fpsAverage > 59) renderScale = Math.min(maxScale, renderScale + 0.035);
      renderer.setPixelRatio(renderScale);
      renderer.setSize(innerWidth, innerHeight, false);
      lastQualityAdjust = now;
    }
    fpsFrames = 0;
    fpsStart = now;
  }
  if (now - lastStatsDraw > 1500) {
    lastStatsDraw = now;
    $("energyFill").style.width = `${player.energy}%`;
    updatePeople();
  }
  if (now > actionUntil && !keys.has("w") && !keys.has("a") && !keys.has("s") && !keys.has("d") && !touchMoves.size && !["walk", "jog"].includes(player.action)) player.action = "idle";
}

const clock = new THREE.Clock();
setupUI();
initScene();
animate();

