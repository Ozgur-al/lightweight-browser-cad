import { Box2, Matrix4, Plane, ShapeUtils, Vector2, Vector3 } from 'three';

export function appendSectionSegments(mesh, plane, positions) {
  const { geometry } = mesh;
  const { index, attributes: { position } } = geometry;
  if (!geometry.boundingBox) geometry.computeBoundingBox();
  const localPlane = new Plane();
  const inverse = new Matrix4();
  const world = new Matrix4();
  const vertices = [new Vector3(), new Vector3(), new Vector3()];
  const endpoints = [new Vector3(), new Vector3()];
  const distances = [0, 0, 0];
  const count = index?.count ?? position.count;
  for (let instance = 0; instance < (mesh.isInstancedMesh ? mesh.count : 1); instance++) {
    if (mesh.isInstancedMesh) mesh.getMatrixAt(instance, world).premultiply(mesh.matrixWorld);
    else world.copy(mesh.matrixWorld);
    localPlane.copy(plane).applyMatrix4(inverse.copy(world).invert());
    if (!localPlane.intersectsBox(geometry.boundingBox)) continue;
    for (let i = 0; i < count; i += 3) {
      for (let j = 0; j < 3; j++) {
        mesh.getVertexPosition(index ? index.getX(i + j) : i + j, vertices[j]);
        distances[j] = localPlane.distanceToPoint(vertices[j]);
      }
      const min = Math.min(distances[0], distances[1], distances[2]);
      const max = Math.max(distances[0], distances[1], distances[2]);
      if (min > 0 || max < 0 || min === max) continue;
      let intersections = 0;
      for (let j = 0; j < 3; j++) {
        const next = (j + 1) % 3;
        const start = distances[j];
        const end = distances[next];
        if (start === 0) endpoints[intersections++].copy(vertices[j]);
        else if (start * end < 0) endpoints[intersections++].lerpVectors(vertices[j], vertices[next], start / (start - end));
      }
      if (intersections !== 2 || endpoints[0].equals(endpoints[1])) continue;
      for (const point of endpoints) {
        point.applyMatrix4(world);
        positions.push(point.x, point.y, point.z);
      }
    }
  }
}

function contains(contour, point) {
  let inside = false;
  for (let i = 0, j = contour.length - 1; i < contour.length; j = i++) {
    const a = contour[i], b = contour[j];
    if ((a.y > point.y) !== (b.y > point.y) && point.x < a.x + (b.x - a.x) * (point.y - a.y) / (b.y - a.y)) {
      inside = !inside;
    }
  }
  return inside;
}

function ringsFromEdges(points, neighbors, tolerance) {
  const tips = [];
  for (let i = 0; i < points.length; i++) if (neighbors[i].size === 1) tips.push(i);
  // Remove open tails from the fill graph. The viewer still draws their outlines.
  for (const tip of tips) {
    const [end] = neighbors[tip];
    if (end === undefined) continue;
    neighbors[tip].clear();
    neighbors[end].delete(tip);
    if (neighbors[end].size === 1) tips.push(end);
  }

  const edges = neighbors.map((adjacent, from) => [...adjacent].map(to => ({ to, used: false })).sort((a, b) => {
    const p = points[from];
    return Math.atan2(points[a.to].y - p.y, points[a.to].x - p.x) - Math.atan2(points[b.to].y - p.y, points[b.to].x - p.x);
  }));
  const rings = [];
  for (let start = 0; start < points.length; start++) for (const first of edges[start]) {
    const contour = [];
    let from = start;
    let edge = first;
    // Following the clockwise edge after the reverse edge keeps the same face on the left.
    while (!edge.used) {
      edge.used = true;
      contour.push(points[from]);
      const next = edges[edge.to];
      const reverse = next.findIndex(candidate => candidate.to === from);
      from = edge.to;
      edge = next[(reverse + next.length - 1) % next.length];
    }
    const area = ShapeUtils.area(contour);
    if (area > tolerance ** 2) rings.push({ contour, area, bounds: new Box2().setFromPoints(contour), holes: [], filled: true });
  }
  return rings;
}

function intersects(a, b, c, d) {
  if (Math.max(a.x, b.x) < Math.min(c.x, d.x) || Math.max(c.x, d.x) < Math.min(a.x, b.x) ||
      Math.max(a.y, b.y) < Math.min(c.y, d.y) || Math.max(c.y, d.y) < Math.min(a.y, b.y)) return false;
  const turn = (p, q, r) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
  return turn(a, b, c) * turn(a, b, d) <= 0 && turn(c, d, a) * turn(c, d, b) <= 0;
}

function encloses(outer, inner) {
  if (!outer.bounds.containsBox(inner.bounds) || !contains(outer.contour, inner.contour[0])) return false;
  // A loop that crosses or touches the outer boundary is a separate face, even if one point lies inside.
  for (let i = 0; i < inner.contour.length; i++) {
    const a = inner.contour[i], b = inner.contour[(i + 1) % inner.contour.length];
    for (let j = 0; j < outer.contour.length; j++) {
      const c = outer.contour[j], d = outer.contour[(j + 1) % outer.contour.length];
      if (intersects(a, b, c, d)) return false;
    }
  }
  return true;
}

function indexRings(rings) {
  const bounds = new Box2();
  for (const ring of rings) bounds.union(ring.bounds);
  if (rings.length <= 8) return { bounds, rings };
  const axis = bounds.max.x - bounds.min.x >= bounds.max.y - bounds.min.y ? 'x' : 'y';
  rings.sort((a, b) => (a.bounds.min[axis] + a.bounds.max[axis]) - (b.bounds.min[axis] + b.bounds.max[axis]));
  const middle = Math.floor(rings.length / 2);
  return { bounds, left: indexRings(rings.slice(0, middle)), right: indexRings(rings.slice(middle)) };
}

function findParent(node, ring, parent) {
  if (!node.bounds.containsBox(ring.bounds)) return parent;
  if (!node.rings) return findParent(node.right, ring, findParent(node.left, ring, parent));
  for (const outer of node.rings) {
    if (outer.area <= ring.area || (parent && outer.area >= parent.area) || !encloses(outer, ring)) continue;
    parent = outer;
  }
  return parent;
}

export function appendSectionFaces(segments, axis, cut, faces) {
  if (!segments.length) return;
  const normal = typeof axis === 'string' ? new Vector3().setComponent('xyz'.indexOf(axis), 1) : axis;
  const origin = new Vector3().fromArray(segments);
  origin.addScaledVector(normal, cut - origin.dot(normal));
  const u = (Math.abs(normal.z) > 0.9 ? new Vector3(0, 1, 0) : new Vector3(0, 0, 1)).cross(normal).normalize();
  const v = new Vector3().crossVectors(normal, u);
  const projected = [];
  const point = new Vector3();
  let span = 0;
  for (let i = 0; i < segments.length; i += 3) {
    point.fromArray(segments, i).sub(origin);
    const x = point.dot(u), y = point.dot(v);
    projected.push(x, y);
    span = Math.max(span, Math.abs(x), Math.abs(y));
  }
  const tolerance = Math.max(span * 1e-8, 1e-10);
  const vertices = new Map();
  const points = [];
  const neighbors = [];
  function vertex(offset) {
    const x = projected[offset], y = projected[offset + 1];
    const key = `${Math.round(x / tolerance)},${Math.round(y / tolerance)}`;
    if (!vertices.has(key)) {
      vertices.set(key, points.length);
      points.push(new Vector2(x, y));
      neighbors.push(new Set());
    }
    return vertices.get(key);
  }
  for (let i = 0; i < projected.length; i += 4) {
    const a = vertex(i), b = vertex(i + 2);
    if (a === b) continue;
    neighbors[a].add(b);
    neighbors[b].add(a);
  }

  const rings = ringsFromEdges(points, neighbors, tolerance);
  if (!rings.length) return;
  const index = indexRings([...rings]);
  rings.sort((a, b) => b.area - a.area);
  for (const ring of rings) {
    const parent = findParent(index, ring);
    if (!parent) continue;
    ring.filled = !parent.filled;
    if (!ring.filled) parent.holes.push(ring.contour);
  }
  for (const { filled, contour, holes } of rings) {
    if (!filled) continue;
    const triangles = ShapeUtils.triangulateShape(contour, holes);
    const ringVertices = contour.concat(...holes);
    for (const triangle of triangles) for (const index of triangle) {
      const vertex = ringVertices[index];
      point.copy(origin).addScaledVector(u, vertex.x).addScaledVector(v, vertex.y);
      faces.push(point.x, point.y, point.z);
    }
  }
}
