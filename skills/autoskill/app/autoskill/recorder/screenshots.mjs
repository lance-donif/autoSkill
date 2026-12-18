// Capture recording screenshots in the selected session and verify their file receipts.
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import * as dataRefs from '../data-refs.mjs';
import { isInside, sha256 } from '../files.mjs';
import { expandHome, workspace } from '../paths.mjs';
import * as taskContext from '../task-context.mjs';
import * as agent from './agent.mjs';

export class ScreenshotError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ScreenshotError';
    this.code = code;
    this.details = details;
  }
}

export function arguments_(argv) {
  const options = [];
  const positional = [];
  let directory = null;
  const flagSet = new Set(['--full', '-f', '--annotate', '--if-changed', '--json']);
  const valuedSet = new Set(['--threshold', '--screenshot-quality', '--screenshot-format', '--screenshot-dir']);

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('-')) {
      positional.push(token);
      continue;
    }
    if (flagSet.has(token)) {
      options.push(token);
      continue;
    }
    const eqIdx = token.indexOf('=');
    const flag = eqIdx === -1 ? token : token.slice(0, eqIdx);
    const value = eqIdx === -1 ? (argv[++i] ?? '') : token.slice(eqIdx + 1);
    if (!valuedSet.has(flag)) {
      throw new Error(`截图不支持这个选项：${flag}`);
    }
    if (!value || value.startsWith('-')) {
      throw new Error(`截图选项缺少参数：${flag}`);
    }
    if (flag === '--screenshot-dir') {
      if (directory !== null) throw new Error('每次截图只可指定一个输出目录');
      directory = value;
    } else {
      options.push(flag, value);
    }
  }
  if (positional.length > 2) {
    throw new Error('截图参数为可选的元素选择器和输出文件路径');
  }
  return [options, positional, directory];
}

export function target(positional) {
  if (positional.length === 2) return [positional[0], positional[1]];
  if (!positional.length) return [null, null];
  const value = positional[0];
  if (isAbsolute(value) || value.startsWith('./') || value.startsWith('../')
    || value.startsWith('.\\') || value.startsWith('..\\')
    || value.startsWith('~/') || value.startsWith('~\\')) {
    return [null, value];
  }
  if (['#', '.', '@', '[', ':'].includes(value[0]) || value.includes('[') || value.includes('=')) {
    return [value, null];
  }
  const suffix = extname(value).toLowerCase();
  if (value.includes('/') || value.includes('\\') || ['.png', '.jpg', '.jpeg', '.webp'].includes(suffix)) {
    return [null, value];
  }
  return [value, null];
}

function defaultDirectory() {
  const rel = `.local/recordings/${taskContext.sessionKey()}/screenshots`;
  return dataRefs.resolve(rel);
}

export function outputPath(value, root) {
  const expanded = expandHome(value);
  const file = resolve(root ? join(root, expanded) : expanded);
  if (root !== null && root !== undefined && !isInside(file, root)) {
    throw new Error(`通过后台服务执行时，输出位置必须在 autoSkill 数据目录内（${root}）；省略输出位置即可使用默认位置`);
  }
  return file;
}

function parseJpegDimensions(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    throw new Error('无效的 JPEG 文件头');
  }
  if (buf[buf.length - 2] !== 0xff || buf[buf.length - 1] !== 0xd9) {
    throw new Error('JPEG 文件未正常结束（缺少 EOI）');
  }
  // Decode pixels to verify entropy stream integrity.
  const decoded = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true });
  return { width: decoded.width, height: decoded.height };
}

export function inspect(file) {
  let st;
  try {
    st = lstatSync(file);
  } catch {
    throw new Error('浏览器未生成可核验的普通截图文件');
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('浏览器未生成可核验的普通截图文件');
  }
  const MAX_SCREENSHOT_BYTES = 15 * 1024 * 1024;
  if (st.size > MAX_SCREENSHOT_BYTES) {
    throw new Error(`截图文件过大（${st.size} 字节，上限 ${MAX_SCREENSHOT_BYTES} 字节），已跳过解码`);
  }
  const buf = readFileSync(file);
  let width;
  let height;
  let media;

  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    // PNG.sync.read validates PNG chunks, CRC-32 checksums, and zlib deflate payload.
    const parsed = PNG.sync.read(buf);
    width = parsed.width;
    height = parsed.height;
    media = 'png';
  } else if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8) {
    const dims = parseJpegDimensions(buf);
    width = dims.width;
    height = dims.height;
    media = 'jpeg';
  } else {
    throw new Error('不支持的截图格式，仅支持 PNG 或 JPEG');
  }

  const digest = sha256(buf);
  return { sha256: digest, size: statSync(file).size, width, height, format: media };
}

function receipt(reply, temporary, directory, requested) {
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) {
    throw new Error('浏览器未返回本次截图文件');
  }
  const metadata = {};
  for (const key of ['annotations', 'changed', 'pixelChangeRatio', 'revision', 'threshold']) {
    if (Object.hasOwn(reply, key)) metadata[key] = reply[key];
  }
  if (metadata.changed === false) return metadata;
  if (typeof reply.path !== 'string' || !reply.path) {
    throw new Error('浏览器未返回本次截图文件');
  }
  const reported = reply.path;
  let st;
  try {
    st = lstatSync(reported);
  } catch {
    throw new Error('浏览器返回的截图路径与本次请求不符');
  }
  const file = resolve(reported);
  if (st.isSymbolicLink() || dirname(file) !== resolve(temporary)) {
    throw new Error('浏览器返回的截图路径与本次请求不符');
  }
  const details = inspect(file);
  const box = reply.element_box;
  if (box) {
    const clip = reply.scroll_clip ?? {};
    if (clip.clipped) {
      const clippedBox = clip.clipped_box ?? {};
      if (['width', 'height'].some((axis) => Number(clippedBox[axis] ?? box[axis]) < Number(box[axis]) - 2)) {
        const ancestor = clip.ancestor || 'overflow container';
        throw new ScreenshotError(
          'screenshot_scroll_clipped',
          `元素被滚动容器裁剪（容器 ${ancestor}），请展开容器或改截外层容器`,
          {
            element_box: box,
            clipped_box: clippedBox,
            clipping_ancestor: ancestor,
            doc: reply.doc,
          },
        );
      }
    }
    let matchedScale = null;
    for (const [scale, ratio] of [['css', 1], ['device', reply.pixel_ratio]]) {
      if (['width', 'height'].every((axis) => Math.abs(details[axis] - box[axis] * ratio) <= 2)) {
        matchedScale = scale;
        break;
      }
    }
    if (!matchedScale) {
      throw new ScreenshotError('screenshot_size_mismatch', '截图尺寸与目标元素不符', {
        element_box: box,
        actual: { width: details.width, height: details.height },
      });
    }
    metadata.element_box = box;
    metadata.scale = matchedScale;
    metadata.doc = reply.doc;
  } else if (Object.hasOwn(reply, 'doc')) {
    metadata.doc = reply.doc;
  }
  const suffix = details.format === 'png' ? '.png' : '.jpg';
  const destination = requested || join(directory, `screenshot-${randomUUID().replaceAll('-', '')}${suffix}`);
  renameSync(file, destination);
  const result = { ...metadata, ...details, path: destination };
  if (isInside(destination, workspace())) {
    result.reference = dataRefs.store(destination);
  }
  return result;
}

function elementSettings(options, requestedFile) {
  const settings = {};
  const fmtIdx = options.indexOf('--screenshot-format');
  if (fmtIdx !== -1) {
    settings.type = options[fmtIdx + 1];
    if (settings.type !== 'png' && settings.type !== 'jpeg') {
      throw new Error('元素截图格式须为 png 或 jpeg');
    }
  } else if (requestedFile && ['.jpg', '.jpeg'].includes(extname(requestedFile).toLowerCase())) {
    settings.type = 'jpeg';
  }
  const qualIdx = options.indexOf('--screenshot-quality');
  if (qualIdx !== -1 && settings.type === 'jpeg') {
    settings.quality = Number.parseInt(options[qualIdx + 1], 10);
    if (!Number.isInteger(settings.quality) || settings.quality < 0 || settings.quality > 100) {
      throw new Error('JPEG 截图质量须在 0 至 100 之间');
    }
  }
  return settings;
}

export async function capture(session, argv, { element = null, scoped = false, pageDoc = null } = {}) {
  const [options, positional, requestedDir] = arguments_(argv);
  const bound = process.env.AUTOSKILL_BRIDGE_OUTPUT_ROOT;
  const root = bound ? resolve(bound) : null;
  if (root !== null && root !== resolve(workspace())) {
    throw new Error('截图的数据目录与当前后台服务不符');
  }
  const [selector, requestedPath] = target(positional);
  const nativeOptions = new Set(['--annotate', '--if-changed', '--threshold']);
  const nativeOnly = options.some((opt) => nativeOptions.has(opt));
  if (selector && (options.includes('--full') || options.includes('-f'))) {
    throw new ScreenshotError('unsupported_option_combination', '整页截图不能同时指定元素选择器');
  }
  if (selector && options.includes('--annotate')) {
    throw new ScreenshotError('unsupported_option_combination', '元素截图不支持同时使用 --annotate；标注截图请省略元素选择器');
  }
  if (selector && scoped && nativeOnly) {
    throw new ScreenshotError('unsupported_option_combination', 'iframe 或 Shadow DOM 元素截图请省略标注及变化检测选项');
  }
  if (selector && nativeOnly && ['testid', 'text', 'label', 'placeholder', 'role'].includes(selector.split('=', 1)[0])) {
    throw new ScreenshotError(
      'unsupported_option_combination',
      '变化检测选项仅支持 CSS、@ref 或 xpath= 选择器，请改用 CSS 选择器或省略 --if-changed',
      { selector },
    );
  }
  const requestedFile = requestedPath !== null ? outputPath(requestedPath, root) : null;
  let directory = requestedDir ? outputPath(requestedDir, root) : null;
  if (requestedFile !== null) {
    directory = dirname(requestedFile);
  } else if (directory === null) {
    directory = defaultDirectory();
  }

  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(directory, '.capture-'));
  try {
    if (selector && element !== null && !nativeOnly) {
      const settings = elementSettings(options, requestedFile);
      const output = join(staging, settings.type === 'jpeg' ? 'element.jpg' : 'element.png');
      const reply = await element(selector, output, settings);
      return receipt(reply, staging, directory, requestedFile);
    }
    const nativeSelector = selector ? (selector.startsWith('css=') ? selector.slice(4) : selector) : null;
    if (selector && !nativeSelector.trim()) {
      throw new Error('截图需要非空元素选择器');
    }
    const captureArgs = nativeSelector ? [nativeSelector] : [];
    if (selector || requestedFile !== null) {
      captureArgs.push(join(staging, requestedFile !== null ? requestedFile.split(/[\\/]/).pop() : 'capture'));
    }
    const nativeCapture = () => agent.call(session, ['screenshot', '--screenshot-dir', staging, ...options, ...captureArgs]);
    let reply = selector && element !== null
      ? await element(selector, null, {}, nativeCapture)
      : nativeCapture();
    if (!selector && pageDoc !== null && reply && typeof reply === 'object' && !Object.hasOwn(reply, 'doc')) {
      reply = { ...reply, doc: pageDoc };
    }
    return receipt(reply, staging, directory, requestedFile);
  } catch (error) {
    if (error instanceof ScreenshotError || error instanceof agent.AgentError) throw error;
    throw new agent.AgentError(`截图文件未能保存或核验（${error.name || 'Error'}）：${error.message}`);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export { arguments_ as arguments };
export const _inspect = inspect;
