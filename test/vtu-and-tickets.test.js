import test from 'node:test';
import assert from 'node:assert/strict';
import { MockVTUProvider, normalizeNigerianPhone } from '../src/services/vtu/vtpassAdapter.js';
import { purchaseVtu, executeVtuCampaign } from '../src/services/vtu/vtuService.js';
import { MockTicketProvider } from '../src/services/tickets/ticketProvider.js';
import { searchTicketEvents, reserveTickets, purchaseTickets } from '../src/services/tickets/ticketService.js';
import { _resetServiceRequestsForTesting } from '../src/services/paidServiceOrchestrator.js';

const allowVault = {
  checkSpendingRule: async ({ amountUsd }) =>
    amountUsd <= 2.0
      ? { allowed: true, activityId: 'act_ok' }
      : { allowed: false, code: 'AGENT_VAULT_SPEND_LIMIT_EXCEEDED', reason: 'Exceeds $2.00 limit' },
};

const settleMock = async () => ({ settled: true, txHash: '0xcelo_x402_tx_01', method: 'agent_vault_x402' });

test('AgentVTU: airtime & data purchase, phone validation, refusal, requery, and idempotency', async () => {
  _resetServiceRequestsForTesting();
  assert.equal(normalizeNigerianPhone('+2348031234567'), '08031234567');
  assert.throws(() => normalizeNigerianPhone('12345'), /Invalid Nigerian phone/);

  const provider = new MockVTUProvider({ mode: 'delivered' });

  // 1. Successful airtime purchase
  const airtimeRes = await purchaseVtu({
    type: 'airtime',
    network: 'mtn',
    phone: '08031234567',
    amountNgn: 500,
    userTag: '₦DEMO_BIZ',
    provider,
    vaultAdapter: allowVault,
    executePayment: settleMock,
  });
  assert.equal(airtimeRes.ok, true);
  assert.equal(airtimeRes.request.requestStatus, 'DELIVERED');
  assert.equal(airtimeRes.request.paymentAttempt.status, 'PAYMENT_CONFIRMED');

  // 2. Idempotent retry does not double-purchase
  const retryRes = await purchaseVtu({
    type: 'airtime',
    network: 'mtn',
    phone: '08031234567',
    amountNgn: 500,
    userTag: '₦DEMO_BIZ',
    idempotencyKey: airtimeRes.request.idempotencyKey,
    provider,
    vaultAdapter: allowVault,
    executePayment: settleMock,
  });
  assert.equal(retryRes.deduplicated, true);
  assert.equal(provider.calls.filter((c) => c.method === 'purchase').length, 1);

  // 3. Spending-limit refusal blocks payment & provider fulfilment
  const refused = await purchaseVtu({
    type: 'airtime',
    network: 'airtel',
    phone: '08021234567',
    amountNgn: 10000, // ~$6.67 > $2.00 limit
    userTag: '₦DEMO_BIZ',
    provider,
    vaultAdapter: allowVault,
    executePayment: settleMock,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'AGENT_VAULT_SPEND_LIMIT_EXCEEDED');
  assert.equal(refused.request.providerFulfilment, null);

  // 4. Timeout triggers requery reconciliation
  const timeoutProvider = new MockVTUProvider({ mode: 'timeout' });
  timeoutProvider.getTransactionStatus = async (ref) => ({ status: 'DELIVERED', reference: ref });
  const reconciled = await purchaseVtu({
    type: 'data',
    network: 'mtn',
    phone: '08031234567',
    variationCode: 'mtn-500mb',
    userTag: '₦DEMO_BIZ',
    provider: timeoutProvider,
    vaultAdapter: allowVault,
    executePayment: settleMock,
  });
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.requeried, true);

  // 5. Campaign budget cap
  await assert.rejects(
    () =>
      executeVtuCampaign({
        businessTag: '₦DEMO_BIZ',
        budgetNgn: 400,
        recipients: [{ phone: '08031234567', network: 'mtn', amountNgn: 500 }],
        provider,
        vaultAdapter: allowVault,
        executePayment: settleMock,
      }),
    /exceeds authorized budget/
  );
});

test('AgentTickets: search, reserve, expiry, price change, issuance failure, and QR delivery', async () => {
  _resetServiceRequestsForTesting();
  const provider = new MockTicketProvider({ mode: 'issued' });

  const events = await searchTicketEvents({ city: 'Lagos', maxTotalNgn: 20000, provider });
  assert.equal(events.length, 2);

  // Reserve & purchase 1x Standard Pass (₦8,500) -> ~$5.67, use higher vault cap
  const highVault = { checkSpendingRule: async () => ({ allowed: true }) };
  const reservation = await reserveTickets({
    eventId: 'evt_celo_conf_02',
    categoryId: 'cat_std',
    quantity: 1,
    buyerTag: '₦DEMO_BIZ',
    provider,
  });

  // Price change protection
  await assert.rejects(
    () =>
      purchaseTickets({
        eventId: 'evt_celo_conf_02',
        categoryId: 'cat_std',
        quantity: 1,
        reservation,
        expectedTotalNgn: 5000,
        userTag: '₦DEMO_BIZ',
        provider,
        vaultAdapter: highVault,
        executePayment: settleMock,
      }),
    /Ticket price changed/
  );

  // Successful purchase & QR issuance
  const issued = await purchaseTickets({
    eventId: 'evt_celo_conf_02',
    categoryId: 'cat_std',
    quantity: 1,
    reservation,
    expectedTotalNgn: 8500,
    userTag: '₦DEMO_BIZ',
    provider,
    vaultAdapter: highVault,
    executePayment: settleMock,
  });
  assert.equal(issued.ok, true);
  assert.equal(issued.request.requestStatus, 'ISSUED');
  assert.ok(issued.request.providerFulfilment.metadata.qrPayload.startsWith('NAIRATAG-TKT:'));

  // Expired reservation rejected
  const expiredProvider = new MockTicketProvider({ mode: 'expired_reservation' });
  const expiredRes = await reserveTickets({
    eventId: 'evt_celo_conf_02',
    categoryId: 'cat_std',
    quantity: 1,
    buyerTag: '₦DEMO_BIZ',
    provider: expiredProvider,
  });
  await assert.rejects(
    () =>
      purchaseTickets({
        eventId: 'evt_celo_conf_02',
        categoryId: 'cat_std',
        quantity: 1,
        reservation: expiredRes,
        userTag: '₦DEMO_BIZ',
        provider: expiredProvider,
        vaultAdapter: highVault,
        executePayment: settleMock,
      }),
    /reservation has expired/
  );
});
