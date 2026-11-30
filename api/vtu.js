/**
 * @file api/vtu.js
 * @description Celo x402 v2 protected API route for AgentVTU (airtime & data).
 * - GET: Free product & network discovery
 * - POST: Paid execution gated by Celo x402 v2 (USDC, USDT, USAT, cNGN Permit2)
 */

import { VtpassProvider } from '../src/services/vtu/vtpassAdapter.js';
import { purchaseVtu, calculateVtuQuote } from '../src/services/vtu/vtuService.js';
import {
  buildX402V2PaymentRequirement,
  buildX402V2PaymentRequiredResponse,
  extractX402V2PaymentPayload,
  verifyAndSettleX402V2Payment,
} from '../src/services/x402V2Service.js';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, PAYMENT-SIGNATURE, X-PAYMENT');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const provider = new VtpassProvider();

  try {
    if (req.method === 'GET') {
      const action = req.query?.action || 'services';
      if (action === 'products') {
        const products = await provider.getProducts({
          network: req.query?.network || 'mtn',
          type: req.query?.type || 'data',
        });
        return res.status(200).json({ ok: true, products });
      }
      const services = await provider.getServices();
      return res.status(200).json({ ok: true, services });
    }

    if (req.method !== 'POST') {
      return res.status(405).json({ ok: false, error: 'Method not allowed' });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const {
      type = 'airtime',
      network = 'mtn',
      phone,
      amountNgn = 500,
      variationCode = null,
      userTag = '₦GUEST',
      asset = 'USDC',
      idempotencyKey = null,
    } = body;

    const quote = calculateVtuQuote({ amountNgn, asset });
    const requirement = buildX402V2PaymentRequirement({
      resource: `/api/vtu (${type})`,
      description: `AgentVTU ${network.toUpperCase()} ${type} purchase (₦${quote.amountNgn})`,
      asset,
      atomicAmount: quote.atomicAmount,
      payTo: quote.payTo,
    });

    const paymentPayload = extractX402V2PaymentPayload(req);
    if (!paymentPayload) {
      const challenge = buildX402V2PaymentRequiredResponse({
        url: '/api/vtu',
        description: `AgentVTU ${network.toUpperCase()} ${type} (₦${quote.amountNgn})`,
        accepts: [requirement],
      });
      for (const [k, v] of Object.entries(challenge.headers)) {
        res.setHeader(k, v);
      }
      return res.status(402).json(challenge.body);
    }

    const result = await purchaseVtu({
      type,
      network,
      phone,
      amountNgn,
      variationCode,
      userTag,
      asset,
      idempotencyKey,
      provider,
      executePayment: async () =>
        verifyAndSettleX402V2Payment({
          paymentPayload,
          paymentRequirements: requirement,
          resourceId: `vtu:${type}:${network}`,
          agentTag: '₦nairatag',
        }),
    });

    if (result?.request?.paymentAttempt?.txHash) {
      res.setHeader('X-Settlement-Tx', result.request.paymentAttempt.txHash);
    }
    return res.status(result.status || (result.ok ? 200 : 400)).json(result);
  } catch (err) {
    const status = err?.status || (err?.code === 'VTPASS_NOT_CONFIGURED' ? 503 : 400);
    return res.status(status).json({
      ok: false,
      code: err?.code || 'VTU_ERROR',
      error: err?.message || 'AgentVTU request failed.',
    });
  }
}
