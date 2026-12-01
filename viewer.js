import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { convertCad, saveFile } from './cad-client.js';
import { appendSectionFaces, appendSectionSegments } from './section-geometry.js';

const $ = id => document.getElementById(id);
const viewport = $('viewport');
const status = $('status');
const scene = new THREE.Scene();
const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.001, 100);
const unlitSurface = { value: false };
const plane = new THREE.Plane();
const bounds = new THREE.Box3();
const sphere = new THREE.Sphere();
const selectionTint = new THREE.Color('#ffcd83').multiplyScalar(0.19);
const mono = new THREE.Color('#a7b4cf');
const edgesMaterial = new THREE.LineBasicMaterial({ color: '#1a222e', transparent: true, opacity: 0.55 });
const overlay = { depthTest: false, depthWrite: false, transparent: true };
const guideStart = new THREE.Vector3();
const guideEnd = new THREE.Vector3();
const guide = new THREE.Line(new THREE.BufferGeometry().setFromPoints([guideStart, guideEnd]), new THREE.LineBasicMaterial(overlay));
const axisColors = { x: '#ff8484', y: '#91e5a2', z: '#87c5ff' };
const measurePoints = [];
const measurePlane = new THREE.Plane();
const measureGeometry = new THREE.BufferGeometry().setFromPoints([guideStart, guideEnd]);
const measureLine = new THREE.Line(measureGeometry, new THREE.LineBasicMaterial({ ...overlay, color: '#ffd489' }));
const measureMarkers = new THREE.Points(measureGeometry, new THREE.PointsMaterial({ ...overlay, color: '#ffd489', size: 7, sizeAttenuation: false }));
const snapColor = '#76efff';
const snapMarker = new THREE.Points(new THREE.BufferGeometry().setFromPoints([guideStart]),
  new THREE.PointsMaterial({ ...overlay, color: snapColor, size: 11, sizeAttenuation: false }));
const snapEdge = new LineSegments2(new LineSegmentsGeometry().setPositions([0, 0, 0, 0, 0, 0]),
  new LineMaterial({ ...overlay, color: snapColor, linewidth: 4 }));
const sectionEdges = new LineSegments2(new LineSegmentsGeometry(),
  new LineMaterial({ color: '#ffe0ab', linewidth: 1.5, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 }));
const sectionCap = new THREE.Mesh(new THREE.BufferGeometry(),
  new THREE.MeshBasicMaterial({ color: '#e9a653', side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2 }));
sectionEdges.visible = false;
sectionCap.visible = false;
sectionEdges.renderOrder = 1;
scene.add(sectionCap, sectionEdges);
for (const object of [guide, measureLine, measureMarkers, snapMarker, snapEdge]) {
  object.visible = false;
  object.frustumCulled = false;
  object.renderOrder = 10;
  scene.add(object);
}
snapMarker.renderOrder = 11;
const directions = {
  iso: new THREE.Vector3(1, 0.65, 1), front: new THREE.Vector3(0, 0, 1),
  top: new THREE.Vector3(0, 1, 0.000001), side: new THREE.Vector3(1, 0, 0),
};

let renderer;
try {
  renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
} catch (error) {
  status.textContent = 'This viewer needs WebGL 2. Try a browser with hardware acceleration enabled.';
  throw error;
}
renderer.localClippingEnabled = true;
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.75));
renderer.domElement.setAttribute('aria-label', 'Interactive model');
viewport.prepend(renderer.domElement);

camera.position.copy(directions.iso);
const controls = new OrbitControls(camera, renderer.domElement);
controls.zoomToCursor = true;
controls.minZoom = 1 / 50;
controls.maxZoom = 1e6;
const key = new THREE.DirectionalLight(0xffffff, 2.2);
key.position.set(4, 6, 5);
const fill = new THREE.DirectionalLight(0xffffff, 1.3);
fill.position.set(-4, 2, -5);
scene.add(key, fill, new THREE.HemisphereLight(0xffffff, 0x777777, 1.7));

const root = new THREE.Group();
const models = [];
scene.add(root);
let meshParts = new Map();
let meshes = [];
let summary = '';
let entries = [];
let leaves = [];
let selected;
let axis = 'off';
let pickMode;
let request = 0;
let edgeJob = 0;
let frame;
let pendingSnap;
let previewSnap;
let convertedModel;
let stepConversion;
let sectionEdgesDirty = true;
let sectionFaceOwners = [];

function render() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = undefined;
    updateSectionEdges();
    updateSnapPreview();
    renderer.render(scene, camera);
  });
}

controls.addEventListener('change', () => {
  clearSnapPreview();
  render();
});
renderer.domElement.addEventListener('pointermove', event => {
  // OrbitControls suppresses sub-millimeter translation events at high magnification.
  if (event.buttons || event.pointerType === 'touch') render();
});
new ResizeObserver(() => {
  const { clientWidth: width, clientHeight: height } = viewport;
  if (!width || !height) return;
  renderer.setSize(width, height, false);
  updateFrustum();
  clearSnapPreview();
  render();
}).observe(viewport);

function updateFrustum() {
  const { clientWidth, clientHeight } = viewport;
  const aspect = clientWidth && clientHeight ? clientWidth / clientHeight : 1;
  const radius = models.length ? Math.max(sphere.radius, 1e-6) : 1;
  const halfHeight = 1.08 * radius / Math.min(1, aspect);
  camera.top = halfHeight;
  camera.bottom = -halfHeight;
  camera.right = halfHeight * aspect;
  camera.left = -camera.right;
  camera.updateProjectionMatrix();
}

function fit(direction = camera.position.clone().sub(controls.target)) {
  if (!models.length) return;
  const radius = Math.max(sphere.radius, 1e-6);
  const distance = 3 * radius;
  controls.target.copy(sphere.center);
  camera.position.copy(sphere.center).addScaledVector(direction.clone().normalize(), distance);
  camera.near = radius / 3000;
  camera.far = 10 * radius;
  camera.zoom = 1;
  updateFrustum();
  controls.update();
  render();
}

function partColor(part) {
  if (part.override) return part.override;
  if ($('palette').value === 'auto') return part.auto;
  if ($('palette').value === 'mono') return mono;
  return part.materials[0].original;
}

function updateAppearance() {
  const mode = $('mode').value;
  unlitSurface.value = mode === 'unlit';
  const ghost = mode === 'ghost';
  const clipping = axis === 'off' || pickMode === 'section' ? [] : [plane];
  edgesMaterial.clippingPlanes = clipping;
  for (const part of leaves) {
    const color = partColor(part);
    const highlight = selected?.parts.includes(part);
    const useOriginal = !part.override && $('palette').value === 'cad';
    for (const { material, original, emissive, opacity, transparent, depthWrite } of part.materials) {
      material.color.copy(useOriginal ? original : color);
      if (emissive) {
        material.emissive.copy(emissive);
        if (highlight) material.emissive.add(selectionTint);
      }
      material.opacity = ghost ? opacity * 0.24 : opacity;
      if (material.transparent !== (ghost || transparent)) {
        material.transparent = ghost || transparent;
        material.needsUpdate = true;
      }
      material.depthWrite = !ghost && depthWrite;
      material.wireframe = mode === 'wire';
      material.clippingPlanes = clipping;
    }
  }
  for (const entry of entries) {
    entry.swatch.style.background = `#${partColor(entry.parts[0]).getHexString()}`;
    entry.button.setAttribute('aria-current', String(entry === selected));
  }
  if (selected) $('color').value = `#${partColor(selected.parts[0]).getHexString()}`;
  render();
}

async function updateEdges() {
  const job = ++edgeJob;
  const show = ['edges', 'unlit'].includes($('mode').value);
  for (const { edges } of leaves) for (const line of edges) line.visible = show;
  render();
  if (!show || !models.length) {
    $('mesh-info').textContent = summary;
    return;
  }
  $('mesh-info').textContent = `${summary} · Building edges…`;
  for (const part of leaves) {
    const cache = part.edgeCache;
    for (const mesh of part.meshes.slice(part.edges.length)) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      if (job !== edgeJob) return;
      // shortcut: derive feature edges from the mesh, export CAD curves if exact seams are needed.
      if (!cache.has(mesh.geometry)) cache.set(mesh.geometry, new THREE.EdgesGeometry(mesh.geometry, 23));
      const line = new THREE.LineSegments(cache.get(mesh.geometry), edgesMaterial);
      line.layers.mask = mesh.layers.mask;
      mesh.add(line);
      part.edges.push(line);
      render();
    }
  }
  $('mesh-info').textContent = summary;
}

function updateCut(position) {
  clearSnapPreview();
  const active = axis !== 'off' && models.length > 0;
  $('coordinate').disabled = !active;
  $('cut').disabled = !active;
  $('flip').disabled = !active;
  $('pick-section').disabled = !active;
  $('view-section').disabled = !active;
  for (const option of $('measure-snap').querySelectorAll('[data-section]')) option.disabled = !active;
  if (!active && $('measure-snap').selectedOptions[0]?.disabled) $('measure-snap').value = 'surface';
  guide.visible = active && pickMode === 'section';
  if (!active) {
    $('coordinate').value = '';
    return;
  }
  const min = bounds.min[axis];
  const max = bounds.max[axis];
  if (position !== undefined && max > min) $('cut').value = 1000 * THREE.MathUtils.clamp((position - min) / (max - min), 0, 1);
  const cut = THREE.MathUtils.lerp(min, max, Number($('cut').value) / 1000);
  const sign = $('flip').checked ? -1 : 1;
  if (plane.normal[axis] !== sign || plane.constant !== -sign * cut) invalidateSectionEdges();
  plane.normal.set(0, 0, 0);
  plane.normal[axis] = sign;
  plane.constant = -sign * cut;
  $('coordinate').value = Number((cut * 1000).toFixed(3));
  if (guide.visible) {
    bounds.getCenter(guideStart);
    guideEnd.copy(guideStart);
    guideStart[axis] = bounds.min[axis];
    guideEnd[axis] = bounds.max[axis];
    guide.geometry.setFromPoints([guideStart, guideEnd]);
    guide.material.color.set(axisColors[axis]);
  }
  render();
}

function setCutPosition(position) {
  const span = bounds.max[axis] - bounds.min[axis];
  if (Number.isFinite(position) && span > 0) {
    $('cut').value = 1000 * THREE.MathUtils.clamp((position - bounds.min[axis]) / span, 0, 1);
  }
  if (Number.isFinite(position) && pickMode === 'section') setPickMode(undefined);
  else updateCut();
}

function updateMeasurement() {
  const count = measurePoints.length;
  measureGeometry.setFromPoints(measurePoints);
  measureGeometry.setDrawRange(0, count);
  measureLine.visible = count === 2;
  measureMarkers.visible = count > 0;
  $('clear-measurement').hidden = count === 0;
  updatePickHint();
  render();
}

function updatePickHint() {
  const hint = $('pick-hint');
  const measuring = pickMode === 'measure';
  const snap = $('measure-snap').value;
  $('measure-coordinates').hidden = !measuring || snap !== 'free';
  if (pickMode === 'section') {
    hint.textContent = `Click the ${axis.toUpperCase()} guide or a point on the model.`;
  } else if (measuring) {
    const next = measurePoints.length ? 'second' : 'first';
    const targets = { surface: 'on the model', edge: 'near a mesh edge', vertex: 'near a mesh vertex',
      'section-edge': 'near a cut edge', 'section-plane': 'on the section plane', free: 'in the view plane or enter X, Y, Z' };
    hint.textContent = `Pick the ${next} point ${targets[snap]}.`;
  } else if (measurePoints.length === 2) {
    const distance = measurePoints[0].distanceTo(measurePoints[1]) * 1000;
    hint.textContent = `Distance ${distance.toFixed(3)} mm`;
  } else {
    hint.textContent = '';
  }
  hint.hidden = !hint.textContent;
}

function setPickMode(mode) {
  if (pickMode === 'measure' && measurePoints.length < 2) {
    measurePoints.length = 0;
    updateMeasurement();
  }
  pickMode = mode;
  $('measure').setAttribute('aria-pressed', String(mode === 'measure'));
  $('pick-section').setAttribute('aria-pressed', String(mode === 'section'));
  renderer.domElement.classList.toggle('picking', !!mode);
  updateCut();
  updatePickHint();
  updateAppearance();
}

function pickGuide(rect) {
  if (guideStart.equals(guideEnd)) return;
  const start = guideStart.clone().project(camera);
  const end = guideEnd.clone().project(camera);
  if (Math.hypot((start.x - end.x) * rect.width, (start.y - end.y) * rect.height) < 16) return;
  const point = new THREE.Vector3();
  raycaster.ray.distanceSqToSegment(guideStart, guideEnd, undefined, point);
  const screen = point.clone().project(camera);
  if (Math.abs(screen.z) <= 1 && Math.hypot((pointer.x - screen.x) * rect.width, (pointer.y - screen.y) * rect.height) <= 24) {
    return point;
  }
}

function addMeasurePoint(point) {
  measurePoints.push(point);
  if (measurePoints.length === 2) setPickMode(undefined);
  updateMeasurement();
}

function snapFeature(hit, snap) {
  if (!hit) return;
  if (snap === 'surface') return { point: hit.point };
  if (!hit.face) return;
  const { object, face, instanceId } = hit;
  let transform = object.matrixWorld;
  if (instanceId !== undefined) {
    transform = new THREE.Matrix4();
    object.getMatrixAt(instanceId, transform);
    transform.premultiply(object.matrixWorld);
  }
  // shortcut: snap to the visible hit triangle's mesh features. Native CAD curves need separate export.
  const vertices = [face.a, face.b, face.c].map(index => object.getVertexPosition(index, new THREE.Vector3()).applyMatrix4(transform));
  const distances = vertices.map(vertex => axis === 'off' ? 0 : plane.distanceToPoint(vertex));
  let closest;
  let best = Infinity;
  for (let i = 0; i < vertices.length; i++) {
    let point = vertices[i];
    let segment;
    const distance = distances[i];
    if (snap === 'vertex') {
      if (distance < 0) continue;
    } else {
      const next = (i + 1) % vertices.length;
      const endDistance = distances[next];
      if (distance < 0 && endDistance < 0) continue;
      let end = vertices[next];
      if (distance < 0) point = point.clone().lerp(end, distance / (distance - endDistance));
      if (endDistance < 0) end = end.clone().lerp(point, endDistance / (endDistance - distance));
      segment = [point, end];
      if (!point.equals(end)) point = new THREE.Line3(point, end).closestPointToPoint(hit.point, true, new THREE.Vector3());
    }
    const gap = point.distanceToSquared(hit.point);
    if (gap < best) {
      closest = { point, segment };
      best = gap;
    }
  }
  return closest;
}

function invalidateSectionEdges() {
  sectionEdgesDirty = true;
  sectionEdges.visible = false;
  sectionCap.visible = false;
}

function updateSectionEdges() {
  const active = axis !== 'off' && pickMode !== 'section' && models.length > 0;
  if (!active) {
    sectionEdges.visible = false;
    sectionCap.visible = false;
    return;
  }
  if (sectionEdgesDirty) {
    const positions = [];
    const faces = [];
    sectionFaceOwners = [];
    for (const part of leaves) {
      if (!part.visible) continue;
      const start = positions.length;
      for (const mesh of part.meshes) appendSectionSegments(mesh, plane, positions);
      appendSectionFaces(positions.slice(start), axis, -plane.constant / plane.normal[axis], faces);
      const owner = meshParts.get(part.meshes[0]);
      while (sectionFaceOwners.length * 9 < faces.length) sectionFaceOwners.push(owner);
    }
    sectionEdges.geometry.dispose();
    sectionEdges.geometry = new LineSegmentsGeometry();
    sectionEdges.geometry.instanceCount = 0;
    if (positions.length) sectionEdges.geometry.setPositions(positions);
    sectionCap.geometry.dispose();
    sectionCap.geometry = new THREE.BufferGeometry();
    sectionCap.geometry.setAttribute('position', new THREE.Float32BufferAttribute(faces, 3));
    sectionEdgesDirty = false;
  }
  sectionEdges.visible = sectionEdges.geometry.instanceCount > 0;
  sectionCap.visible = sectionCap.geometry.attributes.position.count > 0;
}

function select(entry) {
  selected = entry;
  $('inspector').hidden = !entry;
  $('remove-model').hidden = !entry?.model;
  if (entry) $('selected-name').textContent = entry.name;
  updateAppearance();
}

function updateVisibility() {
  invalidateSectionEdges();
  clearSnapPreview();
  for (const part of leaves) {
    // A mesh node may be the transform parent of another selectable component.
    for (const object of [...part.meshes, ...part.edges]) object.layers.set(part.visible ? 0 : 1);
  }
  for (const entry of entries) {
    entry.checkbox.checked = entry.parts.every(part => part.visible);
    entry.checkbox.indeterminate = !entry.checkbox.checked && entry.parts.some(part => part.visible);
  }
  render();
}

function buildModel(scene, parser, name) {
  const meshParts = new Map();
  const hierarchy = [];
  const parts = [];
  const edgeCache = new Map();
  let triangles = 0;

  function visit(object, container) {
    const nodeIndex = parser?.associations.get(object)?.nodes;
    const definition = parser?.json.nodes?.[nodeIndex];
    if (parser && !definition) {
      for (const child of object.children) visit(child, container);
      return;
    }
    const originalName = parser ? definition.name || `Component ${nodeIndex + 1}` : object.name;
    const name = originalName.replaceAll('_', ' ');
    const entry = { name, originalName, children: [], parts: [] };
    if (parser ? definition.mesh !== undefined : object.isMesh) {
      const meshes = object.isMesh ? [object] : object.children.filter(child => child.isMesh && parser.associations.get(child)?.nodes === undefined);
      const materials = [];
      const clones = new Map();
      for (const mesh of meshes) {
        function cloneMaterial(source) {
          if (!clones.has(source)) {
            const material = source.clone();
            if (material.isMeshStandardMaterial) material.onBeforeCompile = shader => {
              shader.uniforms.unlitSurface = unlitSurface;
              shader.fragmentShader = `uniform bool unlitSurface;\n${shader.fragmentShader.replace('#include <opaque_fragment>',
                'if (unlitSurface) outgoingLight = diffuseColor.rgb;\n#include <opaque_fragment>')}`;
            };
            clones.set(source, material);
            const emissive = material.emissive?.clone().multiplyScalar(material.emissiveIntensity);
            if (emissive) material.emissiveIntensity = 1;
            materials.push({ material, original: material.color.clone(), emissive, opacity: material.opacity, transparent: material.transparent, depthWrite: material.depthWrite });
          }
          return clones.get(source);
        }
        mesh.material = Array.isArray(mesh.material) ? mesh.material.map(cloneMaterial) : cloneMaterial(mesh.material);
        triangles += (mesh.geometry.index?.count ?? mesh.geometry.attributes.position.count) / 3;
        meshParts.set(mesh, entry);
      }
      if (meshes.length) {
        const auto = new THREE.Color().setHSL(((leaves.length + parts.length) * 0.61803399 + 0.54) % 1, 0.51, 0.63, THREE.SRGBColorSpace);
        const part = { meshes, materials, auto, visible: true, edges: [], edgeCache };
        entry.parts.push(part);
        parts.push(part);
      }
    }
    for (const child of object.children) visit(child, entry.children);
    for (const child of entry.children) entry.parts.push(...child.parts);
    if (entry.parts.length) container.push(entry);
  }

  for (const child of scene.children) visit(child, hierarchy);
  if (!parts.length) throw new Error('This model has no renderable mesh components.');
  const model = { scene, name, parts, meshParts, triangles };
  model.entry = { name, originalName: name, children: hierarchy, parts, model };
  return model;
}

function renderTree() {
  entries = [];

  function renderList(nodes) {
    const list = document.createElement('ul');
    for (const entry of nodes) {
      const item = document.createElement('li');
      const row = document.createElement('div');
      row.className = 'part';
      row.classList.toggle('model', !!entry.model);
      entry.checkbox = document.createElement('input');
      entry.checkbox.type = 'checkbox';
      entry.checkbox.setAttribute('aria-label', `Show ${entry.name}`);
      entry.checkbox.addEventListener('change', () => {
        for (const part of entry.parts) part.visible = entry.checkbox.checked;
        updateVisibility();
      });
      entry.button = document.createElement('button');
      entry.button.title = entry.originalName;
      entry.button.addEventListener('click', () => select(entry));
      entry.swatch = document.createElement('span');
      entry.swatch.className = 'swatch';
      entry.button.append(entry.swatch, entry.name);
      row.append(entry.checkbox, entry.button);
      item.append(row);
      if (entry.children.length) item.append(renderList(entry.children));
      list.append(item);
      entries.push(entry);
    }
    return list;
  }

  $('tree').replaceChildren(models.length ? renderList(models.map(model => model.entry)) : 'Open a model to inspect its components.');
}

function refreshModels(reset) {
  const cut = axis === 'off' ? undefined : -plane.constant / plane.normal[axis];
  leaves = models.flatMap(model => model.parts);
  meshParts = new Map(models.flatMap(model => [...model.meshParts]));
  meshes = [...meshParts.keys()];
  const format = new Intl.NumberFormat();
  const triangles = models.reduce((total, model) => total + model.triangles, 0);
  summary = models.length ? `${format.format(leaves.length)} components · ${format.format(triangles)} triangles` : '';
  renderTree();
  $('filename').textContent = models.length > 1 ? `${models.length} models` : models[0]?.name ?? 'Local CAD workspace';
  $('measure').disabled = $('measure-snap').disabled = !models.length;
  if (reset) {
    measurePoints.length = 0;
    setPickMode(undefined);
    updateMeasurement();
    setAxis('off');
  }
  select(reset ? undefined : selected);
  updateVisibility();
  updateEdges();
  if (!reset) updateCut(cut);
  fit(reset ? directions.iso : undefined);
}

function removeModel(model) {
  root.remove(model.scene);
  models.splice(models.indexOf(model), 1);
  dispose(model.scene);
  if (convertedModel?.model === model) {
    convertedModel = undefined;
    $('save-converted').hidden = true;
  }
}

function dispose(object) {
  const geometries = new Set();
  const materials = new Set();
  const textures = new Set();
  object.traverse(child => {
    if (child.geometry) geometries.add(child.geometry);
    for (const material of [].concat(child.material ?? [])) {
      if (material === edgesMaterial) continue;
      materials.add(material);
      for (const value of Object.values(material)) if (value?.isTexture) textures.add(value);
    }
  });
  for (const geometry of geometries) geometry.dispose();
  for (const material of materials) material.dispose();
  for (const texture of textures) texture.dispose();
}

async function loadStl(url, name, progress) {
  const geometry = await new STLLoader().loadAsync(url, progress);
  geometry.computeBoundingBox();
  if (geometry.boundingBox.isEmpty() || !['x', 'y', 'z'].every(axis =>
    Number.isFinite(geometry.boundingBox.min[axis]) && Number.isFinite(geometry.boundingBox.max[axis]))) {
    geometry.dispose();
    throw new Error('This STL contains no valid mesh.');
  }
  const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: mono }));
  mesh.name = name.replace(/\.stl$/i, '');
  mesh.scale.setScalar(0.001); // STL has no units. Treat coordinates as millimeters in the meter-based viewer.
  const model = new THREE.Group();
  model.add(mesh);
  return { scene: model };
}

async function load(url, name, local = false, onProgress, append = false) {
  const current = ++request;
  if (!onProgress) {
    status.hidden = false;
    status.textContent = `Loading ${name}…`;
  }
  try {
    const reportProgress = progress => {
      if (current !== request || !progress.total) return;
      if (onProgress) onProgress(progress.loaded / progress.total);
      else status.textContent = `Loading ${name} · ${Math.round(progress.loaded / progress.total * 100)}%`;
    };
    const loaded = /\.stl$/i.test(name)
      ? await loadStl(url, name, reportProgress)
      : await new GLTFLoader().loadAsync(url, reportProgress);
    if (current !== request) {
      dispose(loaded.scene);
      return;
    }
    let model;
    try {
      model = buildModel(loaded.scene, loaded.parser, name);
    } catch (error) {
      dispose(loaded.scene);
      throw error;
    }
    const reset = !append || !models.length;
    if (!append) for (const previous of [...models]) removeModel(previous);
    models.push(model);
    root.add(model.scene);
    bounds.setFromObject(root);
    bounds.getBoundingSphere(sphere);
    status.hidden = true;
    refreshModels(reset);
    return model;
  } catch (error) {
    if (current !== request) return;
    status.hidden = false;
    status.textContent = error.response?.status === 404 && !local
      ? 'No default model found. Choose Open model to load a GLB, STEP, or STL file.'
      : `Could not open ${name}. ${error.message}`;
    if (error.response?.status !== 404) console.error(error);
  } finally {
    if (local) URL.revokeObjectURL(url);
  }
}

const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
const measureSnap = $('measure-snap');
const canvas = renderer.domElement;

function setRay(x, y) {
  const rect = canvas.getBoundingClientRect();
  pointer.set((x - rect.left) / rect.width * 2 - 1, 1 - (y - rect.top) / rect.height * 2);
  camera.updateMatrixWorld();
  raycaster.setFromCamera(pointer, camera);
  return rect;
}

function modelHit(includeCap = false) {
  const hits = raycaster.intersectObjects(meshes, false);
  if (includeCap) {
    updateSectionEdges();
    if (sectionCap.visible) raycaster.intersectObject(sectionCap, false, hits);
  }
  return hits.find(result => result.object === sectionCap || axis === 'off' || pickMode === 'section' || plane.distanceToPoint(result.point) >= 0);
}

function measurementFeature(mode) {
  if (mode === 'section-plane') {
    const point = raycaster.ray.intersectPlane(plane, new THREE.Vector3());
    if (point && Math.abs(point.clone().project(camera).z) <= 1) return { point };
    return;
  }
  if (mode === 'section-edge') {
    updateSectionEdges();
    if (!sectionEdges.visible) return;
    sectionEdges.material.resolution.set(canvas.clientWidth, canvas.clientHeight);
    raycaster.params.Line2 = { threshold: 18 };
    const hit = raycaster.intersectObject(sectionEdges, false)[0];
    if (!hit) return;
    const { instanceStart, instanceEnd } = sectionEdges.geometry.attributes;
    const segment = [instanceStart, instanceEnd].map(attribute => new THREE.Vector3().fromBufferAttribute(attribute, hit.faceIndex));
    return { point: plane.projectPoint(hit.pointOnLine, hit.pointOnLine), segment };
  }
  return snapFeature(modelHit(mode === 'surface'), mode);
}

function clearSnapPreview() {
  pendingSnap = undefined;
  previewSnap = undefined;
  if (snapMarker.visible) {
    snapMarker.visible = false;
    snapEdge.visible = false;
    render();
  }
}

function updateSnapPreview() {
  if (!pendingSnap) return;
  const { x, y, mode } = pendingSnap;
  pendingSnap = undefined;
  setRay(x, y);
  const feature = measurementFeature(mode);
  previewSnap = { x, y, mode, feature };
  snapMarker.visible = !!feature;
  snapEdge.visible = !!feature?.segment;
  if (!feature) return;
  snapMarker.geometry.setFromPoints([feature.point]);
  if (feature.segment) {
    const [start, end] = feature.segment;
    const { instanceStart, instanceEnd } = snapEdge.geometry.attributes;
    instanceStart.setXYZ(0, start.x, start.y, start.z);
    instanceEnd.setXYZ(0, end.x, end.y, end.z);
    instanceStart.data.needsUpdate = true;
  }
}

function queueSnapPreview(event) {
  const mode = measureSnap.value;
  if (pickMode !== 'measure' || mode === 'surface' || mode === 'free') return;
  pendingSnap = { x: event.clientX, y: event.clientY, mode };
  render();
}

canvas.addEventListener('pointermove', event => {
  if (event.buttons || event.pointerType === 'touch') clearSnapPreview();
  else queueSnapPreview(event);
});
canvas.addEventListener('pointerleave', clearSnapPreview);
canvas.addEventListener('pointercancel', clearSnapPreview);
canvas.addEventListener('wheel', queueSnapPreview, { passive: true });

let down;
canvas.addEventListener('pointerdown', event => {
  down = event.isPrimary && event.button === 0 ? [event.clientX, event.clientY] : undefined;
});
canvas.addEventListener('pointerup', event => {
  if (!models.length || !down || event.button !== 0 || Math.hypot(event.clientX - down[0], event.clientY - down[1]) > 4) return;
  const rect = setRay(event.clientX, event.clientY);
  const snap = measureSnap.value;
  if (pickMode === 'measure' && snap === 'free') {
    // Pick on a plane parallel to the screen through the first point or the orbit target.
    const normal = camera.getWorldDirection(new THREE.Vector3());
    measurePlane.setFromNormalAndCoplanarPoint(normal, measurePoints[0] ?? controls.target);
    const point = raycaster.ray.intersectPlane(measurePlane, new THREE.Vector3());
    if (point) addMeasurePoint(point);
    return;
  }
  if (pickMode === 'section') {
    const point = pickGuide(rect);
    if (point) {
      setCutPosition(point[axis]);
      return;
    }
  }
  if (pickMode === 'measure') {
    const exactPreview = previewSnap?.mode === snap && previewSnap.x === event.clientX && previewSnap.y === event.clientY;
    const feature = exactPreview ? previewSnap.feature : measurementFeature(snap);
    clearSnapPreview();
    if (feature) addMeasurePoint(feature.point);
    return;
  }
  const hit = modelHit(pickMode !== 'section');
  if (pickMode === 'section') {
    if (hit) setCutPosition(hit.point[axis]);
    return;
  }
  if (hit) {
    const entry = hit.object === sectionCap ? sectionFaceOwners[hit.faceIndex] : meshParts.get(hit.object);
    select(entry);
    entry.button.scrollIntoView({ block: 'nearest' });
  } else if (selected) select(undefined);
});

document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || $('viewer-workspace').hidden) return;
  if (pickMode) setPickMode(undefined);
  else if (selected) select(undefined);
});

function setAxis(value) {
  axis = value;
  if (axis === 'off' && pickMode === 'section') setPickMode(undefined);
  for (const button of $('axes').querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset.axis === axis));
  updateCut();
  updatePickHint();
  updateAppearance();
}

for (const button of document.querySelectorAll('[data-view]')) button.addEventListener('click', () => fit(directions[button.dataset.view]));
for (const button of $('axes').querySelectorAll('button')) button.addEventListener('click', () => setAxis(button.dataset.axis));
$('fit').addEventListener('click', () => fit());
$('palette').addEventListener('change', updateAppearance);
$('mode').addEventListener('change', () => { updateAppearance(); updateEdges(); });
$('cut').addEventListener('input', () => {
  if (pickMode === 'section') setPickMode(undefined);
  else updateCut();
});
$('coordinate').addEventListener('change', event => setCutPosition(event.target.valueAsNumber / 1000));
$('coordinate').addEventListener('keydown', event => {
  if (event.key === 'Enter') event.target.blur();
});
$('flip').addEventListener('change', () => updateCut());
$('view-section').addEventListener('click', () => {
  const direction = plane.normal.clone().negate();
  if (axis === 'y') direction.z = 0.000001;
  fit(direction);
});
$('pick-section').addEventListener('click', () => setPickMode(pickMode === 'section' ? undefined : 'section'));
$('measure').addEventListener('click', () => {
  const mode = pickMode === 'measure' ? undefined : 'measure';
  measurePoints.length = 0;
  setPickMode(mode);
  updateMeasurement();
});
measureSnap.addEventListener('change', () => {
  clearSnapPreview();
  updatePickHint();
  render();
});
$('measure-coordinates').addEventListener('submit', event => {
  event.preventDefault();
  if (pickMode !== 'measure' || $('measure-snap').value !== 'free') return;
  const values = [...event.currentTarget.querySelectorAll('input')].map(input => input.valueAsNumber / 1000);
  if (values.every(value => Number.isFinite(Math.fround(value)))) addMeasurePoint(new THREE.Vector3(...values));
});
$('clear-measurement').addEventListener('click', () => {
  measurePoints.length = 0;
  if (pickMode === 'measure') setPickMode(undefined);
  updateMeasurement();
});
$('show-all').addEventListener('click', () => {
  for (const part of leaves) part.visible = true;
  updateVisibility();
});
$('isolate').addEventListener('click', () => {
  for (const part of leaves) part.visible = selected.parts.includes(part);
  updateVisibility();
});
$('color').addEventListener('input', event => {
  for (const part of selected.parts) part.override = new THREE.Color(event.target.value);
  updateAppearance();
});
$('reset-color').addEventListener('click', () => {
  for (const part of selected.parts) part.override = undefined;
  updateAppearance();
});
$('remove-model').addEventListener('click', () => {
  if (!selected?.model) return;
  removeModel(selected.model);
  selected = undefined;
  measurePoints.length = 0;
  setPickMode(undefined);
  updateMeasurement();
  bounds.setFromObject(root);
  bounds.getBoundingSphere(sphere);
  refreshModels(!models.length);
});
// Share of the overall bar per stage. Reading, transfer and writing report no
// percentage from OpenCascade, so they show a busy stripe within their share.
const conversionStages = [
  ['upload', 'Uploading', 0.04],
  ['read', 'Reading STEP', 0.38],
  ['transfer', 'Transferring assembly', 0.16],
  ['mesh', 'Meshing surfaces', 0.28],
  ['write', 'Writing GLB', 0.07],
  ['download', 'Receiving model', 0.02],
  ['open', 'Opening model', 0.05],
];

function conversionProgress(name) {
  const panel = $('convert-progress');
  const bar = $('convert-bar');
  const started = performance.now();
  let stage = 'upload';
  let fraction = 0;
  let done = false;
  const clock = ms => {
    const seconds = Math.floor(ms / 1000);
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  };
  const render = () => {
    const index = Math.max(0, conversionStages.findIndex(([key]) => key === stage));
    const [, label, share] = conversionStages[index];
    const before = conversionStages.slice(0, index).reduce((sum, [, , value]) => sum + value, 0);
    const known = typeof fraction === 'number' && Number.isFinite(fraction);
    const overall = Math.min(1, before + share * (known ? Math.min(Math.max(fraction, 0), 1) : 0));
    $('convert-stage').textContent = known ? `${label} · ${Math.round(fraction * 100)}%` : `${label}…`;
    $('convert-percent').textContent = `${Math.round(overall * 100)}%`;
    $('convert-step').textContent = `Step ${index + 1} of ${conversionStages.length}`;
    $('convert-elapsed').textContent = `${clock(performance.now() - started)} elapsed`;
    bar.firstElementChild.style.width = `${overall * 100}%`;
    bar.classList.toggle('busy', !known);
    bar.setAttribute('aria-valuenow', String(Math.round(overall * 100)));
    bar.setAttribute('aria-valuetext', $('convert-stage').textContent);
  };
  const poll = async () => {
    while (!done) {
      try {
        const state = await (await fetch('/api/progress', { cache: 'no-store' })).json();
        if (!done && state.active && ['upload', 'read', 'transfer', 'mesh', 'write'].includes(stage)) {
          stage = state.stage;
          fraction = state.fraction;
        }
      } catch {
        // Older converters have no progress endpoint; the bar keeps its last state.
      }
      if (!done) render();
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  };
  $('convert-name').textContent = `Converting ${name}`;
  panel.hidden = false;
  render();
  poll();
  return {
    set(next, value) {
      stage = next;
      fraction = value;
      render();
    },
    stop() {
      done = true;
      panel.hidden = true;
    },
  };
}

async function openModel(file, append) {
  if (/\.(glb|stl)$/i.test(file.name)) {
    return load(URL.createObjectURL(file), file.name, true, undefined, append);
  }
  if (!/\.st(e)?p$/i.test(file.name)) {
    status.hidden = false;
    status.textContent = 'Select a GLB, STEP, STP, or STL file.';
    return;
  }
  ++request;
  const controller = new AbortController();
  stepConversion = controller;
  $('cancel-conversion').hidden = false;
  status.hidden = true;
  const progress = conversionProgress(file.name);
  try {
    const response = await convertCad('step', file, controller.signal);
    progress.set('download');
    const blob = await response.blob();
    $('cancel-conversion').hidden = true;
    progress.set('open', 0);
    const model = await load(URL.createObjectURL(blob), file.name, true, fraction => progress.set('open', fraction), append);
    if (model) {
      convertedModel = { model, blob, name: file.name.replace(/\.[^.]+$/, '.glb') };
      $('save-converted').hidden = false;
    }
    return model;
  } catch (error) {
    status.hidden = false;
    status.textContent = controller.signal.aborted ? 'STEP conversion canceled.' : `Could not convert ${file.name}. ${error.message}`;
  } finally {
    progress.stop();
    stepConversion = undefined;
    $('cancel-conversion').hidden = true;
  }
}

const modelInputs = [$('file'), $('add-models')];
for (const input of modelInputs) input.addEventListener('change', async () => {
  const files = [...input.files];
  input.value = '';
  if (!files.length || modelInputs.some(field => field.disabled)) return;
  for (const field of modelInputs) field.disabled = true;
  const errors = [];
  try {
    for (const file of files) {
      if (!await openModel(file, input.id === 'add-models')) errors.push(status.textContent);
    }
    if (errors.length) {
      status.textContent = errors.join(' ');
      status.hidden = false;
    }
  } finally {
    for (const field of modelInputs) field.disabled = false;
  }
});
$('cancel-conversion').addEventListener('click', () => stepConversion?.abort());
$('save-converted').addEventListener('click', () => {
  if (convertedModel) saveFile(convertedModel.blob, convertedModel.name);
});

for (const input of modelInputs) input.disabled = false;
load('./model.glb', 'model.glb');
