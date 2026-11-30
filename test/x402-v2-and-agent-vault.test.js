import test from 'node:test';
import assert from 'node:assert/strict';
import {
  X402_V2_NETWORKS,
  resolveSupportedX402Asset,
  toX402AtomicAmount,
  buildX402V2PaymentRequirement,
  buildX402V2PaymentRequiredResponse,
  decodePaymentRequiredHeader,
  verifyAndSettleX402V2Payment,
} from '../src/services/x402V2Service.js';
import {
  assertCredentialPlaceholder,
  redactSensitiveFields,
  checkAgentVaultSpendingRule,
  executeAgentVaultWebsiteSession,
  executeAgentVaultPayRequest,
} from '../src/services/agentVaultClient.js';
import { executeBuyPaidCall } from '../src/services/buyService.js';
import { _resetDurableStoreForTesting } from '../src/services/durablePaymentStore.js';

test('x402 v2: cNGN uses Permit2 without eip2612GasSponsoring and 6-decimal atomic units', () => {
  const cngn = resolveSupportedX402Asset('cNGN');
  assert.equal(cngn.assetTransferMethod, 'permit2');
  assert.equal(cngn.decimals, 6);

  const req = buildX402V2PaymentRequirement({
    resource: '/api/vtu',
    asset: 'cNGN',
    humanAmount: '500',
    payTo: '0xc519729BF6D15e5984702BBa2C553f1c74A73C95',
  });
  assert.equal(req.network, X402_V2_NETWORKS.MAINNET);
  assert.equal(req.amount, '500000000');
  assert.equal(req.extra.assetTransferMethod, 'permit2');
  assert.equal(req.extra.eip2612GasSponsoring, undefined);

  assert.throws(() => resolveSupportedX402Asset('UNKNOWN_TOKEN'), /Unsupported x402 asset/);
  assert.equal(toX402AtomicAmount('0.05', 6), '50000');
});

test('x402 v2: builds HTTP 402 PAYMENT-REQUIRED challenge and settles via facilitator with replay protection', async () => {
  _resetDurableStoreForTesting();
  const req = buildX402V2PaymentRequirement({
    resource: '/api/vtu',
    asset: 'USDC',
    humanAmount: '0.05',
    payTo: '0xc519729BF6D15e5984702BBa2C553f1c74A73C95',
  });

  const challenge = buildX402V2PaymentRequiredResponse({
    url: '/api/vtu',
    description: 'MTN Airtime ₦500',
    accepts: [req],
  });
  assert.equal(challenge.status, 402);
  const decoded = decodePaymentRequiredHeader(challenge.headers['PAYMENT-REQUIRED']);
  assert.equal(decoded.x402Version, 2);
  assert.equal(decoded.accepts[0].network, 'eip155:42220');

  const mockFacilitator = {
    verify: async () => ({ isValid: true, payer: '0x1111111111111111111111111111111111111111' }),
    settle: async () => ({
      success: true,
      transaction: '0xabc123def456',
      network: 'eip155:42220',
      payer: '0x1111111111111111111111111111111111111111',
    }),
  };

  const payload = { x402Version: 2, payload: { authorization: { nonce: 'nonce_1' } } };
  const settled = await verifyAndSettleX402V2Payment({
    paymentPayload: payload,
    paymentRequirements: req,
    resourceId: 'vtu:airtime:mtn',
    facilitatorClient: mockFacilitator,
  });
  assert.equal(settled.settled, true);
  assert.equal(settled.txHash, '0xabc123def456');

  // Replay attempt must be rejected
  await assert.rejects(
    () =>
      verifyAndSettleX402V2Payment({
        paymentPayload: payload,
        paymentRequirements: req,
        resourceId: 'vtu:airtime:mtn',
        facilitatorClient: mockFacilitator,
      }),
    /already been redeemed|Replay attack prohibited/
  );
});

test('Agent Vault: enforces credential placeholders and redacts raw secrets/PANs', async () => {
  assert.equal(assertCredentialPlaceholder('av_cred_eventbrite_01', 'credentialPlaceholder'), 'av_cred_eventbrite_01');
  assert.throws(() => assertCredentialPlaceholder('MyRealPassword123!', 'credentialPlaceholder'), /SECURITY_VIOLATION/);

  const redacted = redactSensitiveFields({
    password: 'super-secret-password',
    cardNumber: '4111111111111111',
    placeholder: 'av_card_1_number_xyz',
    note: 'Paid with 4111222233334444',
  });
  assert.equal(redacted.password, '[REDACTED]');
  assert.equal(redacted.cardNumber, '[REDACTED]');
  assert.equal(redacted.placeholder, 'av_card_1_number_xyz');
  assert.equal(redacted.note, 'Paid with [REDACTED_PAN]');

  const session = await executeAgentVaultWebsiteSession({
    siteUrl: 'https://www.eventbrite.com/signin',
    credentialPlaceholder: 'av_cred_eventbrite_01',
    adapter: {
      runWebsiteSession: async ({ siteUrl, credentialPlaceholder }) => ({
        ok: true,
        siteUrl,
        signedIn: true,
        placeholdersUsed: [credentialPlaceholder],
        activityId: 'act_signin_01',
      }),
    },
  });
  assert.equal(session.signedIn, true);
  assert.deepEqual(session.placeholdersUsed, ['av_cred_eventbrite_01']);
});

test('Agent Vault: spending rule refusal & usebuy.ai pay_request bounded execution', async () => {
  const vaultAdapter = {
    checkSpendingRule: async ({ amountUsd }) => {
      if (amountUsd > 1.0) {
        return {
          allowed: false,
          code: 'AGENT_VAULT_SPEND_LIMIT_EXCEEDED',
          reason: `Amount $${amountUsd.toFixed(2)} exceeds $1.00 Agent Card per-tx limit.`,
          activityId: 'act_refused_01',
        };
      }
      return { allowed: true, activityId: 'act_allowed_01' };
    },
    payRequest: async ({ maxAmountAtomic, assetSymbol }) => ({
      settled: true,
      txHash: '0xbuy999txhash',
      payer: '0x2222222222222222222222222222222222222222',
      amountAtomic: maxAmountAtomic,
      assetSymbol,
      responseBody: { result: 'ok' },
      activityId: 'act_buy_01',
    }),
  };

  const denied = await checkAgentVaultSpendingRule({ amountUsd: 5.0, adapter: vaultAdapter });
  assert.equal(denied.allowed, false);
  assert.equal(denied.code, 'AGENT_VAULT_SPEND_LIMIT_EXCEEDED');

  const buyRes = await executeBuyPaidCall({
    routeUrl: 'https://usebuy.ai/api/demo',
    maxHumanAmount: '0.02',
    asset: 'USDC',
    adapter: vaultAdapter,
  });
  assert.equal(buyRes.ok, true);
  assert.equal(buyRes.txHash, '0xbuy999txhash');

  // Verify raw pay_request rejects zero maxAmount
  await assert.rejects(
    () => executeAgentVaultPayRequest({ url: 'https://usebuy.ai/api/demo', maxAmountAtomic: '0', adapter: vaultAdapter }),
    /Strict positive maxAmountAtomic/
  );
});
