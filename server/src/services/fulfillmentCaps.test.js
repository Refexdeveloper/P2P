import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

function roundMoney(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function billableCapFromLines({ purchaseType, grandTotal, lines, receivedById }) {
  const poTotal = roundMoney(grandTotal);
  if (String(purchaseType || '') === 'work_order') return poTotal;
  let orderedVal = 0;
  let receivedVal = 0;
  let qtyOpen = false;
  for (const li of lines) {
    const ordered = Number(li.quantity) || 0;
    const price = Number(li.unit_price) || 0;
    const got = Math.min(ordered, Number(receivedById[li.id] || 0));
    if (ordered - got > 0.0001) qtyOpen = true;
    orderedVal += ordered * price;
    receivedVal += got * price;
  }
  if (!qtyOpen) return poTotal;
  if (orderedVal <= 0 || receivedVal <= 0) return 0;
  return roundMoney(Math.min(poTotal, poTotal * (receivedVal / orderedVal)));
}

function paymentRemaining(invoiceTotal, alreadyPaid, incoming) {
  const open = roundMoney(invoiceTotal - alreadyPaid);
  if (open <= 0.5) throw new Error('fully paid');
  if (incoming - open > 0.5) throw new Error('exceeds');
  return roundMoney(open - incoming);
}

describe('Invoice unlock tracks GRN value', () => {
  it('PO 100 with half goods received unlocks 50', () => {
    const cap = billableCapFromLines({
      purchaseType: 'purchase_order',
      grandTotal: 100,
      lines: [{ id: 1, quantity: 10, unit_price: 10 }],
      receivedById: { 1: 5 },
    });
    assert.equal(cap, 50);
  });

  it('full GRN unlocks full PO amount', () => {
    const cap = billableCapFromLines({
      purchaseType: 'purchase_order',
      grandTotal: 100,
      lines: [{ id: 1, quantity: 10, unit_price: 10 }],
      receivedById: { 1: 10 },
    });
    assert.equal(cap, 100);
  });

  it('work order unlocks full PO without GRN', () => {
    const cap = billableCapFromLines({
      purchaseType: 'work_order',
      grandTotal: 100,
      lines: [{ id: 1, quantity: 10, unit_price: 10 }],
      receivedById: {},
    });
    assert.equal(cap, 100);
  });
});

describe('Multi-payment remaining', () => {
  it('allows partial UTR and keeps remainder', () => {
    assert.equal(paymentRemaining(100, 0, 40), 60);
    assert.equal(paymentRemaining(100, 40, 60), 0);
  });

  it('rejects overpay', () => {
    assert.throws(() => paymentRemaining(100, 80, 30));
  });
});
