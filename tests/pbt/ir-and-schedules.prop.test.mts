import assert from 'node:assert/strict';
import { describe } from 'node:test';
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/node';
import * as observedTestIds from '../../skills/autoskill/app/autoskill/observed-testids.mts';
import * as pageScope from '../../skills/autoskill/app/autoskill/page-scope.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import * as scheduleRules from '../../skills/autoskill/app/autoskill/schedule-rules.mts';
import * as secrets from '../../skills/autoskill/app/autoskill/secrets.mts';

const pad2 = (n: number): string => String(n).padStart(2, '0');
const MINUTE_MS = 60_000;

type ScheduleRule =
  | { kind: 'interval'; minutes: number }
  | { kind: 'daily'; time: string; timezone: string }
  | { kind: 'weekly'; time: string; days: number[]; timezone: string };

void describe('Layer 2 PBT — Schedule monotonicity, secret placeholder laws, and URL/route normalization', () => {
  const intervalRuleGen = gen
    .int({ min: 1, max: 360 })
    .map((minutes): ScheduleRule => ({ kind: 'interval', minutes }));

  const dailyRuleGen = gen
    .tuple(gen.int({ min: 0, max: 23 }), gen.int({ min: 0, max: 59 }))
    .map(([h, m]): ScheduleRule => ({ kind: 'daily', time: `${pad2(h)}:${pad2(m)}`, timezone: 'UTC' }));

  const weeklyRuleGen = gen
    .tuple(
      gen.int({ min: 0, max: 23 }),
      gen.int({ min: 0, max: 59 }),
      gen.uniqueArray(gen.int({ min: 0, max: 6 }), { minLength: 1, maxLength: 7 }),
    )
    .map(([h, m, days]): ScheduleRule => ({ kind: 'weekly', time: `${pad2(h)}:${pad2(m)}`, days, timezone: 'UTC' }));

  const ruleGen = gen.oneOf(intervalRuleGen, dailyRuleGen, weeklyRuleGen);
  const nowMsGen = gen.int({ min: 1_700_000_000, max: 1_900_000_000 }).map((sec) => sec * 1000);

  propTest(
    'scheduleRules.nextDue is strictly in the future and satisfies interval/clock/weekday alignment',
    property(ruleGen, nowMsGen, (rule, nowMs, cx) => {
      cx.collect(rule.kind);
      const due = scheduleRules.nextDue(rule, nowMs, nowMs);
      assert.ok(Number.isFinite(due));
      assert.ok(due > nowMs, `expected due (${due}) > nowMs (${nowMs})`);

      if (rule.kind === 'interval') {
        assert.equal(due - nowMs, rule.minutes * MINUTE_MS);
      } else {
        const dt = new Date(due);
        const hhmm = `${pad2(dt.getUTCHours())}:${pad2(dt.getUTCMinutes())}`;
        assert.equal(hhmm, rule.time);
        assert.equal(dt.getUTCSeconds(), 0);
        if (rule.kind === 'weekly') {
          const mondayZeroDay = (dt.getUTCDay() + 6) % 7;
          assert.ok(rule.days.includes(mondayZeroDay));
        }
      }

      const secondDue = scheduleRules.nextDue(rule, due, due);
      assert.ok(secondDue > due);
      assert.ok(scheduleRules.describeRule(rule).length > 0);
    }).withOptions({ maxRuns: 100 }),
  );

  const secretKeyGen = gen
    .string({ charset: 'alphanumeric', minLength: 1, maxLength: 10 })
    .map((tail) => `MOCK_KEY_${tail.toUpperCase()}`);

  propTest(
    'secrets.references extracts exact ENV:KEY placeholders and secrets.withValues resolves nested templates losslessly',
    property(
      gen.dictionary(secretKeyGen, gen.string({ charset: 'ascii_printable', minLength: 1, maxLength: 20 }), {
        minLength: 1,
        maxLength: 5,
      }),
      gen.string({ charset: 'alphanumeric', minLength: 0, maxLength: 8 }),
      (secretMap, prefix, cx) => {
        const keys = Object.keys(secretMap);
        cx.collect(`keys-${keys.length}`);
        const payload = {
          header: `${prefix}-${keys.map((k) => `\${ENV:${k}}`).join(':')}`,
          nested: keys.map((k) => ({ ref: `val=\${ENV:${k}}` })),
          untouched: 42,
        };

        const extracted = secrets.references(payload);
        assert.deepEqual([...extracted].sort(), [...keys].sort());

        const resolved = secrets.withValues(secretMap, () => secrets.resolve(payload)) as {
          header: string;
          nested: Array<{ ref: string }>;
          untouched: number;
        };
        assert.equal(resolved.header, `${prefix}-${keys.map((k) => secretMap[k]).join(':')}`);
        assert.deepEqual(
          resolved.nested,
          keys.map((k) => ({ ref: `val=${secretMap[k]}` })),
        );
        assert.equal(resolved.untouched, 42);

        const firstKey = keys[0];
        assert.ok(firstKey !== undefined);
        const partial = { ...secretMap };
        Reflect.deleteProperty(partial, firstKey);
        assert.throws(
          () => secrets.withValues(partial, () => secrets.resolve(payload)),
          new RegExp(`缺少凭据 ${firstKey}`),
        );
      },
    ).withOptions({ maxRuns: 80 }),
  );

  const segmentGen = gen.string({ charset: 'alphanumeric', minLength: 1, maxLength: 10 });

  propTest(
    'projects.siteOf, observedTestIds.routeKey, and pageScope.inferTargetScope are invariant under host case, www, and query noise',
    property(
      gen.array(segmentGen, { minLength: 1, maxLength: 4 }),
      segmentGen,
      segmentGen,
      (segments, qKey, qVal) => {
        const pathPart = `/${segments.join('/')}`;
        const urlA = `https://portal.example.test${pathPart}`;
        const urlB = `https://WWW.PORTAL.EXAMPLE.TEST${pathPart}?${qKey}=${qVal}`;

        assert.equal(projects.siteOf(urlA), 'portal.example.test');
        assert.equal(projects.siteOf(urlB), 'portal.example.test');

        assert.equal(observedTestIds.routeKey(urlA), observedTestIds.routeKey(`https://portal.example.test${pathPart}?${qKey}=${qVal}`));

        const scopeA = pageScope.inferTargetScope({ targetUrl: urlA, prompt: '' });
        const scopeB = pageScope.inferTargetScope({ targetUrl: urlB, prompt: '' });
        assert.equal(scopeA.target_route, scopeB.target_route);
      },
    ).withOptions({ maxRuns: 80 }),
  );
});
