import assert from 'node:assert/strict';
import test from 'node:test';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import * as captcha from '../skills/autoskill/app/autoskill/captcha.mjs';
import * as captchaImage from '../skills/autoskill/app/autoskill/captcha-image.mjs';

function makePicture(foreground = 150, line = true) {
  const width = 184;
  const height = 60;
  const data = new Uint8Array(width * height * 3);
  data.fill(245);
  for (let y = 10; y < 30; y += 1) {
    for (let x = 20; x < 40; x += 1) {
      const p = (y * width + x) * 3;
      data[p] = foreground;
      data[p + 1] = foreground;
      data[p + 2] = foreground;
    }
  }
  if (line) {
    for (let y = 50; y < 52; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const p = (y * width + x) * 3;
        data[p] = 20;
        data[p + 1] = 20;
        data[p + 2] = 20;
      }
    }
  }
  return { width, height, data };
}

function encodePng(image) {
  const png = new PNG({ width: image.width, height: image.height });
  for (let i = 0, s = 0, d = 0; i < image.width * image.height; i += 1, s += 3, d += 4) {
    png.data[d] = image.data[s];
    png.data[d + 1] = image.data[s + 1];
    png.data[d + 2] = image.data[s + 2];
    png.data[d + 3] = 255;
  }
  return PNG.sync.write(png);
}

function makeFrames(indices) {
  const data = new Float32Array(indices.length * 2);
  indices.forEach((label, row) => {
    data[row * 2 + label] = 1;
  });
  return { data, dims: [1, indices.length, 2] };
}

class MockSession {
  constructor(...outputs) {
    this.outputs = outputs;
    this.inputs = [];
    this.inputNames = ['image'];
    this.outputNames = ['output'];
  }

  run(inputs) {
    this.inputs.push(Float32Array.from(inputs.image.data));
    return { output: this.outputs.shift() };
  }
}

function fakeModel(session) {
  return { session, charset: ['', 'a'], height: 48, maxWidth: 320 };
}

function tensorAt(tensor, ch, y, x, height = 48, maxWidth = 320) {
  return tensor[ch * height * maxWidth + y * maxWidth + x];
}

test('preserves BGR color order, scaling, right zero padding, and CTC repeat collapsing', async () => {
  const image = { width: 2, height: 1, data: new Uint8Array([0, 127, 255, 0, 127, 255]) };
  const session = new MockSession(makeFrames([1, 1, 0, 1]));
  const result = await captcha.solve(encodePng(image), { model: fakeModel(session) });
  assert.equal(result, 'aa');
  const tensor = session.inputs[0];
  assert.equal(tensor.length, 1 * 3 * 48 * 320);
  assert.equal(tensorAt(tensor, 0, 0, 0), 1);
  assert.equal(tensorAt(tensor, 2, 0, 0), -1);
  assert.ok(Math.abs(tensorAt(tensor, 1, 0, 0) - (127 / 127.5 - 1)) < 1e-6);
  for (let ch = 0; ch < 3; ch += 1) {
    for (let y = 0; y < 48; y += 1) {
      for (let x = 96; x < 320; x += 1) {
        assert.equal(tensorAt(tensor, ch, y, x), 0);
      }
    }
  }
  assert.equal(session.inputs.length, 1);
});

test('recovers validated light ink layer and removes sparse dark line', async () => {
  const session = new MockSession(makeFrames([1]));
  const result = await captcha.solve(encodePng(makePicture()), { model: fakeModel(session) });
  assert.equal(result, 'a');
  const tensor = session.inputs[0];
  assert.equal(tensorAt(tensor, 0, 16, 24), -1);
  assert.equal(tensorAt(tensor, 0, 40, 100), 1);
  for (let ch = 0; ch < 3; ch += 1) {
    for (let y = 0; y < 48; y += 1) {
      for (let x = 148; x < 320; x += 1) {
        assert.equal(tensorAt(tensor, ch, y, x), 0);
      }
    }
  }
});

test('dark foreground boundary at 127 vs 128 preserves original vs recovered pixels', async () => {
  for (const [foreground, recovered] of [[127, false], [128, true]]) {
    const session = new MockSession(makeFrames([1]));
    const result = await captcha.solve(encodePng(makePicture(foreground)), { model: fakeModel(session) });
    assert.equal(result, 'a');
    const expected = recovered ? -1 : foreground / 127.5 - 1;
    assert.ok(Math.abs(tensorAt(session.inputs[0], 0, 16, 24) - expected) < 1e-6);
  }
});

test('ordinary light text without sparse line uses original tensor', async () => {
  const session = new MockSession(makeFrames([1]));
  const result = await captcha.solve(encodePng(makePicture(150, false)), { model: fakeModel(session) });
  assert.equal(result, 'a');
  assert.ok(Math.abs(tensorAt(session.inputs[0], 0, 16, 24) - (150 / 127.5 - 1)) < 1e-6);
});

test('dark background and all-zero padding do not look like sparse lines', () => {
  const pic = makePicture();
  const darkTensor = new Float32Array(1 * 3 * 48 * 320).fill(-1);
  const zeroTensor = new Float32Array(1 * 3 * 48 * 320);
  assert.equal(captchaImage.sparseGrayLine({ data: darkTensor, dims: [1, 3, 48, 320] }), false);
  assert.equal(captchaImage.sparseGrayLine({ data: zeroTensor, dims: [1, 3, 48, 320] }), false);
  assert.equal(captchaImage.recoverLightText(pic, { data: darkTensor, dims: [1, 3, 48, 320] }), null);
  assert.equal(captchaImage.recoverLightText(pic, { data: zeroTensor, dims: [1, 3, 48, 320] }), null);
});

test('empty recovery retries the original tensor and preserves no-character error message', async () => {
  const retrySession = new MockSession(makeFrames([0]), makeFrames([1]));
  assert.equal(await captcha.solve(encodePng(makePicture()), { model: fakeModel(retrySession) }), 'a');
  assert.equal(retrySession.inputs.length, 2);
  assert.equal(tensorAt(retrySession.inputs[0], 0, 16, 24), -1);
  assert.ok(Math.abs(tensorAt(retrySession.inputs[1], 0, 16, 24) - (150 / 127.5 - 1)) < 1e-6);

  const expectedMsg = '没有从验证码图片里识别出字符；这类验证码（滑块、点选、算式）不在支持范围内';
  for (const [img, outputs] of [
    [makePicture(), [makeFrames([0]), makeFrames([0])]],
    [makePicture(150, false), [makeFrames([0])]],
  ]) {
    const emptySession = new MockSession(...outputs);
    await assert.rejects(
      () => captcha.solve(encodePng(img), { model: fakeModel(emptySession) }),
      { message: expectedMsg },
    );
    assert.equal(emptySession.inputs.length, outputs.length);
  }
});

test('decodes JPEG and alpha-composites transparent PNGs onto white', () => {
  const width = 4;
  const height = 2;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = 0;
    rgba[i * 4 + 1] = 0;
    rgba[i * 4 + 2] = 0;
    rgba[i * 4 + 3] = 0;
  }
  const jpg = jpeg.encode({ width, height, data: rgba }, 90);
  const decodedJpg = captcha.decodeAndFlattenToRgb(jpg.data);
  assert.equal(decodedJpg.width, width);
  assert.equal(decodedJpg.height, height);

  const png = new PNG({ width: 2, height: 1 });
  png.data[0] = 0;
  png.data[1] = 0;
  png.data[2] = 0;
  png.data[3] = 0;
  png.data[4] = 100;
  png.data[5] = 100;
  png.data[6] = 100;
  png.data[7] = 255;
  const flat = captcha.decodeAndFlattenToRgb(PNG.sync.write(png));
  assert.deepEqual([...flat.data.slice(0, 6)], [255, 255, 255, 100, 100, 100]);
});

test('loads real bundled ONNX model and executes inference with onnxruntime-web', async () => {
  const model = await captcha.loadModel();
  assert.equal(model.height, 48);
  assert.equal(model.maxWidth, 320);
  assert.equal(model.charset.length, 63);
  // Blank white image yields no characters, confirming real ONNX execution + CTC decoding end-to-end.
  const blank = encodePng({ width: 120, height: 48, data: new Uint8Array(120 * 48 * 3).fill(255) });
  await assert.rejects(
    () => captcha.solve(blank, { model }),
    /没有从验证码图片里识别出字符/,
  );
});
