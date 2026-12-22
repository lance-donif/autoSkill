import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildComponentEpBvaTable,
  buildEpBvaBatchCard,
  buildPageEpBvaGapManifest,
  computeConstraintSnapshotHash,
  deriveEpBvaSlots,
  type ControlCardInput,
} from '../../skills/autoskill/app/autoskill/inventory/ep-bva-card.mts';
import { validateDesign } from '../../skills/autoskill/app/autoskill/design/validator.mts';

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

void describe('ep-bva-card: computeConstraintSnapshotHash', () => {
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

  void it('is deterministic and order-independent for options (including duplicates/whitespace)', () => {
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

  void it('changes when any constraint field changes', () => {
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

void describe('ep-bva-card: deriveEpBvaSlots', () => {
  void it('returns [] for display-only controls', () => {
    assert.deepEqual(deriveEpBvaSlots({ control_id: 'h1', kind: 'display' }), []);
    assert.deepEqual(deriveEpBvaSlots({ control_id: 'h2', kind: 'heading' }), []);
    assert.deepEqual(deriveEpBvaSlots({ control_id: 'p1', kind: 'paragraph' }), []);
  });

  void it('emits boundary and valid slots for number, range, and slider controls', () => {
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

  void it('emits minlength/maxlength boundaries and special_chars for text controls', () => {
    const slots = deriveEpBvaSlots({
      control_id: 'ctrl-name',
      kind: 'text',
      minlength: 3,
      maxlength: 12,
      pattern: '^[a-zA-Z0-9]+$',
    });
    const kinds = new Set(slots.map((s) => s.slot_kind));
    assert.ok(kinds.has('valid'));
    assert.ok(kinds.has('minlength_minus_1'));
    assert.ok(kinds.has('minlength'));
    assert.ok(kinds.has('maxlength'));
    assert.ok(kinds.has('maxlength_plus_1'));
    assert.ok(kinds.has('special_chars'));

    // Without a pattern constraint, special_chars must NOT be emitted blindly (M4).
    const plainKinds = new Set(
      deriveEpBvaSlots({ control_id: 'ctrl-plain', kind: 'text', minlength: 3, maxlength: 12 }).map((s) => s.slot_kind),
    );
    assert.equal(plainKinds.has('special_chars'), false);
  });

  void it('emits empty_required, disabled_readonly, invalid_accept, and option_toggle slots', () => {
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

void describe('ep-bva-card: buildEpBvaBatchCard', () => {
  void it('skips unchanged controls, paginates with maxControlsPerCard, attaches container selector, and stays compact', () => {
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

  void it('falls back page_url to control page_url/url/route or options.fallbackPageUrl when blank', () => {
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

void describe('ep-bva-card: seeded PBT (seed=202612193, runs=100)', () => {
  void it('preserves hash idempotence and batch partitioning conservation invariant', () => {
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

void describe('ep-bva-card: Round 2 expanded slots', () => {
  void it('emits date boundary and invalid format slots for date/datetime-local/time/month/week', () => {
    const cases: readonly { kind: string; min: string; max: string }[] = [
      { kind: 'date', min: '2026-01-10', max: '2026-01-20' },
      { kind: 'datetime-local', min: '2026-01-10T09:00', max: '2026-01-20T18:00' },
      { kind: 'time', min: '09:00', max: '17:30' },
      { kind: 'month', min: '2026-02', max: '2026-11' },
      { kind: 'week', min: '2026-W02', max: '2026-W40' },
    ];
    for (const c of cases) {
      const slots = deriveEpBvaSlots({
        control_id: `dt-${c.kind}`,
        kind: 'input',
        type: c.kind,
        min: c.min,
        max: c.max,
      });
      const kinds = new Set(slots.map((s) => s.slot_kind));
      assert.ok(kinds.has('date_before_min'), `${c.kind} missing date_before_min`);
      assert.ok(kinds.has('date_min'), `${c.kind} missing date_min`);
      assert.ok(kinds.has('date_max'), `${c.kind} missing date_max`);
      assert.ok(kinds.has('date_after_max'), `${c.kind} missing date_after_max`);
      assert.ok(kinds.has('date_invalid_format'), `${c.kind} missing date_invalid_format`);
    }
    const dateSlots = deriveEpBvaSlots({
      control_id: 'dt-exact',
      kind: 'date',
      min: '2026-03-01',
      max: '2026-03-31',
    });
    assert.equal(dateSlots.find((s) => s.slot_kind === 'date_before_min')?.sample, '2026-02-28');
    assert.equal(dateSlots.find((s) => s.slot_kind === 'date_after_max')?.sample, '2026-04-01');
  });

  void it('emits format_invalid, pattern_invalid, and whitespace_only slots for text-like controls', () => {
    for (const kind of ['email', 'url', 'tel'] as const) {
      const kinds = new Set(deriveEpBvaSlots({ control_id: `fmt-${kind}`, kind }).map((s) => s.slot_kind));
      assert.ok(kinds.has('format_invalid'), `${kind} missing format_invalid`);
    }
    const patSlots = deriveEpBvaSlots({
      control_id: 'pat-1',
      kind: 'text',
      required: true,
      pattern: '^[A-Z]{3}$',
    }).map((s) => s.slot_kind);
    assert.ok(patSlots.includes('pattern_invalid'));
    assert.ok(patSlots.includes('whitespace_only'));
    assert.ok(patSlots.includes('empty_required'));

    const optionalTextSlots = deriveEpBvaSlots({
      control_id: 'opt-1',
      kind: 'text',
    }).map((s) => s.slot_kind);
    assert.ok(!optionalTextSlots.includes('whitespace_only'));
  });

  void it('emits toggle on/off for checkbox/switch and up to 3 options for select/radio/combobox', () => {
    for (const kind of ['checkbox', 'switch'] as const) {
      const slots = deriveEpBvaSlots({ control_id: `ch-${kind}`, kind });
      const kinds = slots.map((s) => s.slot_kind);
      assert.deepEqual(kinds, ['option_toggle', 'option_toggle_off']);
      assert.equal(slots[1]?.sample, false);
    }
    for (const kind of ['select', 'radio', 'combobox'] as const) {
      const slots = deriveEpBvaSlots({
        control_id: `sel-${kind}`,
        kind,
        options: ['delta', 'alpha', 'charlie', 'bravo'],
      });
      assert.equal(slots.length, 4);
      assert.deepEqual(slots.map((s) => s.sample), ['alpha', 'bravo', 'charlie', 'delta']);
    }
  });

  void it('emits file_empty always and file_oversize when size limit is declared', () => {
    const basicFile = deriveEpBvaSlots({
      control_id: 'f-basic',
      kind: 'file',
      accept: '.pdf',
    }).map((s) => s.slot_kind);
    assert.ok(basicFile.includes('file_empty'));
    assert.ok(!basicFile.includes('file_oversize'));

    const limitedFile = deriveEpBvaSlots({
      control_id: 'f-limit',
      kind: 'file',
      accept: '.pdf',
      maxSize: '5MB',
    });
    assert.ok(limitedFile.some((s) => s.slot_kind === 'file_oversize' && s.sample === '5MB'));
  });
});

void describe('ep-bva-card: buildPageEpBvaGapManifest', () => {
  void it('computes gaps across all controls without 5-control truncation and tracks partial enum coverage', () => {
    const controls: ControlCardInput[] = [
      { control_id: 'c1', feature_id: 'F_NAME', kind: 'text', required: true },
      { control_id: 'c2', feature_id: 'F_AGE', kind: 'number', min: 18, max: 65, step: 1 },
      { control_id: 'c3', feature_id: 'F_ROLE', kind: 'select', options: ['admin', 'editor', 'viewer', 'guest'] },
      { control_id: 'c4', feature_id: 'F_DOB', kind: 'date', min: '1950-01-01', max: '2010-12-31' },
      { control_id: 'c5', feature_id: 'F_EMAIL', kind: 'email', required: true },
      { control_id: 'c6', feature_id: 'F_TERMS', kind: 'checkbox' },
      { control_id: 'c7', feature_id: 'F_DOC', kind: 'file', accept: '.pdf', max_size_bytes: 1024 },
      { control_id: 'h1', kind: 'heading' },
    ];

    const covered = new Set<string>([
      'c1:valid',
      'c1:empty_required',
      'c3:option_toggle:admin',
      'c7:file_empty',
    ]);

    const manifest = buildPageEpBvaGapManifest('https://example.com/profile', controls, covered);
    assert.equal(manifest.page_url, 'https://example.com/profile');
    assert.equal(manifest.covered_slots, 4);

    // Ensure controls past index 5 are included (no 5-control truncation).
    const missingControlIds = new Set(manifest.missing_slots.map((m) => m.control_id));
    assert.ok(missingControlIds.has('c6'));
    assert.ok(missingControlIds.has('c7'));
    assert.ok(!missingControlIds.has('h1'));

    // Ensure partial enum coverage marks only uncovered representative options.
    const roleMissing = manifest.missing_slots.filter((m) => m.control_id === 'c3');
    assert.deepEqual(roleMissing.map((m) => m.sample), ['editor', 'guest', 'viewer']);
    assert.equal(manifest.covered_slots + manifest.missing_slots.length, manifest.total_required_slots);
    assert.equal(
      manifest.coverage_ratio,
      Number((manifest.covered_slots / manifest.total_required_slots).toFixed(4)),
    );
    assert.ok(manifest.missing_slots.every((m) => m.suggested_scenario_id.length > 0 && m.feature_id.length > 0));
  });
});

void describe('validator: checkShallowHappyPath with existingCases', () => {
  void it('warns when a constrained feature in current batch has 0 reject scenarios despite existingCases', () => {
    const result = validateDesign(
      [
        {
          scenario_id: 'F_AGE.BOUNDARY.MIN',
          feature_id: 'F_AGE',
          method: 'boundary',
          expect_outcome: 'accept',
          expected: 'Accepts age 18',
        },
      ],
      {
        controls: [{ feature_id: 'F_AGE', kind: 'number', min: 18, max: 99 }],
        cases: [
          {
            id: 'TC-OTHER-1',
            feature_id: 'F_OTHER',
            title: 'Unrelated valid case',
            expect_outcome: 'accept',
          },
        ],
      },
    );
    const shallowWarnings = result.issues.filter((i) => i.code === 'shallow_happy_path_only');
    assert.equal(shallowWarnings.length, 1);
    assert.equal(shallowWarnings[0]?.severity, 'warning');
    assert.equal(shallowWarnings[0]?.feature_id, 'F_AGE');
  });

  void it('does not warn when existingCases already cover a reject case for the constrained feature', () => {
    const result = validateDesign(
      [
        {
          scenario_id: 'F_AGE.BOUNDARY.MIN',
          feature_id: 'F_AGE',
          method: 'boundary',
          expect_outcome: 'accept',
          expected: 'Accepts age 18',
        },
      ],
      {
        controls: [{ feature_id: 'F_AGE', kind: 'number', min: 18, max: 99 }],
        cases: [
          {
            id: 'TC-AGE-NEG',
            feature_id: 'F_AGE',
            title: 'Rejects age below minimum',
            expect_outcome: 'reject',
          },
        ],
      },
    );
    const shallowWarnings = result.issues.filter((i) => i.code === 'shallow_happy_path_only');
    assert.equal(shallowWarnings.length, 0);
  });
});

void describe('ep-bva-card: buildComponentEpBvaTable page_url lineage', () => {
  void it('fills page_url from a single manifest for covered controls and leaves multi-page unattributed controls blank', () => {
    const singleManifest = buildPageEpBvaGapManifest(
      'https://example.com/profile',
      [{ control_id: 'c_cov', feature_id: 'F_NAME', kind: 'text', required: true }],
      ['c_cov:valid', 'c_cov:empty_required', 'c_cov:whitespace_only'],
    );
    assert.equal(singleManifest.missing_slots.length, 0);
    const singleRows = buildComponentEpBvaTable({
      controls: [{ control_id: 'c_cov', feature_id: 'F_NAME', kind: 'text', required: true }],
      manifests: [singleManifest],
      cases: [],
      executions: [],
    });
    assert.ok(singleRows.length > 0);
    assert.ok(singleRows.every((r) => r.page_url === 'https://example.com/profile'));

    const m1 = buildPageEpBvaGapManifest('https://example.com/a', [{ control_id: 'ca', kind: 'text' }], []);
    const m2 = buildPageEpBvaGapManifest('https://example.com/b', [{ control_id: 'cb', kind: 'text' }], []);
    const multiRows = buildComponentEpBvaTable({
      controls: [{ control_id: 'c_orphan', kind: 'text' }],
      manifests: [m1, m2],
      cases: [],
      executions: [],
    });
    assert.ok(multiRows.length > 0);
    assert.ok(multiRows.every((r) => r.page_url === ''));
  });
});
