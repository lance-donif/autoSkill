import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildEpBvaBatchCard,
  computeConstraintSnapshotHash,
  deriveEpBvaSlots,
  type ControlCardInput,
} from '../../skills/autoskill/app/autoskill/inventory/ep-bva-card.mts';

// Deterministic Mulberry32 PRNG for reproducible property-based tests (no external packages).
function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  const idx = Math.floor(rng() * items.length);
  return items[idx] as T;
}

describe('ep-bva-card: computeConstraintSnapshotHash', () => {
  const baseControl: ControlCardInput = {
    control_id: 'ctrl-qty',
    kind: 'input',
    type: 'number',
    required: false,
    min: 0,
    max: 100,
    step: 5,
    pattern: '^[0-9]+$',
    accept: '.csv,.json',
    disabled: false,
    readonly: false,
    multiple: false,
    options: ['beta', 'alpha', 'gamma'],
    frame_path: 'iframe#main',
    shadow_path: 'x-form',
  };

  it('is deterministic and order-independent for options (including duplicates/whitespace)', () => {
    const h1 = computeConstraintSnapshotHash(baseControl);
    const h2 = computeConstraintSnapshotHash({ ...baseControl });
    const hReordered = computeConstraintSnapshotHash({
      ...baseControl,
      options: ['  gamma ', 'alpha', 'beta', 'alpha', ''],
    });
    assert.equal(h1, h2);
    assert.equal(h1, hReordered);
    assert.match(h1, /^[0-9a-f]{16}$/);
  });

  it('changes when any constraint field changes', () => {
    const baseline = computeConstraintSnapshotHash(baseControl);
    const mutations: readonly ControlCardInput[] = [
      { ...baseControl, min: 1 },
      { ...baseControl, max: 99 },
      { ...baseControl, step: 10 },
      { ...baseControl, required: true },
      { ...baseControl, pattern: '^[1-9][0-9]*$' },
      { ...baseControl, accept: '.pdf' },
      { ...baseControl, disabled: true },
      { ...baseControl, frame_path: 'iframe#alt' },
      { ...baseControl, shadow_path: 'x-other' },
    ];
    for (const mutated of mutations) {
      assert.notEqual(computeConstraintSnapshotHash(mutated), baseline);
    }
  });
});

describe('ep-bva-card: deriveEpBvaSlots', () => {
  it('returns [] for display-only controls', () => {
    assert.deepEqual(deriveEpBvaSlots({ control_id: 'h1', kind: 'display' }), []);
    assert.deepEqual(deriveEpBvaSlots({ control_id: 'h2', kind: 'heading' }), []);
    assert.deepEqual(deriveEpBvaSlots({ control_id: 'p1', kind: 'paragraph' }), []);
  });

  it('emits boundary and valid slots for number, range, and slider controls', () => {
    for (const kind of ['number', 'range', 'slider'] as const) {
      const slots = deriveEpBvaSlots({
        control_id: `ctrl-${kind}`,
        kind,
        min: 10,
        max: 20,
        step: 2,
      });
      const kinds = slots.map((s) => s.slot_kind);
      assert.ok(kinds.includes('min_minus_step'));
      assert.ok(kinds.includes('min'));
      assert.ok(kinds.includes('max'));
      assert.ok(kinds.includes('max_plus_step'));
      assert.ok(kinds.includes('valid'));
      assert.equal(slots.find((s) => s.slot_kind === 'min_minus_step')?.sample, 8);
      assert.equal(slots.find((s) => s.slot_kind === 'max_plus_step')?.sample, 22);
    }

    const webFormSlider = deriveEpBvaSlots({
      control_id: 'range-web-form',
      kind: 'slider',
      type: 'range',
      min: 0,
      max: 10,
      step: 1,
    });
    assert.deepEqual(
      webFormSlider.map((s) => ({ kind: s.slot_kind, sample: s.sample })),
      [
        { kind: 'min_minus_step', sample: -1 },
        { kind: 'min', sample: 0 },
        { kind: 'max', sample: 10 },
        { kind: 'max_plus_step', sample: 11 },
        { kind: 'valid', sample: 5 },
      ],
    );
  });

  it('emits minlength/maxlength boundaries and special_chars for text controls', () => {
    const slots = deriveEpBvaSlots({
      control_id: 'ctrl-name',
      kind: 'text',
      minlength: 3,
      maxlength: 12,
    });
    const kinds = new Set(slots.map((s) => s.slot_kind));
    assert.ok(kinds.has('valid'));
    assert.ok(kinds.has('minlength_minus_1'));
    assert.ok(kinds.has('minlength'));
    assert.ok(kinds.has('maxlength'));
    assert.ok(kinds.has('maxlength_plus_1'));
    assert.ok(kinds.has('special_chars'));
  });

  it('emits empty_required, disabled_readonly, invalid_accept, and option_toggle slots', () => {
    const reqKinds = deriveEpBvaSlots({
      control_id: 'ctrl-req',
      kind: 'text',
      required: true,
    }).map((s) => s.slot_kind);
    assert.ok(reqKinds.includes('empty_required'));

    const disabledSlots = deriveEpBvaSlots({
      control_id: 'ctrl-dis',
      kind: 'text',
      disabled: true,
      required: true,
    });
    assert.deepEqual(
      disabledSlots.map((s) => s.slot_kind),
      ['disabled_readonly'],
    );

    const readonlyKinds = deriveEpBvaSlots({
      control_id: 'ctrl-ro',
      kind: 'text',
      readonly: true,
    }).map((s) => s.slot_kind);
    assert.ok(readonlyKinds.includes('disabled_readonly'));

    const fileKinds = deriveEpBvaSlots({
      control_id: 'ctrl-file',
      kind: 'file',
      accept: '.png,.jpg',
    }).map((s) => s.slot_kind);
    assert.ok(fileKinds.includes('invalid_accept'));

    for (const choiceKind of ['radio', 'checkbox', 'select'] as const) {
      const choiceKinds = deriveEpBvaSlots({
        control_id: `ctrl-${choiceKind}`,
        kind: choiceKind,
        options: ['a', 'b'],
      }).map((s) => s.slot_kind);
      assert.ok(choiceKinds.includes('option_toggle'));
    }
  });
});

describe('ep-bva-card: buildEpBvaBatchCard', () => {
  it('skips unchanged controls, paginates with maxControlsPerCard, attaches container selector, and stays compact', () => {
    const controls: ControlCardInput[] = [
      { control_id: 'c1', label: 'Name', selector: '#name', kind: 'text', required: true, maxlength: 40 },
      { control_id: 'c2', label: 'Age', selector: '#age', kind: 'number', min: 18, max: 99, step: 1 },
      { control_id: 'c3', label: 'Role', selector: '#role', kind: 'select', options: ['admin', 'user'] },
      { control_id: 'c4', label: 'Avatar', selector: '#avatar', kind: 'file', accept: 'image/*' },
      { control_id: 'c5', label: 'Notes', selector: '#notes', kind: 'textarea', minlength: 5, maxlength: 200 },
      { control_id: 'c6', label: 'Subscribe', selector: '#sub', kind: 'checkbox', options: ['yes'] },
      { control_id: 'c7', label: 'Email', selector: '#email', kind: 'email', required: true },
    ];

    const previousHashes: Record<string, string> = {
      c1: computeConstraintSnapshotHash(controls[0] as ControlCardInput),
    };

    const paged = buildEpBvaBatchCard('https://example.com/form', controls, previousHashes, {
      maxControlsPerCard: 4,
      resultContainerSelector: '#form-result',
    });

    assert.equal(paged.recommended_container_selector, '#form-result');
    assert.deepEqual(paged.reused_control_ids, ['c1']);
    assert.equal(paged.cards.length, 4);
    assert.equal(paged.remaining_count, 2);
    assert.equal(paged.total_changed_count, 6);
    assert.equal(paged.cards.length + paged.reused_control_ids.length + paged.remaining_count, controls.length);

    const compactFive = buildEpBvaBatchCard('https://example.com/form', controls.slice(0, 5), {}, {
      maxControlsPerCard: 5,
      resultContainerSelector: '#form-result',
    });
    assert.equal(compactFive.cards.length, 5);
    const bytes = Buffer.byteLength(JSON.stringify(compactFive), 'utf8');
    assert.ok(bytes <= 3500, `expected compact 5-control card <= 3500 B, got ${bytes} B`);
  });

  it('falls back page_url to control page_url/url/route or options.fallbackPageUrl when blank', () => {
    const fromPageUrl = buildEpBvaBatchCard('', [
      { control_id: 'u1', kind: 'slider', min: 0, max: 10, step: 1, page_url: 'https://example.com/web-form.html' },
    ]);
    assert.equal(fromPageUrl.page_url, 'https://example.com/web-form.html');

    const fromUrl = buildEpBvaBatchCard('   ', [
      { control_id: 'u2', kind: 'text', url: 'https://example.com/inputs.html' },
    ]);
    assert.equal(fromUrl.page_url, 'https://example.com/inputs.html');

    const fromRoute = buildEpBvaBatchCard('', [
      { control_id: 'u3', kind: 'text', route: '/web/web-form.html' },
    ]);
    assert.equal(fromRoute.page_url, '/web/web-form.html');

    const fromFallback = buildEpBvaBatchCard('', [
      { control_id: 'u4', kind: 'text' },
    ], {}, { fallbackPageUrl: 'https://example.com/fallback.html' });
    assert.equal(fromFallback.page_url, 'https://example.com/fallback.html');
  });
});

describe('ep-bva-card: seeded PBT (seed=202612193, runs=100)', () => {
  it('preserves hash idempotence and batch partitioning conservation invariant', () => {
    const seed = 202612193;
    const rng = createSeededRng(seed);
    const kinds = ['text', 'number', 'range', 'select', 'radio', 'checkbox', 'file', 'email', 'button'] as const;
    const optionPool = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'] as const;

    for (let iter = 0; iter < 100; iter += 1) {
      const count = 1 + Math.floor(rng() * 12);
      const controls: ControlCardInput[] = [];
      const previousHashes: Record<string, string> = {};

      for (let i = 0; i < count; i += 1) {
        const kind = pick(rng, kinds);
        const min = Math.floor(rng() * 20);
        const max = min + 1 + Math.floor(rng() * 50);
        const optCount = Math.floor(rng() * 4);
        const options: string[] = [];
        for (let j = 0; j < optCount; j += 1) {
          options.push(pick(rng, optionPool));
        }
        const control: ControlCardInput = {
          control_id: `pbt-${iter}-${i}`,
          kind,
          required: rng() > 0.5,
          disabled: rng() > 0.85,
          readonly: rng() > 0.85,
          min: kind === 'number' || kind === 'range' ? min : null,
          max: kind === 'number' || kind === 'range' ? max : null,
          step: kind === 'number' || kind === 'range' ? 1 + Math.floor(rng() * 5) : null,
          minlength: kind === 'text' || kind === 'email' ? Math.floor(rng() * 5) : null,
          maxlength: kind === 'text' || kind === 'email' ? 10 + Math.floor(rng() * 40) : null,
          accept: kind === 'file' ? '.png,.pdf' : null,
          options,
          frame_path: rng() > 0.7 ? 'iframe#f1' : null,
          shadow_path: rng() > 0.7 ? 'x-host' : null,
        };
        controls.push(control);

        const h1 = computeConstraintSnapshotHash(control);
        const h2 = computeConstraintSnapshotHash({
          ...control,
          options: [...options].reverse(),
        });
        assert.equal(h1, h2, `hash idempotence/order failure seed=${seed} iter=${iter} ctrl=${control.control_id}`);

        if (rng() > 0.65) {
          previousHashes[control.control_id] = h1;
        }
      }

      const maxControlsPerCard = 1 + Math.floor(rng() * 6);
      const batch = buildEpBvaBatchCard('https://example.com/pbt', controls, previousHashes, {
        maxControlsPerCard,
        resultContainerSelector: '#out',
      });

      assert.equal(
        batch.cards.length + batch.reused_control_ids.length + batch.remaining_count,
        controls.length,
        `conservation invariant failed seed=${seed} iter=${iter}: `
          + `cards=${batch.cards.length} reused=${batch.reused_control_ids.length} `
          + `remaining=${batch.remaining_count} total=${controls.length}`,
      );
    }
  });
});
