import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { BoxGeometry, Group, LatheGeometry, Mesh, Quaternion, Vector2, Vector3 } from 'three';
import { STLExporter } from 'three/addons/exporters/STLExporter.js';
import { appendSectionFaces } from './section-geometry.js';
import { alignPointTriples, circleThrough, faceClearance } from './inspection-geometry.js';

const triple = [new Vector3(3, 0, 2), new Vector3(0, 3, 2), new Vector3(-3, 0, 2)];
assert.equal(circleThrough(triple).radius, 3);
assert.deepEqual(circleThrough(triple).center.toArray(), [0, 0, 2]);
assert.equal(circleThrough([triple[0], triple[0], triple[2]]), undefined);
const normal = new Vector3(0, 0, 1);
assert.equal(faceClearance({ point: triple[0], normal }, { point: new Vector3(15, 15, 7), normal: normal.clone().negate() }).distance, 5);
assert.equal(faceClearance({ point: triple[0], normal }, { point: triple[1], normal: new Vector3(1, 0, 0) }), undefined);
const turned = new Quaternion().setFromAxisAngle(normal, Math.PI / 2);
const moved = new Vector3(1, 2, 3);
const alignedTriple = triple.map(point => point.clone().applyQuaternion(turned).add(moved));
assert.ok(alignPointTriples(triple, alignedTriple).error < 1e-10);

function outline(points) {
  return points.flatMap((point, i) => [...point, 0, ...points[(i + 1) % points.length], 0]);
}
const rectangle = (x, y, width, height) => outline([[x, y], [x + width, y], [x + width, y + height], [x, y + height]]);
function cap(segments) {
  const faces = [];
  appendSectionFaces(segments, 'z', 0, faces);
  const triangles = [];
  for (let i = 0; i < faces.length; i += 9) {
    const [ax, ay, , bx, by, , cx, cy] = faces.slice(i, i + 9);
    triangles.push([[ax, ay], [bx, by], [cx, cy]]);
  }
  return triangles;
}
const orientation = ([ax, ay], [bx, by], [cx, cy]) => (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
const area = triangles => triangles.reduce((sum, triangle) => sum + Math.abs(orientation(...triangle)) / 2, 0);
function filledAt(triangles, x, y) {
  return triangles.some(triangle => {
    const sides = triangle.map((point, i) => orientation(point, triangle[(i + 1) % 3], [x, y]));
    return sides.every(side => side >= 0) || sides.every(side => side <= 0);
  });
}
const outer = rectangle(0, 0, 4, 4);
assert.equal(area(cap([...outer, ...rectangle(1, 1, 2, 2)])), 12, 'A nested hole should stay open');
assert.deepEqual(cap(outer.slice(0, 18)), [], 'An open outline should stay open');
assert.equal(area(cap([...rectangle(0, 0, 2, 2), ...rectangle(2, 2, 2, 2)])), 8, 'Corner-touching loops should both be filled');
const overlap = cap([...outer, ...rectangle(3, 1, 2, 2)]);
assert.ok(filledAt(overlap, 4.5, 1.6) && !filledAt(overlap, 4.25, 0.6), 'Overlapping loops should fill only their union');
const concave = outline([[0, 0], [4, 0], [4, 4], [3, 4], [3, 1], [1, 1], [1, 4], [0, 4]]);
const crossing = cap([...concave, ...rectangle(0.5, 2, 3, 1)]);
assert.ok(filledAt(crossing, 2, 2.5) && !filledAt(crossing, 2, 3.5), 'A loop crossing a concave boundary should not become a hole');
const dense = Array.from({ length: 4_000 }, (_, i) => rectangle((i % 100) * 2, Math.floor(i / 100) * 2, 1, 1)).flat();
assert.equal(area(cap(dense)), 4_000, 'Dense cuts should fill every disconnected loop');

const browser = await chromium.launch({
  channel: process.env.CI ? 'chromium' : 'chrome',
  args: ['--enable-unsafe-swiftshader'],
});
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 820 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  if (process.env.CAD_SMOKE_MODEL) await page.route('**/model.glb', route => route.fulfill({ path: process.env.CAD_SMOKE_MODEL }));
  let startViewer;
  const startup = new Promise(resolve => { startViewer = resolve; });
  await page.route('**/viewer.js', async route => { await startup; await route.continue(); });
  try {
    await page.goto(process.env.STEP_VIEWER_TEST_URL ?? 'http://127.0.0.1:8080/', { waitUntil: 'domcontentloaded' });
    for (const id of ['file', 'add-models']) assert.ok(await page.locator(`#${id}`).isDisabled(), 'Imports should wait for the viewer');
  } finally {
    startViewer();
  }
  await page.locator('#file:enabled').waitFor();
  await page.locator('#add-models:enabled').waitFor();
  if (process.argv[2]) await page.locator('#file').setInputFiles(process.argv[2]);
  await page.locator('#status').waitFor({ state: 'hidden', timeout: 120000 });
  const canvas = page.locator('#viewport canvas');
  await canvas.waitFor();
  const parts = page.locator('.part:not(.model) button');
  assert.ok(await parts.count() >= 2, 'Expected a multi-component assembly');
  const summary = await page.locator('#mesh-info').innerText();
  console.log(summary);
  const shaded = await canvas.screenshot({ timeout: 30000 });

  await page.locator('[data-axis="x"]').click();
  const coordinate = page.locator('#coordinate');
  const midpoint = Number(await coordinate.inputValue());
  assert.ok(Number.isFinite(midpoint));
  assert.ok(!(await canvas.screenshot({ timeout: 30000 })).equals(shaded), 'Section plane should change the viewport');
  await page.locator('#cut').evaluate(slider => {
    slider.value = 750;
    slider.dispatchEvent(new Event('input'));
  });
  assert.ok(Number(await coordinate.inputValue()) > midpoint);
  await coordinate.fill(String(midpoint));
  await coordinate.press('Enter');
  assert.ok(Math.abs(Number(await page.locator('#cut').inputValue()) - 500) < 0.1, 'Typed coordinate should move the section');
  await page.locator('[data-view="front"]').click();
  for (const visible of await page.locator('.part input').all()) await visible.uncheck();
  await page.locator('#pick-section').click();
  assert.match(await page.locator('#pick-hint').innerText(), /X guide/);
  const size = await canvas.boundingBox();
  await canvas.click({ position: { x: size.width * 0.58, y: size.height / 2 } });
  assert.equal(await page.locator('#pick-section').getAttribute('aria-pressed'), 'false');
  assert.ok(Number(await coordinate.inputValue()) > midpoint, 'Picking the axis guide should move the section');
  await page.locator('#show-all').click();
  await page.locator('[data-view="iso"]').click();
  await page.locator('#pick-section').click();
  await canvas.click({ position: { x: size.width * 0.46, y: size.height * 0.46 } });
  assert.equal(await page.locator('#pick-section').getAttribute('aria-pressed'), 'false', 'Picking the model should place the section');
  await page.locator('#flip').check();
  await page.locator('[data-axis="off"]').click();
  await page.locator('[data-view="iso"]').click();

  await page.locator('#mode').selectOption('ghost');
  assert.ok(!(await canvas.screenshot({ timeout: 30000 })).equals(shaded), 'Transparency should change the viewport');
  await page.locator('#mode').selectOption('edges');
  await page.getByText('Building edges…', { exact: false }).waitFor({ state: 'hidden', timeout: 120000 });
  assert.ok(!(await canvas.screenshot({ timeout: 30000 })).equals(shaded), 'Feature edges should change the viewport');
  await page.locator('#mode').selectOption('wire');
  assert.ok(!(await canvas.screenshot({ timeout: 30000 })).equals(shaded), 'Wireframe should change the viewport');
  await page.locator('#mode').selectOption('solid');

  const snap = page.locator('#measure-snap');
  const hint = page.locator('#pick-hint');
  const pick = x => canvas.click({ position: { x: size.width * x, y: size.height * 0.5 } });
  async function readDistance() {
    const match = /^Distance (\d+\.\d{3}) mm$/.exec(await hint.innerText());
    assert.ok(match, 'Expected a completed measurement');
    return Number(match[1]);
  }
  async function measureByClick(first, second = first) {
    await snap.selectOption(first);
    await page.locator('#measure').click();
    await pick(0.46);
    assert.match(await hint.innerText(), /second point/);
    await snap.selectOption(second);
    await pick(0.54);
    return readDistance();
  }

  assert.ok(await measureByClick('surface') > 0);
  const edgeDistance = await measureByClick('edge');
  const vertexDistance = await measureByClick('vertex');
  assert.notEqual(edgeDistance, vertexDistance, 'Mesh edges and vertices should provide distinct endpoints');
  await measureByClick('surface', 'vertex');

  async function marker(color, half) {
    const screenshot = await canvas.screenshot({ timeout: 30000 });
    return page.evaluate(async ({ png, color, half }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      const context = new OffscreenCanvas(image.width, image.height).getContext('2d');
      context.drawImage(image, 0, 0);
      const { data } = context.getImageData(0, 0, image.width, image.height);
      let totalX = 0;
      let totalY = 0;
      let count = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] !== color[0] || data[i + 1] !== color[1] || data[i + 2] !== color[2]) continue;
        const x = (i / 4) % image.width;
        if (half === 'left' && x >= image.width / 2 || half === 'right' && x < image.width / 2) continue;
        totalX += x;
        totalY += Math.floor(i / 4 / image.width);
        count++;
      }
      return { x: totalX / count, y: totalY / count, count };
    }, { png: screenshot.toString('base64'), color, half });
  }

  async function sameFraming(before, after) {
    const difference = await page.evaluate(async images => {
      const [first, second] = await Promise.all(images.map(async png => {
        const image = new Image();
        image.src = `data:image/png;base64,${png}`;
        await image.decode();
        const canvas = new OffscreenCanvas(image.width, image.height);
        const context = canvas.getContext('2d');
        context.drawImage(image, 0, 0);
        return context.getImageData(0, 0, image.width, image.height).data;
      }));
      if (first.length !== second.length) return 1;
      let changed = 0;
      for (let i = 0; i < first.length; i += 4) {
        if (Math.max(...[0, 1, 2].map(channel => Math.abs(first[i + channel] - second[i + channel]))) > 12) changed++;
      }
      return changed * 4 / first.length;
    }, [before.toString('base64'), after.toString('base64')]);
    assert.ok(difference < 0.003, `Expected the same framing, but ${(difference * 100).toFixed(2)}% of pixels changed`);
  }

  const cyan = [118, 239, 255];
  await snap.selectOption('vertex');
  await page.locator('#measure').click();
  const hoverPoint = { x: size.width * 0.46, y: size.height * 0.5 };
  await canvas.hover({ position: hoverPoint });
  const vertexPreview = await marker(cyan);
  assert.ok(vertexPreview.count > 0, 'Hovering a vertex should highlight it');
  await canvas.click({ position: hoverPoint });
  const endpoint = await marker([255, 212, 137]);
  assert.ok(endpoint.count > 0 && Math.hypot(endpoint.x - vertexPreview.x, endpoint.y - vertexPreview.y) <= 1,
    'The clicked endpoint should match the highlighted vertex');

  await snap.selectOption('edge');
  await canvas.hover({ position: { x: size.width * 0.54, y: size.height * 0.5 } });
  assert.ok((await marker(cyan)).count > vertexPreview.count, 'The edge highlight should extend past the point marker');
  await snap.hover();
  assert.equal((await marker(cyan)).count, 0, 'The preview should clear when leaving the viewport');
  await page.keyboard.press('Escape');

  await snap.selectOption('free');
  await page.locator('#measure').click();
  for (const point of [[0, 0, 0], [3, 4, 12]]) {
    for (const [index, axis] of ['x', 'y', 'z'].entries()) {
      await page.locator(`#measure-coordinates [name="${axis}"]`).fill(String(point[index]));
    }
    await page.getByRole('button', { name: 'Add point (mm)' }).click();
  }
  assert.equal(await readDistance(), 13);
  const normalDistance = await measureByClick('free');
  await canvas.evaluate(element => {
    const rect = element.getBoundingClientRect();
    for (let i = 0; i < 150; i++) {
      element.dispatchEvent(new WheelEvent('wheel', {
        deltaY: -120, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2, cancelable: true,
      }));
    }
  });
  const zoomedDistance = await measureByClick('free');
  assert.ok(zoomedDistance < normalDistance / 2000, `Close zoom should exceed the previous limit (${normalDistance} mm to ${zoomedDistance} mm)`);
  await page.locator('#fit').click();
  await page.locator('#clear-measurement').click();
  assert.ok(await page.locator('#pick-hint').isHidden());
  await page.locator('#palette').selectOption('auto');

  await parts.last().click();
  assert.equal(await parts.last().getAttribute('aria-current'), 'true');
  await page.locator('#color').fill('#ff4466');
  assert.equal(await parts.last().locator('.swatch').evaluate(element => element.style.backgroundColor), 'rgb(255, 68, 102)');
  await page.locator('#reset-color').click();
  assert.notEqual(await page.locator('#color').inputValue(), '#ff4466');
  await page.locator('#isolate').click();
  assert.ok(await page.locator('.part input:not(:checked)').count() > 0, 'Isolation should hide other components');
  await page.locator('#show-all').click();
  assert.equal(await page.locator('.part input:not(:checked)').count(), 0);
  await page.keyboard.press('Escape');
  assert.ok(await page.locator('#inspector').isHidden());

  const assembled = await canvas.screenshot();
  await page.locator('#explode').fill('65');
  assert.ok(!(await canvas.screenshot()).equals(assembled), 'A single multi-part assembly should explode by component');
  await page.getByRole('button', { name: 'Reset exploded view' }).click();
  await sameFraming(assembled, await canvas.screenshot());

  const asciiStl = Buffer.from(`solid triangle
facet normal 0 0 1
outer loop
vertex 0 0 0
vertex 20 0 0
vertex 0 20 0
endloop
endfacet
endsolid triangle`);
  const binaryStl = Buffer.alloc(134);
  binaryStl.writeUInt32LE(1, 80);
  binaryStl.writeFloatLE(1, 92);
  binaryStl.writeFloatLE(20, 108);
  binaryStl.writeFloatLE(20, 124);
  for (const [name, buffer] of [['ASCII.stl', asciiStl], ['Binary.STL', binaryStl]]) {
    await page.locator('#file').setInputFiles({ name, mimeType: 'model/stl', buffer });
    await page.locator('#filename').filter({ hasText: name }).waitFor();
    assert.equal(await parts.count(), 1);
    assert.match(await page.locator('#mesh-info').innerText(), /\b1 triangles\b/);
    await page.locator('[data-axis="x"]').click();
    await page.locator('#cut').fill('500');
    assert.equal(Number(await coordinate.inputValue()), 10, 'STL coordinates should be treated as millimeters');
  }

  const models = page.locator('.model button');
  const offsetStl = Buffer.from(binaryStl);
  for (const offset of [96, 108, 120]) offsetStl.writeFloatLE(offsetStl.readFloatLE(offset) + 40, offset);
  await page.locator('#add-models').setInputFiles([
    { name: 'ASCII.stl', mimeType: 'model/stl', buffer: asciiStl },
    { name: 'Second.stl', mimeType: 'model/stl', buffer: offsetStl },
  ]);
  await models.getByText('Second.stl', { exact: true }).waitFor();
  assert.equal(await models.count(), 3);
  assert.equal(await parts.count(), 3);
  assert.equal(Number(await coordinate.inputValue()), 10, 'Adding models should preserve the cut coordinate');
  await models.getByText('Binary.STL', { exact: true }).click();
  await page.getByRole('button', { name: 'Remove model' }).click();
  assert.equal(await models.count(), 2);
  assert.equal(await parts.count(), 2);
  await page.locator('#cut').fill('1000');
  assert.equal(Number(await coordinate.inputValue()), 60, 'Added files should retain their original coordinates');

  await page.locator('#add-models').setInputFiles({ name: 'wrong.txt', mimeType: 'text/plain', buffer: Buffer.from('not a model') });
  await page.locator('#status').filter({ hasText: 'Select a GLB, STEP, STP, or STL file.' }).waitFor();
  assert.equal(await models.count(), 2, 'A failed import should preserve the scene');

  const cube = new STLExporter().parse(new Mesh(new BoxGeometry(20, 20, 20)));
  await page.locator('#file').setInputFiles({ name: 'Cube.stl', mimeType: 'model/stl', buffer: Buffer.from(cube) });
  await page.locator('#filename').filter({ hasText: 'Cube.stl' }).waitFor();
  assert.equal(await models.count(), 1, 'Open model should replace the scene');

  await page.locator('[data-axis="z"]').click();
  await page.locator('#cut').fill('500');
  await page.locator('#flip').uncheck();
  await page.locator('#view-section').click();
  assert.ok((await marker([233, 166, 83])).count > 1000, 'A closed section should have a visible amber cut face');
  assert.ok(await measureByClick('surface') > 0, 'The visible cut face should accept surface measurements');
  await pick(0.5);
  assert.equal(await page.locator('#selected-name').innerText(), 'Cube', 'Clicking the cap should select its owning part');
  assert.ok(await measureByClick('section-plane') > 0);
  await snap.selectOption('section-edge');
  await page.locator('#measure').click();
  const cutHalfHeight = Math.min(size.width, size.height) / (2 * 1.08 * Math.sqrt(3));
  for (const side of [-1, 1]) {
    await canvas.click({ position: { x: size.width / 2, y: size.height / 2 + side * cutHalfHeight } });
  }
  assert.equal(await readDistance(), 20, 'Section edge snaps should measure the cut, not an original triangle edge');

  await page.locator('[data-axis="off"]').click();
  await page.locator('[data-view="front"]').click();
  const offCenter = { x: Math.round(size.width * 0.59), y: Math.round(size.height * 0.54) };
  await snap.selectOption('surface');
  await page.locator('#measure').click();
  await canvas.click({ position: offCenter });
  const beforeOrbit = await canvas.screenshot();
  await canvas.hover({ position: offCenter });
  const rect = await canvas.boundingBox();
  await page.mouse.down();
  await page.mouse.move(rect.x + offCenter.x + 65, rect.y + offCenter.y + 32, { steps: 5 });
  await page.mouse.up();
  assert.ok(!(await canvas.screenshot()).equals(beforeOrbit), 'Dragging should rotate the model around the surface point');
  await canvas.click({ position: offCenter });
  assert.ok(await readDistance() < 0.06, 'The original surface point should stay under the drag start');

  await page.locator('[data-view="front"]').click();
  await page.locator('#measure').click();
  await canvas.evaluate(element => element.addEventListener('pointerup', event => {
    element.dataset.zoomTestCursor = JSON.stringify([event.clientX, event.clientY]);
  }, { once: true }));
  await canvas.click({ position: offCenter });
  await canvas.evaluate(element => {
    const [clientX, clientY] = JSON.parse(element.dataset.zoomTestCursor);
    for (let i = 0; i < 120; i++) element.dispatchEvent(new WheelEvent('wheel', {
      deltaY: -120, clientX, clientY, cancelable: true,
    }));
  });
  await canvas.click({ position: { ...offCenter, x: offCenter.x + 5 } });
  const anchorDrift = await readDistance();
  const pixel = 20 * 1.08 * Math.sqrt(3) / Math.min(size.width, size.height);
  assert.ok(anchorDrift < pixel, `Deep zoom should keep the off-center surface anchored within one pixel (${anchorDrift} mm)`);
  await models.getByText('Cube.stl', { exact: true }).click();
  await page.getByRole('button', { name: 'Remove model' }).click();
  assert.equal(await models.count(), 0);
  assert.ok(await page.locator('#measure').isDisabled());

  const aligned = new Group();
  for (const side of [-1, 1]) {
    const box = new Mesh(new BoxGeometry(10, 10, 10));
    box.position.set(side * 12, 0, side * 30);
    aligned.add(box);
  }
  aligned.updateMatrixWorld();
  const alignedStl = Buffer.from(new STLExporter().parse(aligned));
  await page.locator('#file').setInputFiles({ name: 'Parallel.stl', mimeType: 'model/stl', buffer: alignedStl });
  await page.locator('#filename').filter({ hasText: 'Parallel.stl' }).waitFor();
  await page.locator('[data-view="front"]').click();
  await page.locator('#palette').selectOption('cad');
  await page.locator('#mode').selectOption('unlit');
  const color = [167, 180, 207];
  const left = await marker(color, 'left');
  const right = await marker(color, 'right');
  assert.ok(left.count > 2000 && Math.abs(left.count - right.count) / left.count < 0.05,
    'Equal parallel faces at different depths should have the same size and unlit color');
  const kind = page.locator('#measure-kind');
  await kind.selectOption('clearance');
  await page.locator('#measure').click();
  for (const { x, y } of [left, right]) await canvas.click({ position: { x, y } });
  assert.equal(await hint.innerText(), 'Clearance 60.000 mm');
  async function enterRim(points) {
    await snap.selectOption('free');
    await page.locator('#measure').click();
    for (const point of points) {
      for (const [index, axis] of ['x', 'y', 'z'].entries()) await page.locator(`#measure-coordinates [name="${axis}"]`).fill(String(point[index]));
      await page.getByRole('button', { name: 'Add point (mm)' }).click();
    }
  }
  const rim = [[0, 5, 0], [5, 0, 0], [-5, 0, 0]];
  await kind.selectOption('diameter');
  await enterRim(rim);
  assert.equal(await hint.innerText(), 'Diameter 10.000 mm');
  await kind.selectOption('centers');
  await enterRim([...rim, ...rim.map(([x, y, z]) => [x + 20, y, z])]);
  assert.equal(await hint.innerText(), 'Center distance 20.000 mm');
  await kind.selectOption('distance');
  await page.locator('#measurement-history summary').click();
  const history = page.locator('#history-list li span');
  assert.deepEqual((await history.allTextContents()).slice(0, 3), ['Center distance 20.000 mm', 'Diameter 10.000 mm', 'Clearance 60.000 mm']);
  await page.getByRole('button', { name: 'Clear history' }).click();
  assert.equal(await history.count(), 0);
  await page.locator('#measurement-history summary').click();

  const pinProfile = [[0, -25], [5, -25], [5, 15], [10, 15], [10, 25], [0, 25]];
  const pin = new Mesh(new LatheGeometry(pinProfile.map(([r, y]) => new Vector2(r, y)), 32));
  pin.rotation.z = Math.PI / 2;
  pin.updateMatrixWorld();
  const pinStl = Buffer.from(new STLExporter().parse(pin));
  await page.locator('#file').setInputFiles({ name: 'Stepped pin.stl', mimeType: 'model/stl', buffer: pinStl });
  await page.locator('#filename').filter({ hasText: 'Stepped pin.stl' }).waitFor();
  await page.locator('[data-axis="z"]').click();
  await page.locator('#view-section').click();
  assert.ok((await marker([233, 166, 83])).count > 1000, 'A sliced stepped pin should show its cut face');
  await page.locator('[data-axis="off"]').click();
  assert.equal((await marker([233, 166, 83])).count, 0, 'Turning sectioning off should remove the cut face');

  const file = page.locator('#file');
  await file.setInputFiles({ name: 'Reference.stl', mimeType: 'model/stl', buffer: Buffer.from(cube) });
  await page.locator('#filename').filter({ hasText: 'Reference.stl' }).waitFor();
  await page.locator('#add-models').setInputFiles({ name: 'Moving.stl', mimeType: 'model/stl', buffer: Buffer.from(cube) });
  await models.getByText('Moving.stl', { exact: true }).click();
  await page.locator('#model-placement summary').click();
  const xPlacement = page.locator('#model-transform [name="x"]');
  await xPlacement.fill('40');
  await page.locator('#model-transform [name="rz"]').fill('90');
  await page.getByRole('button', { name: 'Apply placement' }).click();
  await page.locator('[data-view="front"]').click();
  const opaque = await canvas.screenshot();
  const opacity = page.locator('#model-opacity');
  await opacity.fill('40');
  await opacity.press('Tab');
  assert.ok(!(await canvas.screenshot()).equals(opaque), 'Per-model opacity should change the viewport');
  await page.getByRole('button', { name: 'Fit selection' }).click();
  assert.equal(await page.locator('.model input:checked').count(), 2, 'Fit selection should keep other models visible');
  await page.locator('[data-axis="angled"]').click();
  await page.locator('#cut-azimuth').fill('45');
  await page.locator('#cut-azimuth').press('Tab');
  await coordinate.fill('28.284');
  await coordinate.press('Enter');
  await page.locator('#slice-only').check();
  await page.locator('#view-section').click();
  await opacity.fill('100');
  await opacity.press('Tab');
  assert.ok((await marker([233, 166, 83])).count > 1000, 'Angled slice-only mode should show the cut face');
  const cutSlider = page.locator('#cut');
  await cutSlider.scrollIntoViewIfNeeded();
  const slider = await cutSlider.boundingBox();
  await page.mouse.move(slider.x + slider.width * 0.75, slider.y + slider.height / 2);
  await page.mouse.down();
  await page.mouse.move(slider.x + slider.width * 0.72, slider.y + slider.height / 2);
  assert.equal((await marker([233, 166, 83])).count, 0, 'Dragging the slider should use the lightweight preview');
  await page.mouse.up();
  assert.ok((await marker([233, 166, 83])).count > 1000, 'Releasing the slider should rebuild the cut face');
  await coordinate.fill('28.284');
  await coordinate.press('Enter');
  await opacity.fill('40');
  await opacity.press('Tab');
  const reference = page.getByRole('checkbox', { name: 'Show Reference.stl' });
  await reference.uncheck();
  const savedImage = await canvas.screenshot();
  await page.locator('#saved-view-panel summary').click();
  await page.locator('#view-name').fill('Angled inspection');
  await page.getByRole('button', { name: 'Save view' }).click();
  await page.locator('[data-axis="off"]').click();
  await reference.check();
  await page.getByRole('button', { name: 'Reset', exact: true }).click();
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  assert.equal(await xPlacement.inputValue(), '40');
  assert.equal(await opacity.inputValue(), '40');
  assert.equal(await page.locator('[data-axis="angled"]').getAttribute('aria-pressed'), 'true');
  assert.ok(await page.locator('#slice-only').isChecked());
  assert.ok(!await reference.isChecked());
  assert.equal(Number(await coordinate.inputValue()), 28.284);
  await sameFraming(savedImage, await canvas.screenshot());

  await page.locator('[data-axis="off"]').click();
  await reference.check();
  await page.locator('[data-view="front"]').click();
  const search = page.locator('#assembly-search');
  await search.fill('moving');
  assert.ok(await models.getByText('Moving.stl', { exact: true }).isVisible());
  assert.ok(!await models.getByText('Reference.stl', { exact: true }).isVisible());
  await page.locator('#assembly-groups summary').click();
  await page.getByRole('button', { name: 'Select matches' }).click();
  assert.equal(await page.locator('#group-count').innerText(), '1 component selected');
  await page.locator('#group-name').fill('Comparison parts');
  await page.getByRole('button', { name: 'Save group' }).click();
  await page.getByRole('button', { name: 'Clear selection' }).click();
  await page.getByRole('button', { name: 'Select group' }).click();
  await page.getByRole('button', { name: 'Hide selection' }).click();
  assert.ok(!await page.getByRole('checkbox', { name: 'Show Moving.stl' }).isChecked());
  await search.clear();
  await page.getByRole('button', { name: 'Clear selection' }).click();
  for (const name of ['Reference.stl', 'Moving.stl']) await models.getByText(name, { exact: true }).click({ modifiers: ['Control'] });
  assert.equal(await page.locator('#group-count').innerText(), '2 components selected');
  await page.getByRole('button', { name: 'Select group' }).click();
  await page.getByRole('button', { name: 'Isolate selection' }).click();
  assert.ok(!await reference.isChecked());
  assert.ok(await page.getByRole('checkbox', { name: 'Show Moving.stl' }).isChecked());
  await page.locator('#show-all').click();
  await page.locator('#assembly-groups summary').click();

  const fitted = await canvas.screenshot();
  await page.locator('#explode').fill('100');
  assert.ok(!(await canvas.screenshot()).equals(fitted), 'Explosion should move the components apart');
  await page.locator('[data-axis="x"]').click();
  await cutSlider.fill('1000');
  assert.ok(Number(await coordinate.inputValue()) > 50, 'The section bounds should follow the exploded parts');
  await page.getByRole('button', { name: 'Reset exploded view' }).click();
  assert.equal(Number(await coordinate.inputValue()), 50, 'Reset should restore the original assembly extents');
  assert.equal(await xPlacement.inputValue(), '40', 'Explosion should preserve model placement');
  await page.locator('[data-axis="off"]').click();
  await sameFraming(fitted, await canvas.screenshot());

  const scale = Math.min(size.width, size.height) / (2 * 1.08 * Math.hypot(30, 10, 10));
  await page.getByRole('button', { name: 'Cut from face' }).click();
  await canvas.click({ position: { x: size.width / 2 - 20 * scale, y: size.height / 2 } });
  assert.equal(await page.locator('#coordinate-label').innerText(), 'Offset from face (mm)');
  assert.equal(Number(await coordinate.inputValue()), 0, 'The section should start on the selected face');
  assert.ok(Math.abs(Number(await page.locator('#cut-azimuth').inputValue()) + 90) < 0.001);
  await coordinate.fill('5');
  await coordinate.press('Enter');
  assert.equal(Number(await coordinate.inputValue()), 5);
  assert.ok((await marker([233, 166, 83])).count > 1000, 'An inward face offset should show a cut face');
  await page.locator('[data-axis="off"]').click();

  await page.getByRole('button', { name: 'Align by points' }).click();
  for (const center of [40, 0]) for (const [x, y] of [[-9, 9], [9, 9], [-9, -9]]) {
    await canvas.click({ position: { x: size.width / 2 + (center + x - 20) * scale, y: size.height / 2 - y * scale } });
  }
  assert.equal(await hint.innerText(), 'Alignment residual 0.000 mm');
  assert.equal(Number(await xPlacement.inputValue()), 0, 'The matched vertices should align the moving model to the reference');

  assert.deepEqual(errors, []);
  console.log('Browser smoke check passed');
} finally {
  await browser.close();
}
