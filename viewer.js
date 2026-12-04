import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { convertCad, saveFile } from './cad-client.js';
import { appendSectionFaces, appendSectionSegments } from './section-geometry.js';
import { alignPointTriples, circleThrough, faceClearance } from './inspection-geometry.js';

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
const historyList = $('history-list');
let measurement;
let measurementError;
let firstFace;
let alignment;
const measurePlane = new THREE.Plane();
const measureGeometry = new THREE.BufferGeometry().setFromPoints(Array.from({ length: 6 }, () => new THREE.Vector3()));
const measureLineGeometry = new THREE.BufferGeometry().setFromPoints([guideStart, guideEnd]);
const measureLine = new THREE.Line(measureLineGeometry, new THREE.LineBasicMaterial({ ...overlay, color: '#ffd489' }));
const measureMarkers = new THREE.Points(measureGeometry, new THREE.PointsMaterial({ ...overlay, color: '#ffd489', size: 7, sizeAttenuation: false }));
const snapColor = '#76efff';
const snapMarker = new THREE.Points(new THREE.BufferGeometry().setFromPoints([guideStart]),
  new THREE.PointsMaterial({ ...overlay, color: snapColor, size: 11, sizeAttenuation: false }));
const snapEdge = new LineSegments2(new LineSegmentsGeometry().setPositions([0, 0, 0, 0, 0, 0]),
  new LineMaterial({ ...overlay, color: snapColor, linewidth: 4 }));
const sectionEdges = new LineSegments2(new LineSegmentsGeometry(),
  new LineMaterial({ color: '#ffe0ab', linewidth: 1.5, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 }));
const sectionCapMaterial = new THREE.MeshBasicMaterial({ color: '#e9a653', side: THREE.DoubleSide,
  polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2 });
const sectionCap = new THREE.Mesh(new THREE.BufferGeometry(), []);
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
let groupedParts = new Set();
const assemblyGroups = new Map();
let explodeBase;
let explodeDrag;
let axis = 'off';
const cutNormal = new THREE.Vector3(1, 0, 0);
let cutPosition = 0;
let faceCutOrigin;
let cutDrag;
let frameRadius = 1;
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
let orbitDrag;
const orbitShift = new THREE.Vector3();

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
  if (orbitDrag?.point) {
    // OrbitControls rotates around its screen-center target. Translate its view so
    // the picked point keeps the same camera-space position throughout the drag.
    orbitShift.copy(orbitDrag.offset).applyQuaternion(camera.quaternion).add(camera.position).negate().add(orbitDrag.point);
    camera.position.add(orbitShift);
    controls.target.add(orbitShift);
    camera.updateMatrixWorld();
  }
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
  const halfHeight = 1.08 * frameRadius / Math.min(1, aspect);
  camera.top = halfHeight;
  camera.bottom = -halfHeight;
  camera.right = halfHeight * aspect;
  camera.left = -camera.right;
  camera.updateProjectionMatrix();
}

function fit(direction = camera.position.clone().sub(controls.target), frame = sphere) {
  if (!models.length) return;
  orbitDrag = undefined;
  frameRadius = Math.max(frame.radius, 1e-6);
  const facing = direction.clone().normalize();
  const depth = sphere.center.clone().sub(frame.center).dot(facing);
  const distance = Math.max(3 * frameRadius, depth + sphere.radius + frameRadius);
  controls.target.copy(frame.center);
  camera.position.copy(frame.center).addScaledVector(facing, distance);
  camera.near = frameRadius / 3000;
  camera.far = distance + Math.abs(depth) + 7 * Math.max(sphere.radius, frameRadius);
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
  const clipping = axis === 'off' || pickMode === 'section' || pickMode === 'cut-face' ? [] : [plane];
  edgesMaterial.clippingPlanes = clipping;
  for (const model of models) {
    const material = model.capMaterial;
    material.opacity = model.opacity;
    const transparent = model.opacity < 1;
    if (material.transparent !== transparent) {
      material.transparent = transparent;
      material.needsUpdate = true;
    }
    material.depthWrite = !transparent;
  }
  for (const part of leaves) {
    const color = partColor(part);
    const highlight = selected?.parts.includes(part);
    const useOriginal = !part.override && $('palette').value === 'cad';
    const alpha = part.model.opacity * (ghost ? 0.24 : 1);
    for (const { material, original, emissive, opacity, transparent, depthWrite } of part.materials) {
      material.color.copy(useOriginal ? original : color);
      if (emissive) {
        material.emissive.copy(emissive);
        if (highlight) material.emissive.add(selectionTint);
      }
      material.opacity = opacity * alpha;
      if (material.transparent !== (alpha < 1 || transparent)) {
        material.transparent = alpha < 1 || transparent;
        material.needsUpdate = true;
      }
      material.depthWrite = alpha === 1 && depthWrite;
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

function cutRange() {
  const center = bounds.getCenter(new THREE.Vector3()).dot(cutNormal);
  const size = bounds.getSize(new THREE.Vector3());
  const radius = (Math.abs(cutNormal.x) * size.x + Math.abs(cutNormal.y) * size.y + Math.abs(cutNormal.z) * size.z) / 2;
  return [center - radius, center + radius];
}

function updateCut(position) {
  clearSnapPreview();
  const active = axis !== 'off' && models.length > 0;
  $('coordinate').disabled = !active;
  $('cut').disabled = !active;
  $('flip').disabled = !active;
  $('pick-section').disabled = !active;
  $('cut-from-face').disabled = !models.length;
  $('view-section').disabled = !active;
  $('slice-only').disabled = !active;
  $('cut-angles').hidden = axis !== 'angled';
  $('coordinate-label').textContent = faceCutOrigin !== undefined ? 'Offset from face (mm)' : axis === 'angled' ? 'Normal offset (mm)' : 'Coordinate (mm)';
  root.visible = !active || !$('slice-only').checked || ['section', 'cut-face', 'align'].includes(pickMode) || !!cutDrag;
  for (const option of $('measure-snap').querySelectorAll('[data-section]')) option.disabled = !active;
  if (!active && $('measure-snap').selectedOptions[0]?.disabled) $('measure-snap').value = 'surface';
  guide.visible = active && pickMode === 'section';
  if (!active) {
    $('coordinate').value = '';
    return;
  }
  cutNormal.set(0, 0, 0);
  if (axis === 'angled') {
    const azimuth = THREE.MathUtils.degToRad($('cut-azimuth').valueAsNumber || 0);
    const elevation = THREE.MathUtils.degToRad(THREE.MathUtils.clamp($('cut-elevation').valueAsNumber || 0, -90, 90));
    cutNormal.set(Math.cos(elevation) * Math.cos(azimuth), Math.sin(elevation), Math.cos(elevation) * Math.sin(azimuth)).normalize();
  } else cutNormal[axis] = 1;
  const [min, max] = cutRange();
  if (position !== undefined && max > min) $('cut').value = 1000 * THREE.MathUtils.clamp((position - min) / (max - min), 0, 1);
  cutPosition = THREE.MathUtils.lerp(min, max, Number($('cut').value) / 1000);
  const sign = $('flip').checked ? -1 : 1;
  if (plane.normal.dot(cutNormal) * sign < 1 - 1e-12 || plane.constant !== -sign * cutPosition) invalidateSectionEdges();
  plane.normal.copy(cutNormal).multiplyScalar(sign);
  plane.constant = -sign * cutPosition;
  $('coordinate').value = Number(((cutPosition - (faceCutOrigin ?? 0)) * 1000).toFixed(3));
  if (guide.visible) {
    bounds.getCenter(guideStart);
    const center = guideStart.dot(cutNormal);
    guideEnd.copy(guideStart).addScaledVector(cutNormal, max - center);
    guideStart.addScaledVector(cutNormal, min - center);
    guide.geometry.setFromPoints([guideStart, guideEnd]);
    guide.material.color.set(axisColors[axis] ?? '#ffd489');
  }
  render();
}

function setCutPosition(position) {
  const [min, max] = cutRange();
  const span = max - min;
  if (Number.isFinite(position) && span > 0) {
    $('cut').value = 1000 * THREE.MathUtils.clamp((position - min) / span, 0, 1);
  }
  if (Number.isFinite(position) && pickMode === 'section') setPickMode(undefined);
  else updateCut();
}

function updateMeasurement() {
  const points = alignment?.points ?? measurePoints;
  const count = points.length;
  measureGeometry.setFromPoints(points);
  measureGeometry.setDrawRange(0, count);
  if (measurement?.line) measureLineGeometry.setFromPoints(measurement.line);
  measureLine.visible = !!measurement?.line;
  measureMarkers.visible = count > 0;
  $('clear-measurement').hidden = count === 0;
  updatePickHint();
  render();
}

function clearMeasurement() {
  measurePoints.length = 0;
  measurement = measurementError = firstFace = undefined;
}

function recordMeasurement(result) {
  const item = document.createElement('li');
  const reading = document.createElement('span');
  reading.textContent = `${result.label} ${(result.distance * 1000).toFixed(3)} mm`;
  const context = document.createElement('small');
  context.textContent = models.map(model => model.name).join(', ');
  item.append(reading, document.createElement('br'), context);
  historyList.prepend(item);
  updateHistoryState();
}

function updateHistoryState() {
  const count = historyList.childElementCount;
  $('history-count').textContent = count ? `(${count})` : '';
  $('history-empty').hidden = count > 0;
  $('clear-history').disabled = count === 0;
}

$('clear-history').addEventListener('click', () => {
  historyList.replaceChildren();
  updateHistoryState();
});

function updatePickHint() {
  const hint = $('pick-hint');
  const measuring = pickMode === 'measure';
  const snap = $('measure-snap').value;
  const kind = $('measure-kind').value;
  $('measure-coordinates').hidden = !measuring || kind === 'clearance' || snap !== 'free';
  if (pickMode === 'section') {
    hint.textContent = `Click the ${axis.toUpperCase()} guide or a point on the model.`;
  } else if (pickMode === 'cut-face') {
    hint.textContent = 'Click a flat face to start a cut. A positive offset moves into the model.';
  } else if (alignment) {
    const count = alignment.points.length;
    hint.textContent = alignment.error ?? `Pick vertex ${count % 3 + 1} of 3 on the ${count < 3 ? 'moving model' : 'reference model'}.`;
  } else if (measuring) {
    const next = measurePoints.length ? 'second' : 'first';
    const targets = { surface: 'on the model', edge: 'near a mesh edge', vertex: 'near a mesh vertex',
      'section-edge': 'near a cut edge', 'section-plane': 'on the section plane', free: 'in the view plane or enter X, Y, Z' };
    if (kind === 'clearance') hint.textContent = `Pick the ${next} planar face.`;
    else if (kind === 'diameter' || kind === 'centers') {
      const circle = kind === 'centers' ? ` on circle ${Math.floor(measurePoints.length / 3) + 1} of 2` : ' on the rim';
      hint.textContent = `Pick point ${measurePoints.length % 3 + 1} of 3${circle}.`;
    } else hint.textContent = `Pick the ${next} point ${targets[snap]}.`;
    if (measurementError) hint.textContent = `${measurementError} ${hint.textContent}`;
  } else if (measurement) {
    hint.textContent = `${measurement.label} ${(measurement.distance * 1000).toFixed(3)} mm`;
  } else {
    hint.textContent = '';
  }
  hint.hidden = !hint.textContent;
}

function setPickMode(mode) {
  if (pickMode === 'measure' && !measurement) {
    clearMeasurement();
    updateMeasurement();
  }
  const leavingAlignment = mode !== 'align' && !!alignment;
  if (leavingAlignment) alignment = undefined;
  pickMode = mode;
  $('measure').setAttribute('aria-pressed', String(mode === 'measure'));
  $('pick-section').setAttribute('aria-pressed', String(mode === 'section'));
  $('cut-from-face').setAttribute('aria-pressed', String(mode === 'cut-face'));
  $('align-model').setAttribute('aria-pressed', String(mode === 'align'));
  renderer.domElement.classList.toggle('picking', !!mode);
  updateCut();
  updatePickHint();
  updateAppearance();
  if (leavingAlignment) updateMeasurement();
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

function addMeasurePoint(point, normal) {
  const kind = $('measure-kind').value;
  measurementError = undefined;
  if (kind === 'clearance') {
    if (!normal) return;
    if (firstFace) {
      const result = faceClearance(firstFace, { point, normal });
      if (!result) {
        measurementError = 'Choose a face parallel to the first.';
        updatePickHint();
        return;
      }
      measurement = { label: 'Clearance', distance: result.distance, line: [result.start, point] };
    } else firstFace = { point, normal };
  }
  measurePoints.push(point);
  if (kind === 'distance' && measurePoints.length === 2) {
    measurement = { label: 'Distance', distance: measurePoints[0].distanceTo(point), line: [...measurePoints] };
  }
  if ((kind === 'diameter' || kind === 'centers') && measurePoints.length % 3 === 0) {
    const circle = circleThrough(measurePoints.slice(-3));
    if (!circle) {
      measurePoints.splice(-3);
      measurementError = 'The three rim points must be distinct and non-collinear.';
    } else if (kind === 'diameter') {
      measurement = { label: 'Diameter', distance: 2 * circle.radius,
        line: [point, circle.center.clone().multiplyScalar(2).sub(point)] };
    } else if (measurePoints.length === 6) {
      const first = circleThrough(measurePoints.slice(0, 3));
      measurement = { label: 'Center distance', distance: first.center.distanceTo(circle.center), line: [first.center, circle.center] };
    }
  }
  if (measurement) {
    recordMeasurement(measurement);
    setPickMode(undefined);
  }
  updateMeasurement();
}

function faceNormal(hit) {
  if (!hit?.face) return;
  if (hit.object === sectionCap) return plane.normal.clone();
  const world = hit.object.matrixWorld.clone();
  if (hit.instanceId !== undefined) {
    const instance = new THREE.Matrix4();
    hit.object.getMatrixAt(hit.instanceId, instance);
    world.multiply(instance);
  }
  return hit.face.normal.clone().applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(world));
}

function cutFromFace(hit) {
  const normal = faceNormal(hit);
  if (!normal) return;
  if (normal.dot(raycaster.ray.direction) < 0) normal.negate();
  $('cut-azimuth').value = THREE.MathUtils.radToDeg(Math.atan2(normal.z, normal.x));
  $('cut-elevation').value = THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(normal.y, -1, 1)));
  $('flip').checked = false;
  setPickMode(undefined);
  setAxis('angled');
  faceCutOrigin = hit.point.dot(cutNormal);
  updateCut(faceCutOrigin);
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
  const active = axis !== 'off' && !['section', 'cut-face'].includes(pickMode) && !cutDrag && !explodeDrag && models.length > 0;
  if (!active) {
    sectionEdges.visible = false;
    sectionCap.visible = false;
    return;
  }
  if (sectionEdgesDirty) {
    const positions = [];
    const faces = [];
    const groups = [];
    sectionFaceOwners = [];
    for (const part of leaves) {
      if (!part.visible) continue;
      const start = positions.length;
      for (const mesh of part.meshes) appendSectionSegments(mesh, plane, positions);
      const firstVertex = faces.length / 3;
      appendSectionFaces(positions.slice(start), cutNormal, cutPosition, faces);
      if (faces.length / 3 > firstVertex) groups.push([firstVertex, faces.length / 3 - firstVertex, models.indexOf(part.model)]);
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
    for (const group of groups) sectionCap.geometry.addGroup(...group);
    sectionCap.material = models.map(model => model.capMaterial);
    sectionEdgesDirty = false;
  }
  sectionEdges.visible = sectionEdges.geometry.instanceCount > 0;
  sectionCap.visible = sectionCap.geometry.attributes.position.count > 0;
}

function select(entry) {
  if (alignment && entry !== selected) setPickMode(undefined);
  selected = entry;
  $('inspector').hidden = !entry;
  $('remove-model').hidden = !entry?.model;
  $('model-placement').hidden = !entry?.model;
  if (entry?.model) updatePlacementFields(entry.model);
  if (entry) $('selected-name').textContent = entry.name;
  updateGroupControls();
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
  const container = new THREE.Group();
  container.add(scene);
  const model = { scene: container, name, parts, meshParts, triangles, opacity: 1, capMaterial: sectionCapMaterial.clone() };
  for (const part of parts) part.model = model;
  model.entry = { name, originalName: name, children: hierarchy, parts, model };
  return model;
}

function renderTree() {
  entries = [];

  function renderList(nodes) {
    const list = document.createElement('ul');
    for (const entry of nodes) {
      const item = document.createElement('li');
      entry.item = item;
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
      entry.button.addEventListener('click', event => {
        if (event.ctrlKey || event.metaKey) toggleGroupedParts(entry);
        else select(entry);
      });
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

function filterAssembly() {
  const query = $('assembly-search').value.trim().toLocaleLowerCase();
  const matches = new Set();
  function visit(entry, parentMatches) {
    const named = entry.name.toLocaleLowerCase().includes(query) || entry.originalName.toLocaleLowerCase().includes(query);
    const included = parentMatches || named;
    if (included && query) for (const part of entry.parts) matches.add(part);
    const descendants = entry.children.map(child => visit(child, included));
    const visible = included || descendants.includes(true);
    entry.item.hidden = !visible;
    return visible;
  }
  for (const model of models) visit(model.entry, false);
  $('assembly-no-matches').hidden = !query || matches.size > 0;
  $('group-matches').disabled = !matches.size;
  return matches;
}

function updateGroupControls() {
  for (const entry of entries) entry.button.toggleAttribute('data-group-selected', entry.parts.every(part => groupedParts.has(part)));
  const count = groupedParts.size;
  $('group-count').textContent = `${count} ${count === 1 ? 'component' : 'components'} selected`;
  $('group-toggle').disabled = !selected;
  $('group-toggle').textContent = selected?.parts.every(part => groupedParts.has(part)) ? 'Remove from selection' : 'Add to selection';
  for (const id of ['group-hide', 'group-isolate', 'group-clear', 'group-name', 'group-save']) $(id).disabled = !count;
  const list = $('group-list');
  const previous = list.value;
  list.replaceChildren(...[...assemblyGroups.keys()].map(name => new Option(name, name)));
  if (assemblyGroups.has(previous)) list.value = previous;
  for (const id of ['group-list', 'group-load', 'group-delete']) $(id).disabled = !assemblyGroups.size;
}

function toggleGroupedParts(entry) {
  if (!entry) return;
  const included = entry.parts.every(part => groupedParts.has(part));
  for (const part of entry.parts) {
    if (included) groupedParts.delete(part);
    else groupedParts.add(part);
  }
  updateGroupControls();
}

$('assembly-search').addEventListener('input', filterAssembly);
$('group-toggle').addEventListener('click', () => toggleGroupedParts(selected));
$('group-matches').addEventListener('click', () => {
  groupedParts = filterAssembly();
  updateGroupControls();
});
$('group-clear').addEventListener('click', () => {
  groupedParts.clear();
  updateGroupControls();
});
for (const id of ['group-hide', 'group-isolate']) $(id).addEventListener('click', () => {
  for (const part of leaves) {
    if (id === 'group-isolate') part.visible = groupedParts.has(part);
    else if (groupedParts.has(part)) part.visible = false;
  }
  updateVisibility();
});
$('group-save').addEventListener('click', () => {
  const name = $('group-name').value.trim();
  if (!name) {
    $('group-name').focus();
    return;
  }
  assemblyGroups.set(name, new Set(groupedParts));
  updateGroupControls();
  $('group-list').value = name;
});
$('group-load').addEventListener('click', () => {
  groupedParts = new Set(assemblyGroups.get($('group-list').value));
  updateGroupControls();
});
$('group-delete').addEventListener('click', () => {
  assemblyGroups.delete($('group-list').value);
  updateGroupControls();
});

function refreshModels(reset) {
  const cut = axis === 'off' ? undefined : cutPosition;
  leaves = models.flatMap(model => model.parts);
  const liveParts = new Set(leaves);
  groupedParts = new Set([...groupedParts].filter(part => liveParts.has(part)));
  for (const [name, members] of assemblyGroups) {
    const remaining = new Set([...members].filter(part => liveParts.has(part)));
    if (remaining.size) assemblyGroups.set(name, remaining);
    else assemblyGroups.delete(name);
  }
  meshParts = new Map(models.flatMap(model => [...model.meshParts]));
  meshes = [...meshParts.keys()];
  const format = new Intl.NumberFormat();
  const triangles = models.reduce((total, model) => total + model.triangles, 0);
  summary = models.length ? `${format.format(leaves.length)} components · ${format.format(triangles)} triangles` : '';
  renderTree();
  $('assembly-search').disabled = !models.length;
  $('explode').disabled = leaves.length < 2;
  if (reset) $('assembly-search').value = '';
  filterAssembly();
  $('filename').textContent = models.length > 1 ? `${models.length} models` : models[0]?.name ?? 'Local CAD workspace';
  $('measure').disabled = $('measure-kind').disabled = !models.length;
  $('measure-snap').disabled = !models.length || $('measure-kind').value === 'clearance';
  updateSavedViews();
  if (reset) {
    clearMeasurement();
    $('slice-only').checked = false;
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

function updatePlacementFields(model) {
  const { position, rotation } = model.scene;
  const values = [...position.toArray().map(value => value * 1000),
    ...['x', 'y', 'z'].map(key => THREE.MathUtils.radToDeg(rotation[key]))];
  [...$('model-transform').querySelectorAll('input')].forEach((input, i) => { input.value = Number(values[i].toFixed(6)); });
  $('model-opacity').value = Math.round(model.opacity * 100);
  $('align-model').disabled = models.length < 2;
  $('placement-status').hidden = true;
}

function updatePlacement() {
  bounds.setFromObject(root);
  bounds.getBoundingSphere(sphere);
  camera.far = Math.max(camera.far, camera.position.distanceTo(sphere.center) + sphere.radius * 2);
  camera.updateProjectionMatrix();
  invalidateSectionEdges();
  clearMeasurement();
  updateMeasurement();
  updateCut(cutPosition);
  render();
}

function partBounds(part, box, scratch) {
  for (const mesh of part.meshes) {
    const source = mesh.isInstancedMesh ? mesh : mesh.geometry;
    if (!source.boundingBox) source.computeBoundingBox();
    box.union(scratch.copy(source.boundingBox).applyMatrix4(mesh.matrixWorld));
  }
}

function buildExplodedPositions() {
  const shifts = new Map();
  const radius = Math.max(sphere.radius, 1e-6);
  const box = new THREE.Box3();
  const scratch = new THREE.Box3();
  for (const [index, part] of leaves.entries()) {
    box.makeEmpty();
    partBounds(part, box, scratch);
    const direction = box.getCenter(new THREE.Vector3()).sub(sphere.center);
    const distance = direction.length();
    if (distance < radius * 1e-6) {
      const elevation = 1 - 2 * (index + 0.5) / leaves.length;
      const azimuth = index * Math.PI * (3 - Math.sqrt(5));
      const ring = Math.sqrt(1 - elevation * elevation);
      direction.set(ring * Math.cos(azimuth), elevation, ring * Math.sin(azimuth));
    }
    const shift = direction.normalize().multiplyScalar(radius * 0.3 + distance * 0.7);
    for (const mesh of part.meshes) shifts.set(mesh, shift);
  }
  const transform = new THREE.Matrix3();
  return [...shifts].map(([mesh, shift]) => {
    let ancestor = mesh.parent;
    while (ancestor && !shifts.has(ancestor)) ancestor = ancestor.parent;
    // A mesh child inherits its parent's displacement. Apply only the difference in its local space.
    const offset = shift.clone();
    if (ancestor) offset.sub(shifts.get(ancestor));
    offset.applyMatrix3(transform.setFromMatrix4(mesh.parent.matrixWorld).invert());
    return { mesh, position: mesh.position.clone(), offset };
  });
}

function setExplosion(amount) {
  const value = leaves.length >= 2 ? THREE.MathUtils.clamp(amount, 0, 100) : 0;
  $('explode').value = value;
  $('reset-explode').disabled = value === 0;
  if (!value && !explodeBase) return;
  if (!explodeBase) explodeBase = buildExplodedPositions();
  for (const { mesh, position, offset } of explodeBase) mesh.position.copy(position).addScaledVector(offset, value / 100);
  if (!value) explodeBase = undefined;
  updatePlacement();
}

$('explode').addEventListener('pointerdown', event => {
  if (event.button === 0) explodeDrag = event.pointerId;
});
$('explode').addEventListener('input', event => {
  if (pickMode) setPickMode(undefined);
  setExplosion(event.target.valueAsNumber);
});
$('explode').addEventListener('change', () => fit());
for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, event => {
  if (explodeDrag !== event.pointerId) return;
  explodeDrag = undefined;
  render();
});
$('reset-explode').addEventListener('click', () => {
  setExplosion(0);
  fit();
});

function pickAlignmentPoint() {
  const hit = modelHit();
  if (!hit) return;
  const { model, points } = alignment;
  const owner = meshParts.get(hit.object).parts[0].model;
  if (points.length < 3 ? owner !== model : owner === model || (alignment.reference && owner !== alignment.reference)) {
    alignment.error = points.length < 3 ? 'Pick a vertex on the selected moving model.' : 'Pick the corresponding vertex on the reference model.';
    updatePickHint();
    return;
  }
  const feature = snapFeature(hit, 'vertex');
  if (!feature) return;
  if (points.length === 3) alignment.reference = owner;
  alignment.error = undefined;
  points.push(feature.point);
  if (points.length === 6) {
    const transform = alignPointTriples(points.slice(0, 3), points.slice(3));
    const tolerance = Math.max(0.00005, points[0].distanceTo(points[1]) * 0.01);
    if (!transform || transform.error > tolerance) {
      points.length = 0;
      alignment.reference = undefined;
      alignment.error = 'Match three non-collinear vertices in the same order. Start again with the moving model.';
      updateMeasurement();
      return;
    }
    model.scene.position.applyQuaternion(transform.rotation).add(transform.translation);
    model.scene.quaternion.premultiply(transform.rotation);
    setPickMode(undefined);
    updatePlacementFields(model);
    updatePlacement();
    measurement = { label: 'Alignment residual', distance: transform.error };
  }
  updateMeasurement();
}

const viewStorageKey = 'cad-viewer-saved-views-v1';

function sceneKey() {
  return JSON.stringify(models.map(model => [model.identity, model.triangles, model.parts.length]));
}

function readSavedViews() {
  try {
    const data = JSON.parse(localStorage.getItem(viewStorageKey) ?? '[]');
    return Array.isArray(data) ? data.filter(view => typeof view?.name === 'string' && typeof view.key === 'string') : [];
  } catch { return []; }
}

function viewStatus(message = '') {
  $('view-status').textContent = message;
  $('view-status').hidden = !message;
}

function updateSavedViews(name) {
  const key = sceneKey();
  const options = readSavedViews().filter(view => view.key === key);
  const list = $('saved-views');
  const previous = name ?? list.value;
  list.replaceChildren(...options.map(view => new Option(view.name, view.name)));
  if (options.some(view => view.name === previous)) list.value = previous;
  list.disabled = $('restore-view').disabled = $('delete-view').disabled = !options.length;
  $('view-name').disabled = $('save-view').disabled = !models.length;
}

function writeSavedViews(views, name, message) {
  try {
    localStorage.setItem(viewStorageKey, JSON.stringify(views));
    updateSavedViews(name);
    viewStatus(message);
  } catch {
    viewStatus('Saved views are unavailable in this browser.');
  }
}

$('save-view').addEventListener('click', () => {
  const name = $('view-name').value.trim();
  if (!name) { viewStatus('Enter a name for this view.'); return; }
  const key = sceneKey();
  const view = {
    name, key, axis, cutPosition, faceCutOrigin, explode: $('explode').valueAsNumber, frameRadius, zoom: camera.zoom,
    camera: camera.position.toArray(), target: controls.target.toArray(), near: camera.near, far: camera.far,
    section: ['cut-azimuth', 'cut-elevation'].map(id => $(id).value),
    flip: $('flip').checked, slice: $('slice-only').checked,
    models: models.map(model => ({
      position: model.scene.position.toArray(), rotation: model.scene.quaternion.toArray(), opacity: model.opacity,
      visible: model.parts.map(part => part.visible),
    })),
  };
  writeSavedViews([...readSavedViews().filter(item => item.key !== key || item.name !== name), view], name, `Saved ${name}.`);
});

$('restore-view').addEventListener('click', () => {
  const view = readSavedViews().find(item => item.key === sceneKey() && item.name === $('saved-views').value);
  const vector = (value, size) => Array.isArray(value) && value.length === size && value.every(Number.isFinite);
  if (!view || !Array.isArray(view.models) || view.models.length !== models.length ||
      !['off', 'x', 'y', 'z', 'angled'].includes(view.axis) || view.section?.length !== 2 ||
      !vector(view.camera, 3) || !vector(view.target, 3) ||
      ![view.frameRadius, view.zoom, view.near, view.far].every(value => Number.isFinite(value) && value > 0) ||
      !view.models.every((model, i) => vector(model?.position, 3) && vector(model.rotation, 4) &&
        Number.isFinite(model.opacity) && Array.isArray(model.visible) && model.visible.length === models[i].parts.length)) {
    viewStatus('This saved view could not be restored.');
    return;
  }
  setExplosion(0);
  models.forEach((model, index) => {
    const saved = view.models[index];
    model.scene.position.fromArray(saved.position);
    model.scene.quaternion.fromArray(saved.rotation);
    model.opacity = saved.opacity;
    model.parts.forEach((part, i) => { part.visible = saved.visible[i]; });
  });
  setPickMode(undefined);
  updatePlacement();
  if (Number.isFinite(view.explode)) setExplosion(view.explode);
  updateVisibility();
  ['cut-azimuth', 'cut-elevation'].forEach((id, index) => { $(id).value = view.section[index]; });
  $('flip').checked = view.flip;
  $('slice-only').checked = view.slice;
  setAxis(view.axis);
  if (view.axis === 'angled' && Number.isFinite(view.faceCutOrigin)) faceCutOrigin = view.faceCutOrigin;
  updateCut(view.cutPosition);
  frameRadius = view.frameRadius;
  controls.target.fromArray(view.target);
  camera.position.fromArray(view.camera);
  camera.near = view.near;
  camera.far = view.far;
  camera.zoom = view.zoom;
  updateFrustum();
  controls.update();
  if (selected?.model) updatePlacementFields(selected.model);
  viewStatus(`Restored ${view.name}.`);
  render();
});

$('delete-view').addEventListener('click', () => {
  const key = sceneKey(), name = $('saved-views').value;
  writeSavedViews(readSavedViews().filter(view => view.key !== key || view.name !== name), undefined, `Deleted ${name}.`);
});

function removeModel(model) {
  root.remove(model.scene);
  models.splice(models.indexOf(model), 1);
  dispose(model.scene);
  model.capMaterial.dispose();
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

async function load(url, name, local = false, onProgress, append = false, identity = [name]) {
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
      model.identity = identity;
    } catch (error) {
      dispose(loaded.scene);
      throw error;
    }
    const reset = !append || !models.length;
    setExplosion(0);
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
  const hits = root.visible ? raycaster.intersectObjects(meshes, false) : [];
  if (includeCap) {
    updateSectionEdges();
    if (sectionCap.visible) raycaster.intersectObject(sectionCap, false, hits);
  }
  return hits.find(result => result.object === sectionCap || axis === 'off' || pickMode === 'section' ||
    pickMode === 'cut-face' || plane.distanceToPoint(result.point) >= 0);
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
  const mode = pickMode === 'align' ? 'vertex' : measureSnap.value;
  if ((pickMode !== 'measure' && pickMode !== 'align') || mode === 'surface' || mode === 'free') return;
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
  if (models.length && down && event.pointerType !== 'touch' && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
    orbitDrag = { id: event.pointerId, x: event.clientX, y: event.clientY, pending: true };
  }
});
canvas.addEventListener('pointermove', event => {
  if (!orbitDrag?.pending || orbitDrag.id !== event.pointerId || !(event.buttons & 1)) return;
  const { x, y } = orbitDrag;
  if (event.clientX === x && event.clientY === y) return;
  orbitDrag.pending = false;
  setRay(x, y);
  const hit = modelHit(true);
  if (!hit) return;
  orbitDrag.point = hit.point;
  orbitDrag.offset = camera.worldToLocal(hit.point.clone());
}, { capture: true });
for (const eventName of ['pointerup', 'pointercancel', 'lostpointercapture']) canvas.addEventListener(eventName, event => {
  if (orbitDrag?.id === event.pointerId) orbitDrag = undefined;
});
canvas.addEventListener('pointerup', event => {
  if (!models.length || !down || event.button !== 0 || Math.hypot(event.clientX - down[0], event.clientY - down[1]) > 4) return;
  const rect = setRay(event.clientX, event.clientY);
  const snap = measureSnap.value;
  if (pickMode === 'align') {
    pickAlignmentPoint();
    return;
  }
  if (pickMode === 'cut-face') {
    cutFromFace(modelHit());
    return;
  }
  if (pickMode === 'measure' && $('measure-kind').value === 'clearance') {
    const hit = modelHit(true);
    if (hit) addMeasurePoint(hit.point, faceNormal(hit));
    return;
  }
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
      setCutPosition(point.dot(cutNormal));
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
    if (hit) setCutPosition(hit.point.dot(cutNormal));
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
  faceCutOrigin = undefined;
  axis = value;
  if (pickMode === 'cut-face' || (axis === 'off' && pickMode === 'section')) setPickMode(undefined);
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
$('coordinate').addEventListener('change', event => setCutPosition(event.target.valueAsNumber / 1000 + (faceCutOrigin ?? 0)));
$('coordinate').addEventListener('keydown', event => {
  if (event.key === 'Enter') event.target.blur();
});
$('flip').addEventListener('change', () => updateCut());
$('slice-only').addEventListener('change', () => updateCut());
for (const id of ['cut-azimuth', 'cut-elevation']) $(id).addEventListener('change', event => {
  const value = event.target.valueAsNumber || 0;
  event.target.value = id === 'cut-elevation' ? THREE.MathUtils.clamp(value, -90, 90) : value % 360;
  faceCutOrigin = undefined;
  updateCut();
});
$('cut').addEventListener('pointerdown', event => {
  if (event.button === 0) cutDrag = { id: event.pointerId };
});
for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, event => {
  if (cutDrag?.id !== event.pointerId) return;
  cutDrag = undefined;
  updateCut();
});
$('view-section').addEventListener('click', () => {
  const direction = plane.normal.clone().negate();
  if (Math.abs(direction.y) > 1 - 1e-12) direction.z = 0.000001;
  fit(direction);
});
$('pick-section').addEventListener('click', () => setPickMode(pickMode === 'section' ? undefined : 'section'));
$('cut-from-face').addEventListener('click', () => setPickMode(pickMode === 'cut-face' ? undefined : 'cut-face'));
$('measure').addEventListener('click', () => {
  const mode = pickMode === 'measure' ? undefined : 'measure';
  clearMeasurement();
  setPickMode(mode);
  updateMeasurement();
});
$('measure-kind').addEventListener('change', () => {
  const kind = $('measure-kind').value;
  measureSnap.disabled = kind === 'clearance';
  measureSnap.value = kind === 'diameter' || kind === 'centers' ? 'vertex' : 'surface';
  clearMeasurement();
  clearSnapPreview();
  updateMeasurement();
});
measureSnap.addEventListener('change', () => {
  clearSnapPreview();
  updatePickHint();
  render();
});
$('measure-coordinates').addEventListener('submit', event => {
  event.preventDefault();
  if (pickMode !== 'measure' || $('measure-kind').value === 'clearance' || $('measure-snap').value !== 'free') return;
  const values = [...event.currentTarget.querySelectorAll('input')].map(input => input.valueAsNumber / 1000);
  if (values.every(value => Number.isFinite(Math.fround(value)))) addMeasurePoint(new THREE.Vector3(...values));
});
$('clear-measurement').addEventListener('click', () => {
  clearMeasurement();
  if (pickMode === 'measure' || pickMode === 'align') setPickMode(undefined);
  updateMeasurement();
});
$('show-all').addEventListener('click', () => {
  for (const part of leaves) part.visible = true;
  updateVisibility();
});
$('fit-selection').addEventListener('click', () => {
  if (!selected) return;
  const selectionBounds = new THREE.Box3();
  const meshBounds = new THREE.Box3();
  for (const part of selected.parts) partBounds(part, selectionBounds, meshBounds);
  if (!selectionBounds.isEmpty()) fit(undefined, selectionBounds.getBoundingSphere(new THREE.Sphere()));
});
$('model-transform').addEventListener('submit', event => {
  event.preventDefault();
  const model = selected?.model;
  if (!model) return;
  const values = [...event.currentTarget.querySelectorAll('input')].map(input => input.valueAsNumber);
  if (!values.every(value => Number.isFinite(value) && Math.abs(value) <= 1e9)) {
    $('placement-status').textContent = 'Enter finite placement values with a magnitude of 1 billion or less.';
    $('placement-status').hidden = false;
    return;
  }
  const [x, y, z, rx, ry, rz] = values;
  setPickMode(undefined);
  setExplosion(0);
  model.scene.position.set(x / 1000, y / 1000, z / 1000);
  model.scene.rotation.set(...[rx, ry, rz].map(THREE.MathUtils.degToRad));
  updatePlacementFields(model);
  updatePlacement();
});
$('reset-placement').addEventListener('click', () => {
  const model = selected?.model;
  if (!model) return;
  setPickMode(undefined);
  setExplosion(0);
  model.scene.position.set(0, 0, 0);
  model.scene.quaternion.identity();
  updatePlacementFields(model);
  updatePlacement();
});
$('model-opacity').addEventListener('change', event => {
  const model = selected?.model;
  const value = event.target.valueAsNumber;
  if (!model || !Number.isFinite(value)) return;
  model.opacity = THREE.MathUtils.clamp(Math.round(value), 10, 100) / 100;
  event.target.value = Math.round(model.opacity * 100);
  updateAppearance();
});
$('align-model').addEventListener('click', () => {
  if (alignment) { setPickMode(undefined); return; }
  if (!selected?.model || models.length < 2) return;
  setPickMode(undefined);
  setExplosion(0);
  clearMeasurement();
  alignment = { model: selected.model, points: [] };
  setPickMode('align');
  updateMeasurement();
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
  setExplosion(0);
  removeModel(selected.model);
  selected = undefined;
  clearMeasurement();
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
  const identity = [file.name, file.size, file.lastModified];
  if (/\.(glb|stl)$/i.test(file.name)) {
    return load(URL.createObjectURL(file), file.name, true, undefined, append, identity);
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
    const model = await load(URL.createObjectURL(blob), file.name, true, fraction => progress.set('open', fraction), append, identity);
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
