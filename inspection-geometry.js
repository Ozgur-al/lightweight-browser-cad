import { Matrix4, Quaternion, Vector3 } from 'three';

export function circleThrough([first, second, third]) {
  const a = second.clone().sub(first);
  const b = third.clone().sub(first);
  const normal = new Vector3().crossVectors(a, b);
  const area = normal.lengthSq();
  if (area <= a.lengthSq() * b.lengthSq() * 1e-10) return;
  const center = new Vector3().crossVectors(b, normal).multiplyScalar(a.lengthSq())
    .add(new Vector3().crossVectors(normal, a).multiplyScalar(b.lengthSq())).divideScalar(2 * area).add(first);
  return { center, radius: center.distanceTo(first) };
}

export function faceClearance(first, second) {
  if (Math.abs(first.normal.dot(second.normal)) < Math.cos(Math.PI / 180)) return;
  const offset = second.point.clone().sub(first.point).dot(first.normal);
  return { distance: Math.abs(offset), start: second.point.clone().addScaledVector(first.normal, -offset) };
}

export function alignPointTriples(source, target) {
  function basis([a, b, c]) {
    const x = b.clone().sub(a).normalize();
    const direction = c.clone().sub(a).normalize();
    const z = new Vector3().crossVectors(x, direction);
    if (z.lengthSq() < 1e-10) return;
    z.normalize();
    return new Matrix4().makeBasis(x, new Vector3().crossVectors(z, x), z);
  }
  const from = basis(source);
  const to = basis(target);
  if (!from || !to) return;
  const rotation = new Quaternion().setFromRotationMatrix(to.multiply(from.transpose()));
  const translation = target[0].clone().sub(source[0].clone().applyQuaternion(rotation));
  const error = Math.max(...source.map((point, i) => point.clone().applyQuaternion(rotation).add(translation).distanceTo(target[i])));
  return { rotation, translation, error };
}
