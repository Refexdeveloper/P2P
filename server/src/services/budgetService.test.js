import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

function roundMoney(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function evaluateBudget({ allocated, utilized, amount }) {
  const a = roundMoney(allocated);
  if (a <= 0) return { skipped: true };
  const available = roundMoney(a - roundMoney(utilized));
  const delta = roundMoney(amount);
  if (delta - available > 0.5) {
    throw new Error(`need ${delta} available ${available}`);
  }
  return { skipped: false, available, amount: delta };
}

describe('Department budget gate', () => {
  it('soft-passes when allocated is 0', () => {
    const r = evaluateBudget({ allocated: 0, utilized: 0, amount: 5000 });
    assert.equal(r.skipped, true);
  });

  it('allows spend within available budget', () => {
    const r = evaluateBudget({ allocated: 100000, utilized: 20000, amount: 50000 });
    assert.equal(r.skipped, false);
    assert.equal(r.available, 80000);
  });

  it('blocks when department budget is exceeded', () => {
    assert.throws(() =>
      evaluateBudget({ allocated: 100000, utilized: 90000, amount: 20000 })
    );
  });
});
