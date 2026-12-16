// Per-org money knobs (founder 16 Dec 2026, OrcaTek): stop line, top-up fee.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { walletStopLineInr, blocksNewWork, lowBalanceMessage, WALLET_STOP_BELOW_INR, platformFeeRateFor, PLATFORM_FEE_RATE } from '../../shared/billing.js';
import { buildInvoiceRecord } from '../../utils/invoice.js';

test('stop line: org override, else the house ₹700', () => {
  assert.equal(walletStopLineInr({}), WALLET_STOP_BELOW_INR);
  assert.equal(walletStopLineInr({ walletStopBelowInr: 50 }), 50);
  assert.equal(walletStopLineInr({ walletStopBelowInr: '50' }), WALLET_STOP_BELOW_INR);
  assert.equal(blocksNewWork(49, 50), true);
  assert.equal(blocksNewWork(50, 50), false);
  assert.equal(blocksNewWork(500), true);
  assert.match(lowBalanceMessage(50), /below ₹50/);
});

test('top-up invoice: no fee line when the org fee rate is 0', () => {
  assert.equal(platformFeeRateFor({}), PLATFORM_FEE_RATE);
  const org = { name: 'Orcatek Solutions', platformFeeRate: 0, billing: { stateCode: '33', intraState: true } };
  const inv = buildInvoiceRecord({ org, orgId: 'o', creditInr: 1000, number: 'SW/2026-27/0001', fy: '2026-27', seq: 1 });
  assert.equal(inv.lineItems.length, 1);
  assert.equal(inv.platformFeeInr, 0);
  assert.equal(inv.taxableInr, 1000);
  assert.equal(inv.payableInr, 1180);
  assert.equal(inv.creditInr, 1000);
  const five = buildInvoiceRecord({ org: { ...org, platformFeeRate: 0.05 }, orgId: 'o', creditInr: 1000, number: 'n', fy: 'f', seq: 3 });
  assert.equal(five.lineItems[1].description, 'Platform fee (5%)');
  assert.equal(five.platformFeeInr, 50);
  assert.equal(five.payableInr, 1239);
  const std = buildInvoiceRecord({ org: { name: 'X' }, orgId: 'x', creditInr: 5000, number: 'n', fy: 'f', seq: 2 });
  assert.equal(std.lineItems.length, 2);
  assert.equal(std.payableInr, 6490);
});
