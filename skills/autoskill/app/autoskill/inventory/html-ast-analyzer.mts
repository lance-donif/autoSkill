// Static HTML DOM AST analyzer powered by cheerio (parse5 HTML5 parser).
// Eliminates false positives on unscripted static forms, dead accessibility fixtures,
// single-link pages, <dialog> HTML elements without window.alert/confirm/prompt, and empty iframes.

import { textOrEmpty } from '../core/text.mts';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

interface CheerioSelection {
  length: number;
  text(): string;
  attr(name: string): string | undefined;
  find(selector: string): CheerioSelection;
  each(cb: (index: number, el: unknown) => void): CheerioSelection;
}

interface CheerioRoot {
  (selectorOrEl: unknown): CheerioSelection;
}

interface CheerioModule {
  load(html: string): CheerioRoot;
}

export interface HtmlFormSummary {
  id: string;
  action: string;
  method: string;
  has_submit_button: boolean;
  has_onsubmit: boolean;
  is_js_action: boolean;
  field_count: number;
  is_bogus_static_form: boolean;
}

export interface HtmlAstMetrics {
  engine: 'cheerio' | 'fallback';
  url: string;
  script_count: number;
  external_script_count: number;
  inline_handler_count: number;
  has_js_behavior: boolean;
  has_window_dialog_api: boolean;
  has_ajax_or_async: boolean;
  has_shadow_dom: boolean;
  forms: HtmlFormSummary[];
  real_submittable_forms_count: number;
  bogus_static_forms_count: number;
  is_static_form_fixture: boolean;
  single_link_nav: boolean;
  links_count: number;
  buttons_count: number;
  inputs_count: number;
  has_native_details: boolean;
  details_count: number;
  has_native_dialog_el: boolean;
  hidden_elements_count: number;
  iframe_count: number;
  empty_iframe_count: number;
  table_count: number;
  has_colspan_or_rowspan: boolean;
}

export type StaticHtmlArchetype =
  | 'real_native_dialog'
  | 'real_async_form'
  | 'real_interactive'
  | 'shadow_dom_page'
  | 'static_iframe_shell'
  | 'static_hidden_content'
  | 'native_disclosure_widget'
  | 'single_link_nav'
  | 'static_form_fixture'
  | 'pure_static';

export interface HtmlAstAnalysis extends HtmlAstMetrics {
  archetype: StaticHtmlArchetype;
}

let cachedCheerio: CheerioModule | null | undefined;

function loadCheerio(): CheerioModule | null {
  if (cachedCheerio !== undefined) return cachedCheerio;
  try {
    const mod: unknown = require('cheerio');
    cachedCheerio = mod && typeof mod === 'object' && 'load' in mod && typeof (mod as CheerioModule).load === 'function'
      ? (mod as CheerioModule)
      : null;
  } catch {
    cachedCheerio = null;
  }
  return cachedCheerio;
}

const INLINE_EVENT_ATTRS = [
  'onclick',
  'onchange',
  'onsubmit',
  'oninput',
  'onkeydown',
  'onkeyup',
  'onkeypress',
  'onload',
  'onblur',
  'onfocus',
  'ondblclick',
  'ondragstart',
  'ondrop',
  'onmousedown',
  'onmouseup',
];

const INLINE_EVENT_SELECTOR = INLINE_EVENT_ATTRS.map((a) => `[${a}]`).join(',');
const WINDOW_DIALOG_RE = /\b(?:alert|confirm|prompt)\s*\(/i;
const ASYNC_OR_AJAX_RE = /\b(?:fetch|XMLHttpRequest|setTimeout|setInterval)\s*\(/i;
const DYNAMIC_DOM_RE = /\b(?:createElement|appendChild|insertBefore|innerHTML|style\.display)\b/i;
const SHADOW_DOM_RE = /\battachShadow\s*\(/i;

function cleanStr(value: unknown): string {
  return textOrEmpty(value).replace(/\s+/g, ' ').trim();
}

function isHiddenStyle(styleText: unknown): boolean {
  const compact = String(styleText || '').toLowerCase().replace(/\s+/g, '');
  return compact.includes('display:none') || compact.includes('visibility:hidden');
}

function classifyStaticArchetype(metrics: HtmlAstMetrics): StaticHtmlArchetype {
  if (metrics.has_window_dialog_api) return 'real_native_dialog';
  if (metrics.has_ajax_or_async && (metrics.real_submittable_forms_count > 0 || !metrics.has_shadow_dom)) {
    return 'real_async_form';
  }
  if (metrics.real_submittable_forms_count > 0) return 'real_interactive';
  if (metrics.has_shadow_dom && !metrics.has_ajax_or_async && metrics.inline_handler_count === 0) return 'shadow_dom_page';
  if (metrics.has_js_behavior && (metrics.buttons_count > 0 || metrics.inputs_count > 0 || metrics.inline_handler_count > 0)) {
    return 'real_interactive';
  }
  if (metrics.iframe_count > 0 && metrics.empty_iframe_count === metrics.iframe_count && !metrics.has_js_behavior) {
    return 'static_iframe_shell';
  }
  if (metrics.has_native_details && !metrics.has_js_behavior) {
    return metrics.hidden_elements_count > 0 ? 'static_hidden_content' : 'native_disclosure_widget';
  }
  if (metrics.single_link_nav) return 'single_link_nav';
  if (metrics.is_static_form_fixture) return 'static_form_fixture';
  if (metrics.hidden_elements_count > 0) return 'static_hidden_content';
  return 'pure_static';
}

function analyzeWithCheerio(cheerio: CheerioModule, html: unknown, url = ''): HtmlAstAnalysis {
  const $ = cheerio.load(String(html || ''));

  const scriptEls = $('script');
  const scriptCount = scriptEls.length;
  const externalScriptCount = $('script[src]').length;
  const scriptTexts: string[] = [];
  scriptEls.each((_idx: number, el: unknown) => {
    const txt = $(el).text();
    if (txt) scriptTexts.push(txt);
  });

  const handlerTexts: string[] = [];
  const inlineHandlerEls = $(INLINE_EVENT_SELECTOR);
  const inlineHandlerCount = inlineHandlerEls.length;
  inlineHandlerEls.each((_idx: number, el: unknown) => {
    for (const attr of INLINE_EVENT_ATTRS) {
      const val = $(el).attr(attr);
      if (val) handlerTexts.push(val);
    }
  });

  let hasJsHrefOrAction = false;
  $('a[href], form[action]').each((_idx: number, el: unknown) => {
    const val = cleanStr($(el).attr('href') || $(el).attr('action'));
    if (/^javascript:/i.test(val)) hasJsHrefOrAction = true;
  });

  const combinedCode = `${scriptTexts.join('\n')}\n${handlerTexts.join('\n')}`;
  const hasJsBehavior = scriptCount > 0 || inlineHandlerCount > 0 || hasJsHrefOrAction;
  const hasWindowDialogApi = WINDOW_DIALOG_RE.test(combinedCode);
  const hasAjaxOrAsync = ASYNC_OR_AJAX_RE.test(combinedCode) || (DYNAMIC_DOM_RE.test(combinedCode) && !SHADOW_DOM_RE.test(combinedCode));
  const hasShadowDom = SHADOW_DOM_RE.test(combinedCode) || $('template[shadowrootmode]').length > 0;

  const forms: HtmlFormSummary[] = [];
  let realSubmittableFormsCount = 0;
  let bogusStaticFormsCount = 0;
  $('form').each((_idx: number, el: unknown) => {
    const $form = $(el);
    const action = cleanStr($form.attr('action'));
    const method = cleanStr($form.attr('method') || 'GET').toUpperCase();
    const hasOnsubmit = Boolean(cleanStr($form.attr('onsubmit')));
    const isJsAction = /^javascript:/i.test(action);
    const hasSubmitButton =
      $form.find('button[type="submit"], button:not([type]), input[type="submit"], input[type="image"]').length > 0;
    const fieldCount = $form.find('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), select, textarea').length;
    const isBogusStaticForm = !hasJsBehavior && !hasOnsubmit && !isJsAction && !action && !hasSubmitButton;
    if (isBogusStaticForm) {
      bogusStaticFormsCount += 1;
    } else {
      realSubmittableFormsCount += 1;
    }
    forms.push({
      id: cleanStr($form.attr('id')),
      action,
      method,
      has_submit_button: hasSubmitButton,
      has_onsubmit: hasOnsubmit,
      is_js_action: isJsAction,
      field_count: fieldCount,
      is_bogus_static_form: isBogusStaticForm,
    });
  });

  const linksCount = $('a[href]').length;
  const buttonsCount = $('button, input[type="button"], input[type="submit"], input[type="reset"], [role="button"], [role="tab"]').length;
  const inputsCount = $('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), select, textarea').length;
  const detailsCount = $('details').length;
  const dialogElCount = $('dialog').length;
  const tableCount = $('table').length;
  const hasColspanOrRowspan = $('table [colspan], table [rowspan]').length > 0;

  let hiddenElementsCount = 0;
  $('[hidden], [aria-hidden="true"], [style]').each((_idx: number, el: unknown) => {
    const $el = $(el);
    if (
      $el.attr('hidden') !== undefined
      || cleanStr($el.attr('aria-hidden')).toLowerCase() === 'true'
      || isHiddenStyle($el.attr('style'))
    ) {
      hiddenElementsCount += 1;
    }
  });

  let iframeCount = 0;
  let emptyIframeCount = 0;
  $('iframe, frame').each((_idx: number, el: unknown) => {
    iframeCount += 1;
    const src = cleanStr($(el).attr('src')).toLowerCase();
    if (!src || src === 'about:blank') {
      emptyIframeCount += 1;
    }
  });

  const singleLinkNav =
    !hasJsBehavior
    && realSubmittableFormsCount === 0
    && linksCount === 1
    && buttonsCount === 0
    && inputsCount === 0
    && detailsCount === 0
    && iframeCount === 0;

  const isStaticFormFixture =
    !hasJsBehavior
    && realSubmittableFormsCount === 0
    && detailsCount === 0
    && (bogusStaticFormsCount > 0 || inputsCount > 0 || buttonsCount > 0);

  const metrics: HtmlAstMetrics = {
    engine: 'cheerio',
    url: cleanStr(url),
    script_count: scriptCount,
    external_script_count: externalScriptCount,
    inline_handler_count: inlineHandlerCount,
    has_js_behavior: hasJsBehavior,
    has_window_dialog_api: hasWindowDialogApi,
    has_ajax_or_async: hasAjaxOrAsync,
    has_shadow_dom: hasShadowDom,
    forms,
    real_submittable_forms_count: realSubmittableFormsCount,
    bogus_static_forms_count: bogusStaticFormsCount,
    is_static_form_fixture: isStaticFormFixture,
    single_link_nav: singleLinkNav,
    links_count: linksCount,
    buttons_count: buttonsCount,
    inputs_count: inputsCount,
    has_native_details: detailsCount > 0,
    details_count: detailsCount,
    has_native_dialog_el: dialogElCount > 0,
    hidden_elements_count: hiddenElementsCount,
    iframe_count: iframeCount,
    empty_iframe_count: emptyIframeCount,
    table_count: tableCount,
    has_colspan_or_rowspan: hasColspanOrRowspan,
  };

  return {
    ...metrics,
    archetype: classifyStaticArchetype(metrics),
  };
}

function analyzeFallback(html: unknown, url = ''): HtmlAstAnalysis {
  const raw = String(html || '');
  const scriptCount = (raw.match(/<script\b/gi) || []).length;
  const inlineHandlerCount = (raw.match(/\bon(?:click|change|submit|input|keydown|keyup|load|blur|focus)\s*=/gi) || []).length;
  const hasJsBehavior = scriptCount > 0 || inlineHandlerCount > 0 || /javascript:/i.test(raw);
  const hasWindowDialogApi = WINDOW_DIALOG_RE.test(raw);
  const hasAjaxOrAsync = ASYNC_OR_AJAX_RE.test(raw) || DYNAMIC_DOM_RE.test(raw);
  const hasShadowDom = SHADOW_DOM_RE.test(raw);
  const metrics: HtmlAstMetrics = {
    engine: 'fallback',
    url: cleanStr(url),
    script_count: scriptCount,
    external_script_count: 0,
    inline_handler_count: inlineHandlerCount,
    has_js_behavior: hasJsBehavior,
    has_window_dialog_api: hasWindowDialogApi,
    has_ajax_or_async: hasAjaxOrAsync,
    has_shadow_dom: hasShadowDom,
    forms: [],
    real_submittable_forms_count: 0,
    bogus_static_forms_count: 0,
    is_static_form_fixture: false,
    single_link_nav: false,
    links_count: (raw.match(/<a\b[^>]*href=/gi) || []).length,
    buttons_count: (raw.match(/<button\b/gi) || []).length,
    inputs_count: (raw.match(/<(?:input|select|textarea)\b/gi) || []).length,
    has_native_details: /<details\b/i.test(raw),
    details_count: (raw.match(/<details\b/gi) || []).length,
    has_native_dialog_el: /<dialog\b/i.test(raw),
    hidden_elements_count: (raw.match(/\b(?:hidden|aria-hidden=["']true["']|display\s*:\s*none|visibility\s*:\s*hidden)/gi) || []).length,
    iframe_count: (raw.match(/<i?frame\b/gi) || []).length,
    empty_iframe_count: (raw.match(/<i?frame\b[^>]*src=["']about:blank["']/gi) || []).length,
    table_count: (raw.match(/<table\b/gi) || []).length,
    has_colspan_or_rowspan: /\b(?:colspan|rowspan)=/i.test(raw),
  };
  return {
    ...metrics,
    archetype: classifyStaticArchetype(metrics),
  };
}

export function analyzeHtmlAst(html: unknown, url = ''): HtmlAstAnalysis {
  const cheerio = loadCheerio();
  if (cheerio && typeof cheerio.load === 'function') {
    return analyzeWithCheerio(cheerio, html, url);
  }
  return analyzeFallback(html, url);
}
