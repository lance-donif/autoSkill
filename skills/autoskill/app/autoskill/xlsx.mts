// Pure Node 24 OOXML (.xlsx) reader and writer with full styles, merges, comments, and native charts.
import { posix } from 'node:path';
import { atomicWrite, sha256 } from './files.mts';
import { openZip, packZip } from './zip.mts';

const NS_SPREADSHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_OFFICE_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const NS_CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';
const NS_DRAWING_SPREADSHEET = 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing';
const NS_DRAWING_MAIN = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const NS_CHART = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const NS_VML = 'urn:schemas-microsoft-com:vml';
const NS_OFFICE = 'urn:schemas-microsoft-com:office:office';
const NS_EXCEL = 'urn:schemas-microsoft-com:office:excel';
const NS_DC = 'http://purl.org/dc/elements/1.1/';
const NS_DCTERMS = 'http://purl.org/dc/terms/';
const NS_CP = 'http://schemas.openxmlformats.org/package/2006/metadata/core-properties';

const REL_WORKSHEET = `${NS_OFFICE_REL}/worksheet`;
const REL_STYLES = `${NS_OFFICE_REL}/styles`;
const REL_COMMENTS = `${NS_OFFICE_REL}/comments`;
const REL_VML = `${NS_OFFICE_REL}/vmlDrawing`;
const REL_DRAWING = `${NS_OFFICE_REL}/drawing`;
const REL_CHART = `${NS_OFFICE_REL}/chart`;
const REL_DOCUMENT = `${NS_OFFICE_REL}/officeDocument`;
const REL_CORE_PROPS = 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties';

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ASCII control-character sanitization
export const ILLEGAL_CHARACTERS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ASCII control-character sanitization
const ILLEGAL_CHARACTERS_GLOBAL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f]/g;
const INVALID_XML_CHAR_RE = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;

export interface XmlNode {
  name: string;
  local: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

export interface CellRef {
  col: number;
  row: number;
}

export interface RangeRef {
  sheet?: string | null;
  min_row: number;
  max_row: number;
  min_col: number;
  max_col: number;
  minRow?: number;
  maxRow?: number;
  minCol?: number;
  maxCol?: number;
  ref: string;
}

export type ColorInput = string | { rgb?: string | null; value?: string | null } | null | undefined;

export interface FontOptions {
  name?: string;
  size?: number;
  bold?: boolean;
  italic?: boolean;
  color?: ColorInput;
}

export interface FillColor {
  type: 'rgb' | null;
  rgb: string | null;
}

export interface PatternFillOptions {
  fill_type?: string | null;
  fillType?: string | null;
  patternType?: string | null;
  fgColor?: ColorInput;
  startColor?: ColorInput;
  start_color?: ColorInput;
}

export interface SideOptions {
  style?: string | null;
  color?: ColorInput;
}

export interface BorderOptions {
  left?: Side | SideOptions | null;
  right?: Side | SideOptions | null;
  top?: Side | SideOptions | null;
  bottom?: Side | SideOptions | null;
}

export interface AlignmentOptions {
  horizontal?: string | null;
  vertical?: string | null;
  wrap_text?: boolean;
  wrapText?: boolean;
  shrink_to_fit?: boolean;
  shrinkToFit?: boolean;
  indent?: number;
}

export interface ReferenceOptions {
  min_col?: number;
  minCol?: number;
  min_row?: number;
  minRow?: number;
  max_col?: number;
  maxCol?: number;
  max_row?: number;
  maxRow?: number;
}

export interface ChartRichText {
  size: number;
  font: string;
  lang: string;
  color: string;
}

export interface ChartStrPoint {
  idx: number;
  v: string;
}

export interface ChartNumPoint {
  idx: number;
  v: number | string;
}

export interface ChartStrRef {
  f: string;
  strCache: { ptCount: number; pt: ChartStrPoint[] };
}

export interface ChartNumRef {
  f: string;
  numCache: { formatCode: string; ptCount: number; pt: ChartNumPoint[] };
}

export interface ChartRef {
  strRef?: ChartStrRef;
  numRef?: ChartNumRef;
}

export interface ChartLineProperties {
  noFill?: boolean;
  solidFill?: string | null;
}

export interface ChartGraphicalProperties {
  solidFill?: string | null;
  line?: ChartLineProperties;
}

export interface ChartDataPoint {
  idx: number;
  graphicalProperties?: ChartGraphicalProperties;
}

export interface ChartSeries {
  tx: ChartRef | null;
  cat: ChartRef | null;
  val: ChartRef | null;
  data_points?: ChartDataPoint[];
  graphicalProperties?: ChartGraphicalProperties;
}

export interface ChartLegend {
  position: string;
  txPr: ChartRichText;
}

export interface ChartDataLabels {
  showVal?: boolean;
  showLegendKey?: boolean;
  showCatName?: boolean;
  showSerName?: boolean;
  showPercent?: boolean;
  numFmt?: string;
  txPr?: ChartRichText;
}

export interface ChartAxisScaling {
  orientation?: string;
  min?: number;
}

export interface ChartAxis {
  txPr?: ChartRichText;
  scaling?: ChartAxisScaling;
  crosses?: string;
  numFmt?: string;
  majorUnit?: number | null;
}

export interface AddDataOptions {
  titles_from_data?: boolean;
  titlesFromData?: boolean;
}

export type CellValue = string | number | boolean | null | undefined;
export type CellDataType = 'n' | 'b' | 'f' | 's';

export interface CellOptions {
  cachedValue?: CellValue;
}

export interface MergeRangeInput {
  start_row: number;
  end_row: number;
  start_column: number;
  end_column: number;
}

export interface ColumnDimension {
  width: number | null;
}

export interface RowDimension {
  height: number | null;
}

export interface SheetView {
  showGridLines: boolean;
  zoomScale: number | null;
  tabSelected: boolean;
}

export interface SheetProperties {
  tabColor: string | null;
  pageSetUpPr: { fitToPage: boolean };
}

export interface PageSetup {
  orientation: string | null;
  paperSize: number | null;
  fitToWidth: number | null;
  fitToHeight: number | null;
}

export interface PageMargins {
  left: number;
  right: number;
  top: number;
  bottom: number;
  header: number;
  footer: number;
}

export interface IterRowsOptions {
  min_row?: number;
  max_row?: number;
  min_col?: number;
  max_col?: number;
  values_only?: boolean;
}

export interface SaveOptions {
  deterministic?: boolean;
}

export type WorkbookChart = DoughnutChart | BarChart;
export type WorkbookSource = Buffer | Uint8Array | string;

export function escapeXml(value: unknown): string {
  return String(value ?? '')
    .replace(INVALID_XML_CHAR_RE, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\r', '&#13;');
}

function isValidUnicodeCodePoint(cp: number): boolean {
  return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff);
}

export function decodeXmlEntities(text: unknown): string {
  return String(text).replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, entity: string) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const cp = Number.parseInt(entity.slice(2), 16);
      return isValidUnicodeCodePoint(cp) ? String.fromCodePoint(cp) : '';
    }
    if (entity.startsWith('#')) {
      const cp = Number.parseInt(entity.slice(1), 10);
      return isValidUnicodeCodePoint(cp) ? String.fromCodePoint(cp) : '';
    }
    return '';
  });
}

// Lightweight deterministic XML parser producing { name, local, attrs, children, text }.
export function parseXml(source: unknown): XmlNode {
  const xml = String(source);
  const root: XmlNode = { name: '#root', local: '#root', attrs: {}, children: [], text: '' };
  const stack: XmlNode[] = [root];
  let i = 0;
  const len = xml.length;

  while (i < len) {
    const top = stack[stack.length - 1] ?? root;
    const lt = xml.indexOf('<', i);
    if (lt === -1) {
      top.text += decodeXmlEntities(xml.slice(i));
      break;
    }
    if (lt > i) {
      top.text += decodeXmlEntities(xml.slice(i, lt));
    }
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      const data = end === -1 ? xml.slice(lt + 9) : xml.slice(lt + 9, end);
      top.text += data;
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (xml.startsWith('<?', lt) || xml.startsWith('<!', lt)) {
      const end = xml.indexOf('>', lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }
    const gt = findTagEnd(xml, lt + 1);
    if (gt === -1) break;
    const rawTag = xml.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!rawTag) continue;
    if (rawTag.startsWith('/')) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const selfClosing = rawTag.endsWith('/');
    const body = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const spaceIdx = body.search(/[\s\t\r\n]/);
    const name = spaceIdx === -1 ? body : body.slice(0, spaceIdx);
    const attrStr = spaceIdx === -1 ? '' : body.slice(spaceIdx + 1);
    const attrs = parseAttrs(attrStr);
    const colon = name.indexOf(':');
    const local = colon === -1 ? name : name.slice(colon + 1);
    const node: XmlNode = { name, local, attrs, children: [], text: '' };
    top.children.push(node);
    if (!selfClosing) stack.push(node);
  }
  return root.children[0] ?? root;
}

function findTagEnd(xml: string, start: number): number {
  let quote = '';
  for (let i = start; i < xml.length; i += 1) {
    const ch = xml[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function parseAttrs(attrStr: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  if (!attrStr) return attrs;
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of attrStr.matchAll(re)) {
    const key = match[1];
    if (key) {
      attrs[key] = decodeXmlEntities(match[2] ?? match[3] ?? '');
    }
  }
  return attrs;
}

function child(node: XmlNode | null | undefined, localName: string): XmlNode | null {
  if (!node) return null;
  return node.children.find((item) => item.local === localName) ?? null;
}

function children(node: XmlNode | null | undefined, localName: string): XmlNode[] {
  if (!node) return [];
  return node.children.filter((item) => item.local === localName);
}

function nodeText(node: XmlNode | null | undefined): string {
  if (!node) return '';
  if (!node.children.length) return node.text;
  return node.text + node.children.map((c) => nodeText(c)).join('');
}

export function getColumnLetter(colIndex: number): string {
  let n = colIndex;
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`列号无效：${colIndex}`);
  let result = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    result = String.fromCharCode(65 + rem) + result;
    n = Math.floor((n - 1) / 26);
  }
  return result;
}

export function columnIndexFromString(letters: string): number {
  const clean = String(letters).toUpperCase().trim();
  let col = 0;
  for (let i = 0; i < clean.length; i += 1) {
    const code = clean.charCodeAt(i);
    if (code < 65 || code > 90) throw new RangeError(`列名无效：${letters}`);
    col = col * 26 + (code - 64);
  }
  return col;
}

export function parseCellRef(ref: string): CellRef {
  const match = /^\$?([A-Za-z]+)\$?(\d+)$/.exec(String(ref).trim());
  if (!match || !match[1] || !match[2]) throw new Error(`单元格坐标无效：${ref}`);
  return { col: columnIndexFromString(match[1]), row: Number.parseInt(match[2], 10) };
}

export function parseRangeRef(ref: string): RangeRef {
  const raw = String(ref).trim();
  const bang = raw.lastIndexOf('!');
  const sheet = bang >= 0 ? raw.slice(0, bang).replace(/^'|'$/g, '').replaceAll("''", "'") : null;
  const coordPart = bang >= 0 ? raw.slice(bang + 1) : raw;
  const parts = coordPart.split(':');
  const start = parseCellRef(parts[0] ?? '');
  const end = parts[1] ? parseCellRef(parts[1]) : start;
  const min_row = Math.min(start.row, end.row);
  const max_row = Math.max(start.row, end.row);
  const min_col = Math.min(start.col, end.col);
  const max_col = Math.max(start.col, end.col);
  return {
    sheet,
    min_row,
    max_row,
    min_col,
    max_col,
    minRow: min_row,
    maxRow: max_row,
    minCol: min_col,
    maxCol: max_col,
    ref: `${getColumnLetter(min_col)}${min_row}:${getColumnLetter(max_col)}${max_row}`,
  };
}

function normalizeRgb(color: ColorInput): string | null {
  if (!color) return null;
  const raw = typeof color === 'object' ? (color.rgb ?? color.value ?? '') : String(color);
  const clean = String(raw).trim().replace(/^#/, '').toUpperCase();
  if (!clean) return null;
  if (clean.length === 6) return `FF${clean}`;
  if (clean.length === 8) return clean;
  return null;
}

export class Font {
  name: string;
  size: number;
  bold: boolean;
  italic: boolean;
  color: string | null;

  constructor({ name = '宋体', size = 11, bold = false, italic = false, color = null }: FontOptions = {}) {
    this.name = name;
    this.size = size;
    this.bold = Boolean(bold);
    this.italic = Boolean(italic);
    this.color = normalizeRgb(color);
  }
}

export class PatternFill {
  fill_type: string | null;
  fgColor: FillColor;

  constructor(fillTypeOrOpts: string | PatternFillOptions | null = null, fgColor: ColorInput = null) {
    if (fillTypeOrOpts && typeof fillTypeOrOpts === 'object') {
      this.fill_type = fillTypeOrOpts.fill_type ?? fillTypeOrOpts.fillType ?? fillTypeOrOpts.patternType ?? null;
      const rgb = normalizeRgb(fillTypeOrOpts.fgColor ?? fillTypeOrOpts.startColor ?? fillTypeOrOpts.start_color);
      this.fgColor = rgb ? { type: 'rgb', rgb } : { type: null, rgb: null };
    } else {
      this.fill_type = fillTypeOrOpts;
      const rgb = normalizeRgb(fgColor);
      this.fgColor = rgb ? { type: 'rgb', rgb } : { type: null, rgb: null };
    }
  }

  get fillType(): string | null {
    return this.fill_type;
  }

  get startColor(): string | null {
    return this.fgColor?.rgb ? this.fgColor.rgb.slice(-6) : null;
  }
}

export class Side {
  style: string | null;
  color: string | null;

  constructor({ style = null, color = null }: SideOptions = {}) {
    this.style = style;
    this.color = normalizeRgb(color);
  }
}

export class Border {
  left: Side;
  right: Side;
  top: Side;
  bottom: Side;

  constructor({ left = null, right = null, top = null, bottom = null }: BorderOptions = {}) {
    this.left = left instanceof Side ? left : left ? new Side(left) : new Side();
    this.right = right instanceof Side ? right : right ? new Side(right) : new Side();
    this.top = top instanceof Side ? top : top ? new Side(top) : new Side();
    this.bottom = bottom instanceof Side ? bottom : bottom ? new Side(bottom) : new Side();
  }
}

export class Alignment {
  horizontal: string | null;
  vertical: string | null;
  wrap_text: boolean;
  shrink_to_fit: boolean;
  indent: number;

  constructor({
    horizontal = null,
    vertical = null,
    wrap_text = false,
    wrapText = undefined,
    shrink_to_fit = false,
    shrinkToFit = undefined,
    indent = 0,
  }: AlignmentOptions = {}) {
    this.horizontal = horizontal;
    this.vertical = vertical;
    this.wrap_text = Boolean(wrapText ?? wrap_text);
    this.shrink_to_fit = Boolean(shrinkToFit ?? shrink_to_fit);
    this.indent = Number(indent || 0);
  }
}

export class Comment {
  text: string;
  author: string;

  constructor(text: unknown, author = 'autoSkill') {
    this.text = String(text ?? '');
    this.author = String(author ?? 'autoSkill');
  }
}

export class Reference {
  worksheet: Worksheet | null;
  min_col: number;
  min_row: number;
  max_col: number;
  max_row: number;

  constructor(worksheet: Worksheet | null, opts: ReferenceOptions = {}) {
    const min_col = opts.min_col ?? opts.minCol ?? 1;
    const min_row = opts.min_row ?? opts.minRow ?? 1;
    const max_col = opts.max_col ?? opts.maxCol ?? min_col;
    const max_row = opts.max_row ?? opts.maxRow ?? min_row;
    this.worksheet = worksheet;
    this.min_col = min_col;
    this.min_row = min_row;
    this.max_col = max_col;
    this.max_row = max_row;
  }

  toString(): string {
    const title = String(this.worksheet?.title ?? '');
    const safeTitle = `'${title.replaceAll("'", "''")}'`;
    const start = `$${getColumnLetter(this.min_col)}$${this.min_row}`;
    if (this.min_col === this.max_col && this.min_row === this.max_row) {
      return `${safeTitle}!${start}`;
    }
    const end = `$${getColumnLetter(this.max_col)}$${this.max_row}`;
    return `${safeTitle}!${start}:${end}`;
  }
}

function makeRichText(size = 10): ChartRichText {
  return { size, font: '宋体', lang: 'zh-CN', color: '243F50' };
}

function buildStrCache(reference: Reference | null): { ptCount: number; pt: ChartStrPoint[] } {
  const pt: ChartStrPoint[] = [];
  if (reference?.worksheet) {
    let idx = 0;
    for (let r = reference.min_row; r <= reference.max_row; r += 1) {
      for (let c = reference.min_col; c <= reference.max_col; c += 1) {
        const val = reference.worksheet.cell(r, c).value;
        pt.push({ idx, v: val == null ? '' : String(val) });
        idx += 1;
      }
    }
  }
  return { ptCount: pt.length, pt };
}

function buildNumCache(reference: Reference | null): { formatCode: string; ptCount: number; pt: ChartNumPoint[] } {
  const pt: ChartNumPoint[] = [];
  if (reference?.worksheet) {
    let idx = 0;
    for (let r = reference.min_row; r <= reference.max_row; r += 1) {
      for (let c = reference.min_col; c <= reference.max_col; c += 1) {
        const raw = reference.worksheet.cell(r, c).value;
        const num = typeof raw === 'number' ? raw : Number(raw ?? 0);
        pt.push({ idx, v: Number.isFinite(num) ? num : 0 });
        idx += 1;
      }
    }
  }
  return { formatCode: '0', ptCount: pt.length, pt };
}

export class DoughnutChart {
  width: number;
  height: number;
  holeSize: number;
  firstSliceAng: number;
  legend: ChartLegend;
  dLbls: ChartDataLabels;
  series: ChartSeries[];

  constructor() {
    this.width = 12.1;
    this.height = 7;
    this.holeSize = 66;
    this.firstSliceAng = 270;
    this.legend = { position: 'b', txPr: makeRichText(10) };
    this.dLbls = {
      showVal: true, showLegendKey: false, showCatName: false, showSerName: false, showPercent: false,
      numFmt: '0;-0;;', txPr: makeRichText(11),
    };
    this.series = [];
  }

  add_data(reference: Reference, options: AddDataOptions = {}): void {
    const titlesFromData = Boolean(options.titles_from_data ?? options.titlesFromData);
    const startRow = titlesFromData ? reference.min_row + 1 : reference.min_row;
    const valRef = new Reference(reference.worksheet, {
      min_col: reference.min_col, min_row: startRow, max_col: reference.max_col, max_row: reference.max_row,
    });
    const txRef = titlesFromData
      ? new Reference(reference.worksheet, { min_col: reference.min_col, min_row: reference.min_row, max_col: reference.max_col, max_row: reference.min_row })
      : null;
    this.series.push({
      tx: txRef ? { strRef: { f: txRef.toString(), strCache: buildStrCache(txRef) } } : null,
      cat: null,
      val: { numRef: { f: valRef.toString(), numCache: buildNumCache(valRef) } },
      data_points: [],
    });
  }

  set_categories(reference: Reference): void {
    const cat: ChartRef = { strRef: { f: reference.toString(), strCache: buildStrCache(reference) } };
    for (const s of this.series) {
      s.cat = cat;
    }
  }
}

export class BarChart {
  type: string;
  grouping: string;
  overlap: number;
  gapWidth: number;
  width: number;
  height: number;
  legend: ChartLegend;
  x_axis: ChartAxis;
  y_axis: ChartAxis;
  series: ChartSeries[];

  constructor() {
    this.type = 'bar';
    this.grouping = 'stacked';
    this.overlap = 100;
    this.gapWidth = 55;
    this.width = 17.2;
    this.height = 7;
    this.legend = { position: 'b', txPr: makeRichText(10) };
    this.x_axis = { txPr: makeRichText(10), scaling: { orientation: 'maxMin' } };
    this.y_axis = { txPr: makeRichText(9), crosses: 'max', scaling: { min: 0 }, numFmt: '0', majorUnit: null };
    this.series = [];
  }

  add_data(reference: Reference, options: AddDataOptions = {}): void {
    const titlesFromData = Boolean(options.titles_from_data ?? options.titlesFromData);
    const startRow = titlesFromData ? reference.min_row + 1 : reference.min_row;
    for (let col = reference.min_col; col <= reference.max_col; col += 1) {
      const valRef = new Reference(reference.worksheet, {
        min_col: col, min_row: startRow, max_col: col, max_row: reference.max_row,
      });
      const txRef = titlesFromData
        ? new Reference(reference.worksheet, { min_col: col, min_row: reference.min_row, max_col: col, max_row: reference.min_row })
        : null;
      this.series.push({
        tx: txRef ? { strRef: { f: txRef.toString(), strCache: buildStrCache(txRef) } } : null,
        cat: null,
        val: { numRef: { f: valRef.toString(), numCache: buildNumCache(valRef) } },
        graphicalProperties: { solidFill: null, line: { noFill: true } },
      });
    }
  }

  set_categories(reference: Reference): void {
    const cat: ChartRef = { strRef: { f: reference.toString(), strCache: buildStrCache(reference) } };
    for (const s of this.series) {
      s.cat = cat;
    }
  }
}


export class Cell {
  worksheet: Worksheet;
  row: number;
  column: number;
  _value: CellValue;
  data_type: CellDataType;
  number_format: string;
  font: Font;
  fill: PatternFill;
  border: Border;
  alignment: Alignment;
  comment: Comment | null;
  isMerged: boolean;
  cachedValue?: CellValue;
  literalString?: boolean;

  constructor(worksheet: Worksheet, row: number, column: number, value: CellValue = null) {
    this.worksheet = worksheet;
    this.row = row;
    this.column = column;
    this._value = value;
    this.data_type = inferDataType(value);
    this.number_format = 'General';
    this.font = new Font();
    this.fill = new PatternFill();
    this.border = new Border();
    this.alignment = new Alignment();
    this.comment = null;
    this.isMerged = false;
  }

  get value(): CellValue {
    return this._value;
  }

  set value(v: CellValue) {
    this._value = v;
    this.data_type = inferDataType(v);
  }

  get column_letter(): string {
    return getColumnLetter(this.column);
  }

  get coordinate(): string {
    return `${this.column_letter}${this.row}`;
  }
}

function inferDataType(value: CellValue): CellDataType {
  if (value === null || value === undefined) return 'n';
  if (typeof value === 'boolean') return 'b';
  if (typeof value === 'number') return 'n';
  if (typeof value === 'string' && value.startsWith('=')) return 'f';
  return 's';
}

export class Worksheet {
  static PAPERSIZE_A3 = 8;

  workbook: Workbook;
  title: string;
  PAPERSIZE_A3: number;
  _cells: Map<string, Cell>;
  _maxRow: number;
  _maxCol: number;
  column_dimensions: Record<string, ColumnDimension>;
  row_dimensions: Record<string, RowDimension>;
  merged_cells: { ranges: RangeRef[] };
  sheet_view: SheetView;
  views: { sheetView: SheetView[] };
  sheet_properties: SheetProperties;
  page_setup: PageSetup;
  page_margins: PageMargins;
  freeze_panes: string | null;
  auto_filter: { ref: string | null };
  print_area: string | null;
  print_title_rows: string | null;
  _charts: WorkbookChart[];
  _chartAnchors: CellRef[];

  constructor(workbook: Workbook, title: string) {
    this.workbook = workbook;
    this.title = title;
    this.PAPERSIZE_A3 = 8;
    this._cells = new Map<string, Cell>(); // `${row}:${col}` -> Cell
    this._maxRow = 0;
    this._maxCol = 0;
    this.column_dimensions = new Proxy<Record<string, ColumnDimension>>({}, {
      get(target, prop) {
        if (typeof prop === 'string' && /^[A-Z]+$/i.test(prop) && !Object.hasOwn(target, prop)) {
          target[prop] = { width: null };
        }
        return typeof prop === 'string' ? target[prop] : undefined;
      },
    });
    this.row_dimensions = new Proxy<Record<string, RowDimension>>({}, {
      get(target, prop) {
        if (typeof prop === 'string' && /^\d+$/.test(prop) && !Object.hasOwn(target, prop)) {
          target[prop] = { height: null };
        }
        return typeof prop === 'string' ? target[prop] : undefined;
      },
    });
    this.merged_cells = { ranges: [] };
    this.sheet_view = { showGridLines: true, zoomScale: null, tabSelected: false };
    this.views = { sheetView: [this.sheet_view] };
    this.sheet_properties = { tabColor: null, pageSetUpPr: { fitToPage: false } };
    this.page_setup = { orientation: null, paperSize: null, fitToWidth: null, fitToHeight: null };
    this.page_margins = { left: 0.5, right: 0.5, top: 0.75, bottom: 0.75, header: 0.3, footer: 0.3 };
    this.freeze_panes = null;
    this.auto_filter = { ref: null };
    this.print_area = null;
    this.print_title_rows = null;
    this._charts = [];
    this._chartAnchors = [];
  }

  get max_row(): number {
    return this._maxRow;
  }

  get max_column(): number {
    return this._maxCol;
  }

  get dimensions(): string {
    if (!this._maxRow || !this._maxCol) return 'A1:A1';
    return `A1:${getColumnLetter(this._maxCol)}${this._maxRow}`;
  }

  cell(row: number, column: number, value: CellValue = undefined, options: CellOptions | undefined = undefined): Cell {
    const key = `${row}:${column}`;
    let existing = this._cells.get(key);
    if (!existing) {
      existing = new Cell(this, row, column, null);
      this._cells.set(key, existing);
    }
    if (row > this._maxRow) this._maxRow = row;
    if (column > this._maxCol) this._maxCol = column;
    if (value !== undefined) {
      existing.value = value;
    }
    if (options && Object.hasOwn(options, 'cachedValue')) {
      existing.cachedValue = options.cachedValue;
    }
    return existing;
  }

  getCell(ref: string): Cell {
    const { col, row } = parseCellRef(ref);
    return this.cell(row, col);
  }

  append(values: Iterable<CellValue>): number {
    const targetRow = this._maxRow + 1;
    const list = Array.isArray(values) ? values : [...values];
    for (let i = 0; i < list.length; i += 1) {
      this.cell(targetRow, i + 1, list[i]);
    }
    return targetRow;
  }

  row(rowIndex: number): Cell[] {
    const cells: Cell[] = [];
    for (let c = 1; c <= this._maxCol; c += 1) {
      cells.push(this.cell(rowIndex, c));
    }
    return cells;
  }

  merge_cells(arg: string | MergeRangeInput): void {
    let range: RangeRef;
    if (typeof arg === 'string') {
      range = parseRangeRef(arg);
    } else {
      const { start_row, end_row, start_column, end_column } = arg;
      range = {
        min_row: start_row,
        max_row: end_row,
        min_col: start_column,
        max_col: end_column,
        ref: `${getColumnLetter(start_column)}${start_row}:${getColumnLetter(end_column)}${end_row}`,
      };
    }
    this.merged_cells.ranges.push(range);
    if (range.max_row > this._maxRow) this._maxRow = range.max_row;
    if (range.max_col > this._maxCol) this._maxCol = range.max_col;
    for (let r = range.min_row; r <= range.max_row; r += 1) {
      for (let c = range.min_col; c <= range.max_col; c += 1) {
        const cell = this.cell(r, c);
        if (r !== range.min_row || c !== range.min_col) {
          cell.isMerged = true;
        }
      }
    }
  }

  add_chart(chart: WorkbookChart, anchor: string): void {
    this._charts.push(chart);
    this._chartAnchors.push(parseCellRef(anchor));
  }

  iter_rows(options: IterRowsOptions & { values_only: true }): Generator<CellValue[], void, undefined>;
  iter_rows(options?: IterRowsOptions & { values_only?: false }): Generator<Cell[], void, undefined>;
  iter_rows(options?: IterRowsOptions): Generator<Cell[] | CellValue[], void, undefined>;
  *iter_rows({ min_row = 1, max_row = this._maxRow, min_col = 1, max_col = this._maxCol, values_only = false }: IterRowsOptions = {}): Generator<Cell[] | CellValue[], void, undefined> {
    if (max_row < min_row || max_col < min_col) return;
    for (let r = min_row; r <= max_row; r += 1) {
      if (values_only) {
        const rowValues: CellValue[] = [];
        for (let c = min_col; c <= max_col; c += 1) {
          const cell = this._cells.get(`${r}:${c}`);
          rowValues.push(cell ? cell.value : null);
        }
        yield rowValues;
      } else {
        const rowCells: Cell[] = [];
        for (let c = min_col; c <= max_col; c += 1) {
          const cell = this._cells.get(`${r}:${c}`);
          rowCells.push(cell ?? this.cell(r, c));
        }
        yield rowCells;
      }
    }
  }

  [Symbol.iterator](): Generator<Cell[], void, undefined> {
    return this.iter_rows();
  }
}

export class Workbook {
  _sheets: Worksheet[];
  _activeIndex: number;

  constructor() {
    this._sheets = [new Worksheet(this, 'Sheet')];
    this._activeIndex = 0;
  }

  get worksheets(): Worksheet[] {
    return [...this._sheets];
  }

  get sheetnames(): string[] {
    return this._sheets.map((s) => s.title);
  }

  get active(): Worksheet | null {
    return this._sheets[this._activeIndex] ?? this._sheets[0] ?? null;
  }

  set active(sheet: Worksheet | null) {
    if (!sheet) return;
    const idx = this._sheets.indexOf(sheet);
    if (idx !== -1) this._activeIndex = idx;
  }

  create_sheet(title: string | null = null, index: number | null = null): Worksheet {
    const name = title || `Sheet${this._sheets.length + 1}`;
    const ws = new Worksheet(this, name);
    if (index === null || index === undefined || index >= this._sheets.length) {
      this._sheets.push(ws);
    } else {
      const pos = Math.max(0, index);
      this._sheets.splice(pos, 0, ws);
      if (this._activeIndex >= pos) this._activeIndex += 1;
    }
    return ws;
  }

  remove(sheet: Worksheet | null): void {
    if (!sheet) return;
    const idx = this._sheets.indexOf(sheet);
    if (idx === -1) return;
    this._sheets.splice(idx, 1);
    if (this._activeIndex >= this._sheets.length) {
      this._activeIndex = Math.max(0, this._sheets.length - 1);
    }
  }

  getSheet(name: string): Worksheet {
    const ws = this._sheets.find((s) => s.title === name);
    if (!ws) throw new Error(`Worksheet ${name} does not exist.`);
    return ws;
  }

  has(name: string): boolean {
    return this._sheets.some((s) => s.title === name);
  }

  toBuffer({ deterministic = false }: SaveOptions = {}): Buffer {
    return serializeWorkbook(this, { deterministic });
  }

  save(destination: string | null | undefined, { deterministic = false }: SaveOptions = {}): Buffer {
    const buf = this.toBuffer({ deterministic });
    if (destination != null) {
      atomicWrite(String(destination), buf);
    }
    return buf;
  }

  close(): void { /* noop */ }

  [Symbol.iterator](): ArrayIterator<Worksheet> {
    return this._sheets[Symbol.iterator]();
  }
}

// --- OOXML Writer ---

interface StyleableCell {
  font: Font;
  fill: PatternFill;
  border: Border;
  alignment: Alignment;
  number_format: string;
}

interface CellXf {
  numFmtId: number;
  fontId: number;
  fillId: number;
  borderId: number;
  alignment: Alignment;
}

interface CommentEntry {
  coordinate: string;
  row: number;
  col: number;
  comment: Comment;
}

interface ZipOutputFile {
  name: string;
  data: string | Buffer;
}

class StyleRegistry {
  fonts: Font[];
  fontKeys: Map<string, number>;
  fills: string[];
  fillKeys: Map<string, number>;
  borders: string[];
  borderKeys: Map<string, number>;
  numFmts: Map<string, number>;
  nextNumFmtId: number;
  builtinFmts: Map<string, number>;
  cellXfs: CellXf[];
  xfKeys: Map<string, number>;

  constructor() {
    this.fonts = [];
    this.fontKeys = new Map<string, number>();
    this.fills = [
      '<fill><patternFill patternType="none"/></fill>',
      '<fill><patternFill patternType="gray125"/></fill>',
    ];
    this.fillKeys = new Map<string, number>([['none', 0], ['gray125', 1]]);
    this.borders = ['<border><left/><right/><top/><bottom/><diagonal/></border>'];
    this.borderKeys = new Map<string, number>([['empty', 0]]);
    this.numFmts = new Map<string, number>();
    this.nextNumFmtId = 164;
    this.builtinFmts = new Map<string, number>([['General', 0], ['0', 1], ['0.00', 2], ['0%', 9], ['0.0%', 10]]);
    this.cellXfs = [];
    this.xfKeys = new Map<string, number>();

    // Index 0 default style.
    this.register({
      font: new Font(),
      fill: new PatternFill(),
      border: new Border(),
      alignment: new Alignment(),
      number_format: 'General',
    });
  }

  private fontId(font: Font | null | undefined): number {
    const f = font || new Font();
    const key = `${f.name}|${f.size}|${f.bold ? 1 : 0}|${f.italic ? 1 : 0}|${f.color ?? ''}`;
    const existing = this.fontKeys.get(key);
    if (existing !== undefined) return existing;
    const id = this.fonts.length;
    this.fonts.push(f);
    this.fontKeys.set(key, id);
    return id;
  }

  private fillId(fill: PatternFill | null | undefined): number {
    const fl = fill || new PatternFill();
    if (fl.fill_type !== 'solid' || !fl.fgColor?.rgb) return 0;
    const key = `solid:${fl.fgColor.rgb}`;
    const existing = this.fillKeys.get(key);
    if (existing !== undefined) return existing;
    const id = this.fills.length;
    this.fills.push(`<fill><patternFill patternType="solid"><fgColor rgb="${fl.fgColor.rgb}"/><bgColor indexed="64"/></patternFill></fill>`);
    this.fillKeys.set(key, id);
    return id;
  }

  private sideXml(tag: string, side: Side | null | undefined): string {
    if (!side?.style) return `<${tag}/>`;
    const color = side.color ? `<color rgb="${side.color}"/>` : '';
    return `<${tag} style="${side.style}">${color}</${tag}>`;
  }

  private borderId(border: Border | null | undefined): number {
    const b = border || new Border();
    const sides = ['left', 'right', 'top', 'bottom'] as const;
    const key = sides.map((k) => `${b[k]?.style ?? ''}:${b[k]?.color ?? ''}`).join('|');
    if (key === '|||') return 0;
    const existing = this.borderKeys.get(key);
    if (existing !== undefined) return existing;
    const id = this.borders.length;
    const xml = `<border>${this.sideXml('left', b.left)}${this.sideXml('right', b.right)}${this.sideXml('top', b.top)}${this.sideXml('bottom', b.bottom)}<diagonal/></border>`;
    this.borders.push(xml);
    this.borderKeys.set(key, id);
    return id;
  }

  private numFmtId(fmt: string | null | undefined): number {
    const format = fmt || 'General';
    const builtin = this.builtinFmts.get(format);
    if (builtin !== undefined) return builtin;
    const existing = this.numFmts.get(format);
    if (existing !== undefined) return existing;
    const id = this.nextNumFmtId;
    this.nextNumFmtId += 1;
    this.numFmts.set(format, id);
    return id;
  }

  register(cell: StyleableCell): number {
    const fontId = this.fontId(cell.font);
    const fillId = this.fillId(cell.fill);
    const borderId = this.borderId(cell.border);
    const numFmtId = this.numFmtId(cell.number_format);
    const a = cell.alignment || new Alignment();
    const alignKey = `${a.horizontal ?? ''}|${a.vertical ?? ''}|${a.wrap_text ? 1 : 0}|${a.shrink_to_fit ? 1 : 0}|${a.indent || 0}`;
    const key = `${numFmtId}|${fontId}|${fillId}|${borderId}|${alignKey}`;
    const existing = this.xfKeys.get(key);
    if (existing !== undefined) return existing;
    const id = this.cellXfs.length;
    this.cellXfs.push({ numFmtId, fontId, fillId, borderId, alignment: a });
    this.xfKeys.set(key, id);
    return id;
  }

  toXml(): string {
    const numFmtsXml = this.numFmts.size
      ? `<numFmts count="${this.numFmts.size}">${Array.from(this.numFmts.entries()).map(([code, id]) => `<numFmt numFmtId="${id}" formatCode="${escapeXml(code)}"/>`).join('')}</numFmts>`
      : '';
    const fontsXml = `<fonts count="${this.fonts.length}">${this.fonts.map((f) => {
      const bold = f.bold ? '<b/>' : '';
      const italic = f.italic ? '<i/>' : '';
      const color = f.color ? `<color rgb="${f.color}"/>` : '';
      return `<font>${bold}${italic}<sz val="${f.size}"/>${color}<name val="${escapeXml(f.name)}"/></font>`;
    }).join('')}</fonts>`;
    const fillsXml = `<fills count="${this.fills.length}">${this.fills.join('')}</fills>`;
    const bordersXml = `<borders count="${this.borders.length}">${this.borders.join('')}</borders>`;
    const xfsXml = `<cellXfs count="${this.cellXfs.length}">${this.cellXfs.map((xf) => {
      const a = xf.alignment;
      const alignAttrs: string[] = [];
      if (a.horizontal) alignAttrs.push(`horizontal="${a.horizontal}"`);
      if (a.vertical) alignAttrs.push(`vertical="${a.vertical}"`);
      if (a.wrap_text) alignAttrs.push('wrapText="1"');
      if (a.shrink_to_fit) alignAttrs.push('shrinkToFit="1"');
      if (a.indent) alignAttrs.push(`indent="${a.indent}"`);
      const alignTag = alignAttrs.length ? `<alignment ${alignAttrs.join(' ')}/>` : '';
      return `<xf numFmtId="${xf.numFmtId}" fontId="${xf.fontId}" fillId="${xf.fillId}" borderId="${xf.borderId}" xfId="0" applyNumberFormat="${xf.numFmtId ? 1 : 0}" applyFont="1" applyFill="${xf.fillId ? 1 : 0}" applyBorder="${xf.borderId ? 1 : 0}" applyAlignment="${alignTag ? 1 : 0}">${alignTag}</xf>`;
    }).join('')}</cellXfs>`;
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="${NS_SPREADSHEET}">${numFmtsXml}${fontsXml}${fillsXml}${bordersXml}<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>${xfsXml}<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
  }
}

function serializeTxPr(txPr: ChartRichText | null | undefined): string {
  const info = txPr || makeRichText(10);
  const sz = Math.round((info.size || 10) * 100);
  const face = escapeXml(info.font || '宋体');
  const lang = escapeXml(info.lang || 'zh-CN');
  const color = normalizeRgb(info.color || '243F50')?.slice(2) || '243F50';
  const rPr = `<a:defRPr lang="${lang}" sz="${sz}"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:latin typeface="${face}"/><a:ea typeface="${face}"/></a:defRPr>`;
  return `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr>${rPr}</a:pPr><a:endParaRPr lang="${lang}"/></a:p></c:txPr>`;
}

function serializeStrRef(strRef: ChartStrRef | null | undefined): string {
  if (!strRef) return '';
  const pts = (strRef.strCache?.pt || []).map((p) => `<c:pt idx="${p.idx}"><c:v>${escapeXml(p.v)}</c:v></c:pt>`).join('');
  return `<c:strRef><c:f>${escapeXml(strRef.f)}</c:f><c:strCache><c:ptCount val="${strRef.strCache?.pt?.length ?? 0}"/>${pts}</c:strCache></c:strRef>`;
}

function serializeNumRef(numRef: ChartNumRef | null | undefined): string {
  if (!numRef) return '';
  const pts = (numRef.numCache?.pt || []).map((p) => `<c:pt idx="${p.idx}"><c:v>${p.v}</c:v></c:pt>`).join('');
  const fmt = escapeXml(numRef.numCache?.formatCode || '0');
  return `<c:numRef><c:f>${escapeXml(numRef.f)}</c:f><c:numCache><c:formatCode>${fmt}</c:formatCode><c:ptCount val="${numRef.numCache?.pt?.length ?? 0}"/>${pts}</c:numCache></c:numRef>`;
}

function serializeDoughnutChart(chart: DoughnutChart): string {
  const serXml = chart.series.map((s, idx) => {
    const dPts = (s.data_points || []).map((dp) => {
      const fill = normalizeRgb(dp.graphicalProperties?.solidFill)?.slice(2) || '95A6B5';
      const line = normalizeRgb(dp.graphicalProperties?.line?.solidFill)?.slice(2) || 'FFFFFF';
      return `<c:dPt><c:idx val="${dp.idx}"/><c:spPr><a:solidFill><a:srgbClr val="${fill}"/></a:solidFill><a:ln><a:solidFill><a:srgbClr val="${line}"/></a:solidFill></a:ln></c:spPr></c:dPt>`;
    }).join('');
    const cat = s.cat ? `<c:cat>${serializeStrRef(s.cat.strRef)}</c:cat>` : '';
    const val = s.val ? `<c:val>${serializeNumRef(s.val.numRef)}</c:val>` : '';
    return `<c:ser><c:idx val="${idx}"/><c:order val="${idx}"/>${dPts}${cat}${val}</c:ser>`;
  }).join('');
  const lbl: ChartDataLabels = chart.dLbls || {};
  const dLblsXml = `<c:dLbls><c:numFmt formatCode="${escapeXml(lbl.numFmt || '0;-0;;')}" sourceLinked="0"/>${serializeTxPr(lbl.txPr)}<c:showLegendKey val="${lbl.showLegendKey ? 1 : 0}"/><c:showVal val="${lbl.showVal ? 1 : 0}"/><c:showCatName val="${lbl.showCatName ? 1 : 0}"/><c:showSerName val="${lbl.showSerName ? 1 : 0}"/><c:showPercent val="${lbl.showPercent ? 1 : 0}"/></c:dLbls>`;
  const legendXml = `<c:legend><c:legendPos val="${escapeXml(chart.legend?.position || 'b')}"/>${serializeTxPr(chart.legend?.txPr)}</c:legend>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><c:chartSpace xmlns:c="${NS_CHART}" xmlns:a="${NS_DRAWING_MAIN}" xmlns:r="${NS_OFFICE_REL}"><c:chart><c:autoTitleDeleted val="1"/><c:plotArea><c:doughnutChart><c:varyColors val="1"/>${serXml}${dLblsXml}<c:firstSliceAng val="${chart.firstSliceAng ?? 270}"/><c:holeSize val="${chart.holeSize ?? 66}"/></c:doughnutChart></c:plotArea>${legendXml}<c:plotVisOnly val="1"/></c:chart></c:chartSpace>`;
}

function serializeBarChart(chart: BarChart): string {
  const serXml = chart.series.map((s, idx) => {
    const fill = normalizeRgb(s.graphicalProperties?.solidFill)?.slice(2) || '95A6B5';
    const tx = s.tx ? `<c:tx>${serializeStrRef(s.tx.strRef)}</c:tx>` : '';
    const cat = s.cat ? `<c:cat>${serializeStrRef(s.cat.strRef)}</c:cat>` : '';
    const val = s.val ? `<c:val>${serializeNumRef(s.val.numRef)}</c:val>` : '';
    return `<c:ser><c:idx val="${idx}"/><c:order val="${idx}"/>${tx}<c:spPr><a:solidFill><a:srgbClr val="${fill}"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr>${cat}${val}</c:ser>`;
  }).join('');
  const xOrient = chart.x_axis?.scaling?.orientation || 'maxMin';
  const yMin = chart.y_axis?.scaling?.min ?? 0;
  const yCrosses = chart.y_axis?.crosses || 'max';
  const yFmt = escapeXml(chart.y_axis?.numFmt || '0');
  const majorUnit = chart.y_axis?.majorUnit ? `<c:majorUnit val="${chart.y_axis.majorUnit}"/>` : '';
  const legendXml = `<c:legend><c:legendPos val="${escapeXml(chart.legend?.position || 'b')}"/>${serializeTxPr(chart.legend?.txPr)}</c:legend>`;
  const catAx = `<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="${xOrient}"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:tickLblPos val="nextTo"/>${serializeTxPr(chart.x_axis?.txPr)}<c:crossAx val="2"/><c:crosses val="autoZero"/></c:catAx>`;
  const valAx = `<c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/><c:min val="${yMin}"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:numFmt formatCode="${yFmt}" sourceLinked="0"/><c:tickLblPos val="nextTo"/>${serializeTxPr(chart.y_axis?.txPr)}<c:crossAx val="1"/><c:crosses val="${yCrosses}"/>${majorUnit}</c:valAx>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><c:chartSpace xmlns:c="${NS_CHART}" xmlns:a="${NS_DRAWING_MAIN}" xmlns:r="${NS_OFFICE_REL}"><c:chart><c:autoTitleDeleted val="1"/><c:plotArea><c:barChart><c:barDir val="${escapeXml(chart.type || 'bar')}"/><c:grouping val="${escapeXml(chart.grouping || 'stacked')}"/><c:varyColors val="0"/>${serXml}<c:gapWidth val="${chart.gapWidth ?? 55}"/><c:overlap val="${chart.overlap ?? 100}"/><c:axId val="1"/><c:axId val="2"/></c:barChart>${catAx}${valAx}</c:plotArea>${legendXml}<c:plotVisOnly val="1"/></c:chart></c:chartSpace>`;
}

function serializeDrawing(charts: WorkbookChart[], anchors: CellRef[], relIds: string[]): string {
  const frames = charts.map((chart, idx) => {
    const anchor = anchors[idx] || { col: 1, row: 11 };
    const cx = Math.round((chart.width || 12) * 360000);
    const cy = Math.round((chart.height || 7) * 360000);
    const col0 = Math.max(0, anchor.col - 1);
    const row0 = Math.max(0, anchor.row - 1);
    const rId = relIds[idx] ?? '';
    return `<xdr:oneCellAnchor><xdr:from><xdr:col>${col0}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${row0}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:ext cx="${cx}" cy="${cy}"/><xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${idx + 2}" name="Chart ${idx + 1}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="${NS_CHART}"><c:chart xmlns:c="${NS_CHART}" xmlns:r="${NS_OFFICE_REL}" r:id="${rId}"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:oneCellAnchor>`;
  }).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><xdr:wsDr xmlns:xdr="${NS_DRAWING_SPREADSHEET}" xmlns:a="${NS_DRAWING_MAIN}">${frames}</xdr:wsDr>`;
}

function serializeComments(commentsList: CommentEntry[]): { commentsXml: string; vmlXml: string } {
  const authors: string[] = [];
  const authorIds = new Map<string, number>();
  for (const item of commentsList) {
    if (!authorIds.has(item.comment.author)) {
      authorIds.set(item.comment.author, authors.length);
      authors.push(item.comment.author);
    }
  }
  const authorsXml = `<authors>${authors.map((a) => `<author>${escapeXml(a)}</author>`).join('')}</authors>`;
  const itemsXml = `<commentList>${commentsList.map((item) => {
    const aId = authorIds.get(item.comment.author) ?? 0;
    return `<comment ref="${item.coordinate}" authorId="${aId}"><text><t xml:space="preserve">${escapeXml(item.comment.text)}</t></text></comment>`;
  }).join('')}</commentList>`;
  const commentsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><comments xmlns="${NS_SPREADSHEET}">${authorsXml}${itemsXml}</comments>`;

  const shapeType = '<v:shapetype id="_x0000_t202" coordsize="21600,21600" o:spt="202" path="m,l,21600r21600,l21600,xe"><v:stroke joinstyle="miter"/><v:path gradientshapeok="t" o:connecttype="rect"/></v:shapetype>';
  const shapes = commentsList.map((item, idx) => `<v:shape id="_x0000_s${1025 + idx}" type="#_x0000_t202" style="position:absolute;margin-left:60pt;margin-top:2pt;width:200pt;height:70pt;visibility:hidden" fillcolor="#ffffe1" o:insetmode="auto"><v:fill color2="#ffffe1"/><v:shadow on="t" color="black" obscured="t"/><v:path o:connecttype="none"/><v:textbox style="mso-direction-alt:auto"><div style="text-align:left"/></v:textbox><x:ClientData ObjectType="Note"><x:MoveWithCells/><x:SizeWithCells/><x:AutoFill>False</x:AutoFill><x:Row>${item.row - 1}</x:Row><x:Column>${item.col - 1}</x:Column></x:ClientData></v:shape>`).join('');
  const vmlXml = `<xml xmlns:v="${NS_VML}" xmlns:o="${NS_OFFICE}" xmlns:x="${NS_EXCEL}">${shapeType}${shapes}</xml>`;

  return { commentsXml, vmlXml };
}

function serializeSheet(
  ws: Worksheet,
  styles: StyleRegistry,
  { drawingRelId = null, vmlRelId = null }: { drawingRelId?: string | null; vmlRelId?: string | null } = {},
): { xml: string; commentsList: CommentEntry[] } {
  const commentsList: CommentEntry[] = [];
  const sheetViewAttrs: string[] = [];
  if (!ws.sheet_view.showGridLines) sheetViewAttrs.push('showGridLines="0"');
  if (ws.sheet_view.tabSelected || ws.workbook.active === ws) sheetViewAttrs.push('tabSelected="1"');
  if (ws.sheet_view.zoomScale) sheetViewAttrs.push(`zoomScale="${ws.sheet_view.zoomScale}"`);
  sheetViewAttrs.push('workbookViewId="0"');

  let paneXml = '';
  if (ws.freeze_panes) {
    const { col, row } = parseCellRef(ws.freeze_panes);
    const xSplit = col - 1;
    const ySplit = row - 1;
    const activePane = xSplit > 0 && ySplit > 0 ? 'bottomRight' : (ySplit > 0 ? 'bottomLeft' : 'topRight');
    const splitAttrs: string[] = [];
    if (xSplit > 0) splitAttrs.push(`xSplit="${xSplit}"`);
    if (ySplit > 0) splitAttrs.push(`ySplit="${ySplit}"`);
    paneXml = `<pane ${splitAttrs.join(' ')} topLeftCell="${ws.freeze_panes}" activePane="${activePane}" state="frozen"/><selection pane="${activePane}" activeCell="${ws.freeze_panes}" sqref="${ws.freeze_panes}"/>`;
  }

  const sheetViewsXml = `<sheetViews><sheetView ${sheetViewAttrs.join(' ')}>${paneXml}</sheetView></sheetViews>`;

  const tabColor = normalizeRgb(ws.sheet_properties?.tabColor);
  const tabColorXml = tabColor ? `<tabColor rgb="${tabColor}"/>` : '';
  const fitToPage = ws.sheet_properties?.pageSetUpPr?.fitToPage ? '<pageSetUpPr fitToPage="1"/>' : '';
  const sheetPrXml = (tabColorXml || fitToPage) ? `<sheetPr>${tabColorXml}${fitToPage}</sheetPr>` : '';

  const colEntries = Object.entries(ws.column_dimensions)
    .filter(([, dim]) => dim && dim.width != null)
    .map(([letter, dim]) => ({ idx: columnIndexFromString(letter), width: dim.width }))
    .sort((a, b) => a.idx - b.idx);
  const colsXml = colEntries.length
    ? `<cols>${colEntries.map((c) => `<col min="${c.idx}" max="${c.idx}" width="${c.width}" customWidth="1"/>`).join('')}</cols>`
    : '';

  const rowsXmlParts: string[] = [];
  for (let r = 1; r <= ws.max_row; r += 1) {
    const rowDim = ws.row_dimensions[String(r)];
    const htAttr = rowDim && rowDim.height != null ? ` ht="${rowDim.height}" customHeight="1"` : '';
    const cellsXml: string[] = [];
    for (let c = 1; c <= ws.max_column; c += 1) {
      const cell = ws._cells.get(`${r}:${c}`);
      if (!cell) continue;
      if (cell.comment) {
        commentsList.push({ coordinate: cell.coordinate, row: r, col: c, comment: cell.comment });
      }
      const styleId = styles.register(cell);
      const val = cell.value;
      if (val === null || val === undefined) {
        if (styleId > 0) cellsXml.push(`<c r="${cell.coordinate}" s="${styleId}"/>`);
        continue;
      }
      if (typeof val === 'boolean') {
        cellsXml.push(`<c r="${cell.coordinate}" s="${styleId}" t="b"><v>${val ? 1 : 0}</v></c>`);
      } else if (typeof val === 'number' && Number.isFinite(val)) {
        cellsXml.push(`<c r="${cell.coordinate}" s="${styleId}" t="n"><v>${val}</v></c>`);
      } else if (typeof val === 'string' && val.startsWith('=') && cell.data_type !== 's' && !cell.literalString) {
        const formula = escapeXml(val.slice(1));
        const cached = cell.cachedValue !== undefined && cell.cachedValue !== null
          ? `<v>${escapeXml(String(cell.cachedValue))}</v>`
          : '';
        cellsXml.push(`<c r="${cell.coordinate}" s="${styleId}"><f>${formula}</f>${cached}</c>`);
      } else {
        const raw = String(val);
        const stripped = ILLEGAL_CHARACTERS_RE.test(raw)
          ? raw.replace(ILLEGAL_CHARACTERS_GLOBAL_RE, '')
          : raw;
        const text = stripped.replace(/_x([0-9a-fA-F]{4})_/g, '_x005F_x$1_');
        cellsXml.push(`<c r="${cell.coordinate}" s="${styleId}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`);
      }
    }
    if (cellsXml.length || htAttr) {
      rowsXmlParts.push(`<row r="${r}"${htAttr}>${cellsXml.join('')}</row>`);
    }
  }
  const sheetDataXml = `<sheetData>${rowsXmlParts.join('')}</sheetData>`;

  const merges = ws.merged_cells.ranges;
  const mergeXml = merges.length
    ? `<mergeCells count="${merges.length}">${merges.map((m) => `<mergeCell ref="${m.ref}"/>`).join('')}</mergeCells>`
    : '';
  const autoFilterXml = ws.auto_filter?.ref ? `<autoFilter ref="${ws.auto_filter.ref}"/>` : '';

  const m = ws.page_margins;
  const marginsXml = `<pageMargins left="${m.left}" right="${m.right}" top="${m.top}" bottom="${m.bottom}" header="${m.header}" footer="${m.footer}"/>`;

  const ps = ws.page_setup;
  const psAttrs: string[] = [];
  if (ps.paperSize != null) psAttrs.push(`paperSize="${ps.paperSize}"`);
  if (ps.orientation) psAttrs.push(`orientation="${ps.orientation}"`);
  if (ps.fitToWidth != null) psAttrs.push(`fitToWidth="${ps.fitToWidth}"`);
  if (ps.fitToHeight != null) psAttrs.push(`fitToHeight="${ps.fitToHeight}"`);
  const pageSetupXml = psAttrs.length ? `<pageSetup ${psAttrs.join(' ')}/>` : '';

  const drawingXml = drawingRelId ? `<drawing r:id="${drawingRelId}"/>` : '';
  const legacyXml = vmlRelId ? `<legacyDrawing r:id="${vmlRelId}"/>` : '';

  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="${NS_SPREADSHEET}" xmlns:r="${NS_OFFICE_REL}">${sheetPrXml}<dimension ref="${ws.dimensions}"/>${sheetViewsXml}<sheetFormatPr defaultRowHeight="15"/>${colsXml}${sheetDataXml}${mergeXml}${autoFilterXml}${marginsXml}${pageSetupXml}${drawingXml}${legacyXml}</worksheet>`;
  return { xml, commentsList };
}

function serializeWorkbook(wb: Workbook, { deterministic = false }: SaveOptions = {}): Buffer {
  const styles = new StyleRegistry();
  const files: ZipOutputFile[] = [];
  const overrides: string[] = [];
  const wbRels: string[] = [];
  const definedNames: string[] = [];
  let chartCounter = 0;
  let drawingCounter = 0;
  let commentCounter = 0;

  wb.worksheets.forEach((ws, idx) => {
    const sheetIdx = idx + 1;
    const sheetPath = `xl/worksheets/sheet${sheetIdx}.xml`;
    wbRels.push(`<Relationship Id="rId${sheetIdx}" Type="${REL_WORKSHEET}" Target="worksheets/sheet${sheetIdx}.xml"/>`);
    overrides.push(`<Override PartName="/${sheetPath}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`);

    const sheetRels: string[] = [];
    let drawingRelId: string | null = null;
    if (ws._charts.length) {
      drawingCounter += 1;
      const drawingId = drawingCounter;
      const drawingPath = `xl/drawings/drawing${drawingId}.xml`;
      drawingRelId = 'rIdDrawing';
      sheetRels.push(`<Relationship Id="${drawingRelId}" Type="${REL_DRAWING}" Target="../drawings/drawing${drawingId}.xml"/>`);
      overrides.push(`<Override PartName="/${drawingPath}" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`);

      const drawingRels: string[] = [];
      const chartRelIds: string[] = [];
      for (const chart of ws._charts) {
        chartCounter += 1;
        const cId = chartCounter;
        const chartPath = `xl/charts/chart${cId}.xml`;
        const rId = `rIdChart${cId}`;
        chartRelIds.push(rId);
        drawingRels.push(`<Relationship Id="${rId}" Type="${REL_CHART}" Target="../charts/chart${cId}.xml"/>`);
        overrides.push(`<Override PartName="/${chartPath}" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`);
        const chartXml = chart instanceof DoughnutChart ? serializeDoughnutChart(chart) : serializeBarChart(chart);
        files.push({ name: chartPath, data: chartXml });
      }
      files.push({ name: drawingPath, data: serializeDrawing(ws._charts, ws._chartAnchors, chartRelIds) });
      files.push({
        name: `xl/drawings/_rels/drawing${drawingId}.xml.rels`,
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${NS_PKG_REL}">${drawingRels.join('')}</Relationships>`,
      });
    }

    // Pre-scan comments to know whether vmlDrawing relationship is needed before serializing sheet XML.
    let hasComments = false;
    for (const cell of ws._cells.values()) {
      if (cell.comment) {
        hasComments = true;
        break;
      }
    }
    let vmlRelId: string | null = null;
    let commentIdx: number | null = null;
    if (hasComments) {
      commentCounter += 1;
      commentIdx = commentCounter;
      vmlRelId = 'rIdVml';
      sheetRels.push(`<Relationship Id="rIdComments" Type="${REL_COMMENTS}" Target="../comments${commentIdx}.xml"/>`);
      sheetRels.push(`<Relationship Id="${vmlRelId}" Type="${REL_VML}" Target="../drawings/comments${commentIdx}.vml"/>`);
      overrides.push(`<Override PartName="/xl/comments${commentIdx}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml"/>`);
    }

    const { xml: sheetXml, commentsList } = serializeSheet(ws, styles, { drawingRelId, vmlRelId });
    files.push({ name: sheetPath, data: sheetXml });

    if (hasComments && commentsList.length) {
      const { commentsXml, vmlXml } = serializeComments(commentsList);
      files.push({ name: `xl/comments${commentIdx}.xml`, data: commentsXml });
      files.push({ name: `xl/drawings/comments${commentIdx}.vml`, data: vmlXml });
    }

    if (sheetRels.length) {
      files.push({
        name: `xl/worksheets/_rels/sheet${sheetIdx}.xml.rels`,
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${NS_PKG_REL}">${sheetRels.join('')}</Relationships>`,
      });
    }

    const safeTitle = `'${ws.title.replaceAll("'", "''")}'`;
    if (ws.print_area) {
      const p = parseRangeRef(ws.print_area);
      const start = `$${getColumnLetter(p.min_col)}$${p.min_row}`;
      const end = `$${getColumnLetter(p.max_col)}$${p.max_row}`;
      definedNames.push(`<definedName name="_xlnm.Print_Area" localSheetId="${idx}">${safeTitle}!${start}:${end}</definedName>`);
    }
    if (ws.print_title_rows) {
      const parts = String(ws.print_title_rows).split(':');
      const r1 = (parts[0] ?? '').replace('$', '');
      const r2 = (parts[1] ?? parts[0] ?? '').replace('$', '');
      definedNames.push(`<definedName name="_xlnm.Print_Titles" localSheetId="${idx}">${safeTitle}!$${r1}:$${r2}</definedName>`);
    }
  });

  const stylesRelId = `rId${wb.worksheets.length + 1}`;
  wbRels.push(`<Relationship Id="${stylesRelId}" Type="${REL_STYLES}" Target="styles.xml"/>`);
  overrides.push('<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>');
  overrides.push('<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>');
  overrides.push('<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>');

  const activeIdx = wb.active ? Math.max(0, wb.worksheets.indexOf(wb.active)) : 0;
  const sheetsTag = `<sheets>${wb.worksheets.map((ws, i) => `<sheet name="${escapeXml(ws.title)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets>`;
  const definedNamesTag = definedNames.length ? `<definedNames>${definedNames.join('')}</definedNames>` : '';
  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="${NS_SPREADSHEET}" xmlns:r="${NS_OFFICE_REL}"><bookViews><workbookView activeTab="${activeIdx}"/></bookViews>${sheetsTag}${definedNamesTag}</workbook>`;

  const wbRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${NS_PKG_REL}">${wbRels.join('')}</Relationships>`;
  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${NS_PKG_REL}"><Relationship Id="rId1" Type="${REL_DOCUMENT}" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="${REL_CORE_PROPS}" Target="docProps/core.xml"/></Relationships>`;
  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${NS_CONTENT_TYPES}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="vml" ContentType="application/vnd.openxmlformats-officedocument.vmlDrawing"/>${overrides.join('')}</Types>`;
  const stampXml = deterministic
    ? ''
    : `<dcterms:created xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="dcterms:W3CDTF">${new Date().toISOString()}</dcterms:created><dcterms:modified xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="dcterms:W3CDTF">${new Date().toISOString()}</dcterms:modified>`;
  const coreXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="${NS_CP}" xmlns:dc="${NS_DC}" xmlns:dcterms="${NS_DCTERMS}"><dc:creator>autoSkill</dc:creator>${stampXml}</cp:coreProperties>`;

  const allFiles: ZipOutputFile[] = [
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: rootRelsXml },
    { name: 'docProps/core.xml', data: coreXml },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: wbRelsXml },
    { name: 'xl/styles.xml', data: styles.toXml() },
    ...files,
  ];
  return packZip(allFiles, { deterministic });
}

// --- OOXML Reader ---

interface ZipEntryInfo {
  filename: string;
  isDir: boolean;
}

interface XlsxZipReader {
  has(name: string): boolean;
  readText(name: string): string;
  entries(): ZipEntryInfo[];
  readEntry(info: ZipEntryInfo): Buffer;
}

interface ZipRelationship {
  id: string;
  type: string;
  target: string;
}

interface ParsedStyles {
  fonts: Font[];
  fills: PatternFill[];
  borders: Border[];
  numFmts: Map<number, string>;
  xfs: CellXf[];
}

interface ParsedComment {
  ref: string;
  comment: Comment;
}

function resolveRelTarget(baseDir: string, target: string): string {
  const clean = String(target || '').replaceAll('\\', '/');
  if (clean.startsWith('/')) return clean.slice(1);
  return posix.normalize(baseDir ? `${baseDir}/${clean}` : clean);
}

function parseRelationships(zip: XlsxZipReader, relsPath: string): Map<string, ZipRelationship> {
  if (!zip.has(relsPath)) return new Map<string, ZipRelationship>();
  const root = parseXml(zip.readText(relsPath));
  const map = new Map<string, ZipRelationship>();
  for (const rel of children(root, 'Relationship')) {
    const id = rel.attrs.Id ?? '';
    map.set(id, { id, type: rel.attrs.Type ?? '', target: rel.attrs.Target ?? '' });
  }
  return map;
}

function parseSharedStrings(zip: XlsxZipReader): string[] {
  if (!zip.has('xl/sharedStrings.xml')) return [];
  const root = parseXml(zip.readText('xl/sharedStrings.xml'));
  return children(root, 'si').map((si) => {
    const runs = children(si, 'r');
    if (runs.length) {
      return runs.map((r) => nodeText(child(r, 't'))).join('');
    }
    return nodeText(child(si, 't'));
  });
}

function parseStyles(zip: XlsxZipReader): ParsedStyles {
  const defaults: ParsedStyles = {
    fonts: [new Font()],
    fills: [new PatternFill()],
    borders: [new Border()],
    numFmts: new Map<number, string>(),
    xfs: [{ fontId: 0, fillId: 0, borderId: 0, numFmtId: 0, alignment: new Alignment() }],
  };
  if (!zip.has('xl/styles.xml')) return defaults;
  const root = parseXml(zip.readText('xl/styles.xml'));

  const numFmts = new Map<number, string>();
  const numFmtsNode = child(root, 'numFmts');
  for (const nf of children(numFmtsNode, 'numFmt')) {
    numFmts.set(Number(nf.attrs.numFmtId), nf.attrs.formatCode ?? 'General');
  }

  const fontsNode = child(root, 'fonts');
  const fonts = children(fontsNode, 'font').map((fn) => {
    const name = child(fn, 'name')?.attrs?.val || 'Calibri';
    const size = Number(child(fn, 'sz')?.attrs?.val || 11);
    const bold = Boolean(child(fn, 'b'));
    const italic = Boolean(child(fn, 'i'));
    const color = child(fn, 'color')?.attrs?.rgb || null;
    return new Font({ name, size, bold, italic, color });
  });

  const fillsNode = child(root, 'fills');
  const fills = children(fillsNode, 'fill').map((fl) => {
    const pf = child(fl, 'patternFill');
    const pattern = pf?.attrs?.patternType || null;
    const fg = child(pf, 'fgColor');
    const rgb = fg?.attrs?.rgb || null;
    if (pattern === 'solid' && rgb) {
      return new PatternFill('solid', rgb);
    }
    if (pattern === 'solid' && fg?.attrs?.indexed) {
      return new PatternFill('solid', null);
    }
    return new PatternFill(pattern, null);
  });

  const bordersNode = child(root, 'borders');
  const borders = children(bordersNode, 'border').map((bd) => {
    const parseSide = (sideName: string): Side => {
      const s = child(bd, sideName);
      if (!s?.attrs?.style) return new Side();
      return new Side({ style: s.attrs.style, color: child(s, 'color')?.attrs?.rgb || null });
    };
    return new Border({
      left: parseSide('left'),
      right: parseSide('right'),
      top: parseSide('top'),
      bottom: parseSide('bottom'),
    });
  });

  const xfsNode = child(root, 'cellXfs');
  const xfs = children(xfsNode, 'xf').map((xf) => {
    const alignNode = child(xf, 'alignment');
    const alignment = alignNode
      ? new Alignment({
          horizontal: alignNode.attrs.horizontal || null,
          vertical: alignNode.attrs.vertical || null,
          wrap_text: alignNode.attrs.wrapText === '1' || alignNode.attrs.wrapText === 'true',
          shrink_to_fit: alignNode.attrs.shrinkToFit === '1' || alignNode.attrs.shrinkToFit === 'true',
          indent: Number(alignNode.attrs.indent || 0),
        })
      : new Alignment();
    return {
      fontId: Number(xf.attrs.fontId || 0),
      fillId: Number(xf.attrs.fillId || 0),
      borderId: Number(xf.attrs.borderId || 0),
      numFmtId: Number(xf.attrs.numFmtId || 0),
      alignment,
    };
  });

  return { fonts, fills, borders, numFmts, xfs };
}

function parseChartRef(refNode: XmlNode | null): ChartRef | null {
  if (!refNode) return null;
  const f = nodeText(child(refNode, 'f'));
  const strCacheNode = child(refNode, 'strCache');
  const numCacheNode = child(refNode, 'numCache');
  if (strCacheNode) {
    const pt: ChartStrPoint[] = children(strCacheNode, 'pt').map((p) => ({
      idx: Number(p.attrs.idx),
      v: nodeText(child(p, 'v')),
    }));
    return { strRef: { f, strCache: { ptCount: pt.length, pt } } };
  }
  if (numCacheNode) {
    const formatCode = nodeText(child(numCacheNode, 'formatCode')) || '0';
    const pt: ChartNumPoint[] = children(numCacheNode, 'pt').map((p) => {
      const raw = nodeText(child(p, 'v'));
      const num = Number(raw);
      return { idx: Number(p.attrs.idx), v: Number.isFinite(num) ? num : raw };
    });
    return { numRef: { f, numCache: { formatCode, ptCount: pt.length, pt } } };
  }
  return null;
}

function parseSpPrFill(spPrNode: XmlNode | null): { rgb: string | null; lnRgb: string | null; noLineFill: boolean } {
  const solid = child(spPrNode, 'solidFill');
  const rgb = child(solid, 'srgbClr')?.attrs?.val ?? null;
  const lnNode = child(spPrNode, 'ln');
  const lnSolid = child(lnNode, 'solidFill');
  const lnRgb = child(lnSolid, 'srgbClr')?.attrs?.val ?? null;
  return { rgb, lnRgb, noLineFill: Boolean(child(lnNode, 'noFill')) };
}

function parseChart(zip: XlsxZipReader, chartPath: string): WorkbookChart | null {
  if (!zip.has(chartPath)) return null;
  const root = parseXml(zip.readText(chartPath));
  const chartNode = child(root, 'chart');
  const plotArea = child(chartNode, 'plotArea');
  if (!plotArea) return null;

  const doughnutNode = child(plotArea, 'doughnutChart');
  if (doughnutNode) {
    const chart = new DoughnutChart();
    const holeNode = child(doughnutNode, 'holeSize');
    const angNode = child(doughnutNode, 'firstSliceAng');
    if (holeNode?.attrs?.val) chart.holeSize = Number(holeNode.attrs.val);
    if (angNode?.attrs?.val) chart.firstSliceAng = Number(angNode.attrs.val);
    chart.series = children(doughnutNode, 'ser').map((ser) => {
      const tx = parseChartRef(child(child(ser, 'tx'), 'strRef'));
      const cat = parseChartRef(child(child(ser, 'cat'), 'strRef'));
      const val = parseChartRef(child(child(ser, 'val'), 'numRef'));
      const data_points: ChartDataPoint[] = children(ser, 'dPt').map((dPt) => {
        const idx = Number(child(dPt, 'idx')?.attrs?.val ?? 0);
        const { rgb, lnRgb } = parseSpPrFill(child(dPt, 'spPr'));
        const gp: ChartGraphicalProperties = {};
        if (rgb) gp.solidFill = rgb;
        if (lnRgb) gp.line = { solidFill: lnRgb };
        return { idx, graphicalProperties: gp };
      });
      return { tx, cat, val, data_points };
    });
    return chart;
  }

  const barNode = child(plotArea, 'barChart');
  if (barNode) {
    const chart = new BarChart();
    chart.type = child(barNode, 'barDir')?.attrs?.val || 'bar';
    chart.grouping = child(barNode, 'grouping')?.attrs?.val || 'clustered';
    const overlap = child(barNode, 'overlap')?.attrs?.val;
    const gapWidth = child(barNode, 'gapWidth')?.attrs?.val;
    if (overlap != null) chart.overlap = Number(overlap);
    if (gapWidth != null) chart.gapWidth = Number(gapWidth);
    chart.series = children(barNode, 'ser').map((ser) => {
      const tx = parseChartRef(child(child(ser, 'tx'), 'strRef'));
      const cat = parseChartRef(child(child(ser, 'cat'), 'strRef'));
      const val = parseChartRef(child(child(ser, 'val'), 'numRef'));
      const { rgb, noLineFill } = parseSpPrFill(child(ser, 'spPr'));
      return {
        tx,
        cat,
        val,
        graphicalProperties: {
          solidFill: rgb ?? null,
          line: noLineFill ? { noFill: true } : undefined,
        },
      };
    });
    return chart;
  }
  return null;
}

function parseComments(zip: XlsxZipReader, commentsPath: string): ParsedComment[] {
  if (!zip.has(commentsPath)) return [];
  const root = parseXml(zip.readText(commentsPath));
  const authors = children(child(root, 'authors'), 'author').map((a) => nodeText(a));
  const list = child(root, 'commentList');
  return children(list, 'comment').map((c) => {
    const textNode = child(c, 'text');
    const runs = children(textNode, 'r');
    const text = runs.length ? runs.map((r) => nodeText(child(r, 't'))).join('') : nodeText(child(textNode, 't') || textNode);
    const author = authors[Number(c.attrs.authorId || 0)] ?? 'autoSkill';
    return { ref: c.attrs.ref ?? 'A1', comment: new Comment(text, author) };
  });
}

function unescapeOpenpyxlString(text: string): string {
  return String(text).replace(/_x([0-9a-fA-F]{4})_/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

export function loadWorkbook(bufferOrPath: WorkbookSource): Workbook {
  const zip = openZip(bufferOrPath) as unknown as XlsxZipReader;
  const rootRels = parseRelationships(zip, '_rels/.rels');
  let wbPath = 'xl/workbook.xml';
  for (const rel of rootRels.values()) {
    if (rel.type === REL_DOCUMENT) {
      wbPath = resolveRelTarget('', rel.target);
      break;
    }
  }
  const wbDir = posix.dirname(wbPath);
  const wbRelsPath = posix.join(wbDir, '_rels', `${posix.basename(wbPath)}.rels`);
  const wbRels = parseRelationships(zip, wbRelsPath);
  const wbRoot = parseXml(zip.readText(wbPath));

  const sharedStrings = parseSharedStrings(zip);
  const styles = parseStyles(zip);

  const book = new Workbook();
  book.remove(book.active);

  const bookView = child(child(wbRoot, 'bookViews'), 'workbookView');
  const activeTab = Number(bookView?.attrs?.activeTab || 0);

  const sheetsNode = child(wbRoot, 'sheets');
  const sheetNodes = children(sheetsNode, 'sheet');

  sheetNodes.forEach((sNode) => {
    const title = sNode.attrs.name ?? 'Sheet';
    const rId = sNode.attrs['r:id'] || sNode.attrs.id || '';
    const rel = wbRels.get(rId);
    if (!rel) return;
    const sheetPath = resolveRelTarget(wbDir, rel.target);
    const ws = book.create_sheet(title);
    const wsRoot = parseXml(zip.readText(sheetPath));

    const sheetPr = child(wsRoot, 'sheetPr');
    if (sheetPr) {
      const tabColor = child(sheetPr, 'tabColor')?.attrs?.rgb;
      if (tabColor) ws.sheet_properties.tabColor = tabColor;
      const fit = child(sheetPr, 'pageSetUpPr')?.attrs?.fitToPage;
      if (fit === '1' || fit === 'true') ws.sheet_properties.pageSetUpPr.fitToPage = true;
    }

    const sheetView = child(child(wsRoot, 'sheetViews'), 'sheetView');
    if (sheetView) {
      if (sheetView.attrs.showGridLines === '0') ws.sheet_view.showGridLines = false;
      if (sheetView.attrs.zoomScale) ws.sheet_view.zoomScale = Number(sheetView.attrs.zoomScale);
      if (sheetView.attrs.tabSelected === '1') ws.sheet_view.tabSelected = true;
      const pane = child(sheetView, 'pane');
      if (pane && (pane.attrs.state === 'frozen' || pane.attrs.topLeftCell)) {
        ws.freeze_panes = pane.attrs.topLeftCell || null;
      }
    }

    const colsNode = child(wsRoot, 'cols');
    for (const col of children(colsNode, 'col')) {
      const minC = Number(col.attrs.min);
      const maxC = Number(col.attrs.max || minC);
      const width = col.attrs.width != null ? Number(col.attrs.width) : null;
      for (let c = minC; c <= maxC; c += 1) {
        const colDim = ws.column_dimensions[getColumnLetter(c)];
        if (colDim) colDim.width = width;
      }
    }

    const sheetData = child(wsRoot, 'sheetData');
    for (const rowNode of children(sheetData, 'row')) {
      const rowNum = Number(rowNode.attrs.r || ws.max_row + 1);
      if (rowNode.attrs.ht != null) {
        const rowDim = ws.row_dimensions[String(rowNum)];
        if (rowDim) rowDim.height = Number(rowNode.attrs.ht);
      }
      let nextCol = 1;
      for (const cNode of children(rowNode, 'c')) {
        const ref = cNode.attrs.r;
        const pos = ref ? parseCellRef(ref) : { row: rowNum, col: nextCol };
        nextCol = pos.col + 1;
        const cell = ws.cell(pos.row, pos.col);

        const sIdx = cNode.attrs.s != null ? Number(cNode.attrs.s) : 0;
        const xf = styles.xfs[sIdx] ?? styles.xfs[0];
        if (xf) {
          cell.font = styles.fonts[xf.fontId] ?? new Font();
          cell.fill = styles.fills[xf.fillId] ?? new PatternFill();
          cell.border = styles.borders[xf.borderId] ?? new Border();
          cell.alignment = xf.alignment ?? new Alignment();
          const fmt = styles.numFmts.get(xf.numFmtId);
          if (fmt !== undefined) {
            cell.number_format = fmt;
          }
        }

        const t = cNode.attrs.t || 'n';
        const fNode = child(cNode, 'f');
        const vNode = child(cNode, 'v');
        const isNode = child(cNode, 'is');
        if (fNode) {
          cell.value = `=${nodeText(fNode)}`;
          cell.data_type = 'f';
          if (vNode) {
            const rawCached = nodeText(vNode).trim();
            const numCached = Number(rawCached);
            cell.cachedValue = rawCached !== '' && Number.isFinite(numCached) ? numCached : rawCached;
          }
        } else if (t === 'inlineStr' && isNode) {
          const runs = children(isNode, 'r');
          const txt = runs.length ? runs.map((r) => nodeText(child(r, 't'))).join('') : nodeText(child(isNode, 't'));
          const decoded = unescapeOpenpyxlString(txt);
          cell.value = decoded;
          cell.data_type = 's';
          if (decoded.startsWith('=')) cell.literalString = true;
        } else if (t === 's' && vNode) {
          const idxVal = Number.parseInt(nodeText(vNode), 10);
          const decoded = unescapeOpenpyxlString(sharedStrings[idxVal] ?? '');
          cell.value = decoded;
          cell.data_type = 's';
          if (decoded.startsWith('=')) cell.literalString = true;
        } else if (t === 'str' && vNode) {
          const decoded = unescapeOpenpyxlString(nodeText(vNode));
          cell.value = decoded;
          cell.data_type = 's';
          if (decoded.startsWith('=')) cell.literalString = true;
        } else if (t === 'b' && vNode) {
          cell.value = nodeText(vNode).trim() === '1';
          cell.data_type = 'b';
        } else if (vNode) {
          const rawNum = nodeText(vNode).trim();
          if (rawNum !== '') {
            const parsedNum = Number(rawNum);
            cell.value = Number.isFinite(parsedNum) ? parsedNum : rawNum;
            cell.data_type = 'n';
          }
        }
      }
    }

    const mergeCells = child(wsRoot, 'mergeCells');
    for (const mc of children(mergeCells, 'mergeCell')) {
      if (mc.attrs.ref) ws.merge_cells(mc.attrs.ref);
    }

    const autoFilter = child(wsRoot, 'autoFilter');
    if (autoFilter?.attrs?.ref) ws.auto_filter.ref = autoFilter.attrs.ref;

    const pageSetup = child(wsRoot, 'pageSetup');
    if (pageSetup) {
      if (pageSetup.attrs.paperSize != null) ws.page_setup.paperSize = Number(pageSetup.attrs.paperSize);
      if (pageSetup.attrs.orientation) ws.page_setup.orientation = pageSetup.attrs.orientation;
      if (pageSetup.attrs.fitToWidth != null) ws.page_setup.fitToWidth = Number(pageSetup.attrs.fitToWidth);
      if (pageSetup.attrs.fitToHeight != null) ws.page_setup.fitToHeight = Number(pageSetup.attrs.fitToHeight);
    }

    const wsDir = posix.dirname(sheetPath);
    const wsRelsPath = posix.join(wsDir, '_rels', `${posix.basename(sheetPath)}.rels`);
    const wsRels = parseRelationships(zip, wsRelsPath);
    for (const wsRel of wsRels.values()) {
      const targetPath = resolveRelTarget(wsDir, wsRel.target);
      if (wsRel.type === REL_COMMENTS) {
        for (const item of parseComments(zip, targetPath)) {
          const c = ws.getCell(item.ref);
          c.comment = item.comment;
        }
      } else if (wsRel.type === REL_DRAWING && zip.has(targetPath)) {
        const drDir = posix.dirname(targetPath);
        const drRelsPath = posix.join(drDir, '_rels', `${posix.basename(targetPath)}.rels`);
        const drRels = parseRelationships(zip, drRelsPath);
        const drRoot = parseXml(zip.readText(targetPath));
        for (const anchorNode of drRoot.children) {
          const chartRef = findDescendant(anchorNode, 'chart');
          const cRelId = chartRef?.attrs?.['r:id'];
          const chartRel = cRelId ? drRels.get(cRelId) : undefined;
          if (chartRel) {
            const chartPath = resolveRelTarget(drDir, chartRel.target);
            const chart = parseChart(zip, chartPath);
            if (chart) {
              const fromNode = child(anchorNode, 'from');
              const col = Number(nodeText(child(fromNode, 'col')) || 0) + 1;
              const row = Number(nodeText(child(fromNode, 'row')) || 0) + 1;
              ws._charts.push(chart);
              ws._chartAnchors.push({ col, row });
            }
          }
        }
      }
    }
  });

  const activeSheet = book.worksheets[activeTab];
  if (activeSheet) {
    book.active = activeSheet;
  }

  const definedNamesNode = child(wbRoot, 'definedNames');
  for (const dn of children(definedNamesNode, 'definedName')) {
    const idx = dn.attrs.localSheetId != null ? Number(dn.attrs.localSheetId) : null;
    const targetWs = idx != null ? book.worksheets[idx] : null;
    if (!targetWs) continue;
    const rawVal = nodeText(dn).trim();
    const bang = rawVal.lastIndexOf('!');
    const cleanRef = (bang >= 0 ? rawVal.slice(bang + 1) : rawVal).replaceAll('$', '');
    if (dn.attrs.name === '_xlnm.Print_Area') targetWs.print_area = cleanRef;
    else if (dn.attrs.name === '_xlnm.Print_Titles') targetWs.print_title_rows = cleanRef;
  }

  return book;
}

function findDescendant(node: XmlNode | null | undefined, localName: string): XmlNode | null {
  if (!node) return null;
  if (node.local === localName) return node;
  for (const c of node.children) {
    const found = findDescendant(c, localName);
    if (found) return found;
  }
  return null;
}

function canonicalMemberBytes(name: string, buf: Buffer): Buffer {
  if (name !== 'docProps/core.xml') return buf;
  const text = buf.toString('utf8')
    .replace(/<dcterms:created[^>]*>[\s\S]*?<\/dcterms:created>/g, '')
    .replace(/<dcterms:modified[^>]*>[\s\S]*?<\/dcterms:modified>/g, '');
  return Buffer.from(text, 'utf8');
}

export function stableWorkbookBytes(bufferOrPath: Workbook | WorkbookSource): Buffer {
  if (bufferOrPath instanceof Workbook) {
    return serializeWorkbook(bufferOrPath, { deterministic: true });
  }
  const zip = openZip(bufferOrPath) as unknown as XlsxZipReader;
  const entries = zip.entries().map((info) => ({
    name: info.filename,
    isDirectory: info.isDir,
    data: info.isDir ? Buffer.alloc(0) : canonicalMemberBytes(info.filename, zip.readEntry(info)),
    compress: true,
  }));
  return packZip(entries, { deterministic: true });
}

export function stableWorkbook(filePath: string): void {
  const stabilized = stableWorkbookBytes(filePath);
  atomicWrite(String(filePath), stabilized);
}

export function sameWorkbook(first: Workbook | WorkbookSource, second: Workbook | WorkbookSource): boolean {
  try {
    const readDigest = (src: Workbook | WorkbookSource): string[] => {
      const zip = openZip(src instanceof Workbook ? serializeWorkbook(src, { deterministic: true }) : src) as unknown as XlsxZipReader;
      return zip.entries().map((info) => {
        const content = info.isDir ? Buffer.alloc(0) : canonicalMemberBytes(info.filename, zip.readEntry(info));
        return `${info.filename}:${sha256(content)}`;
      });
    };
    const a = readDigest(first);
    const b = readDigest(second);
    return a.length === b.length && a.every((item, i) => item === b[i]);
  } catch {
    return false;
  }
}

