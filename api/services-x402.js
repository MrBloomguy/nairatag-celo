/**
 * @file api/services-x402.js
 * @description Unified Vercel Serverless Router for Agent Vault, AgentVTU, and AgentTickets
 * so all x402 v2 endpoints stay within Vercel Hobby's 12-function limit.
 * Routed via vercel.json from /api/agent-vault, /api/vtu, and /api/tickets.
 */

import {
  getAgentVaultConfig,
  checkAgentVaultSpendingRule,
  executeAgentVaultWebsiteSession,
  executeAgentVaultPayRequest,
  redactSensitiveFields,
} from '../src/services/agentVaultClient.js';
import { executeBuyPaidCall } from '../src/services/buyService.js';
import { VtpassProvider } from '../src/services/vtu/vtpassAdapter.js';
import { purchaseVtu, calculateVtuQuote } from '../src/services/vtu/vtuService.js';
import { RestTicketProvider } from '../src/services/tickets/ticketProvider.js';
import {
  searchTicketEvents,
  reserveTickets,
  purchaseTickets,
  calculateTicketQuote,
} from '../src/services/tickets/ticketService.js';
import {
  buildX402V2PaymentRequirement,
  buildX402V2PaymentRequiredResponse,
  extractX402V2PaymentPayload,
  verifyAndSettleX402V2Payment,
} from '../src/services/x402V2Service.js';

async function handleAgentVault(req, res) {
  if (req.method === 'GET') {
    const cfg = getAgentVaultConfig();
    return res.status(200).json({
      ok: true,
      configured: cfg.configured,
      apiUrl: cfg.apiUrl,
      walletAddress: cfg.walletAddress,
      cardId: cfg.cardId,
    });
  }
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const { action } = body;

    if (action === 'check_rule') {
      const result = await checkAgentVaultSpendingRule({
        amountUsd: body.amountUsd,
        merchantDomain: body.merchantDomain || null,
        cardId: body.cardId || null,
      });
      return res.status(result.allowed ? 200 : 403).json(redactSensitiveFields({ ok: result.allowed, ...result }));
    }
    if (action === 'website_signin') {
      const result = await executeAgentVaultWebsiteSession({
        siteUrl: body.siteUrl,
        credentialPlaceholder: body.credentialPlaceholder,
        cardPlaceholder: body.cardPlaceholder || null,
        action: body.sessionAction || 'sign_in',
        checkoutAmountUsd: body.checkoutAmountUsd || null,
      });
      return res.status(200).json(redactSensitiveFields(result));
    }
    if (action === 'pay_request') {
      const result = await executeAgentVaultPayRequest({
        url: body.url,
        method: body.method || 'POST',
        body: body.payload || null,
        maxAmountAtomic: body.maxAmountAtomic,
        asset: body.asset || 'USDC',
      });
      return res.status(200).json(redactSensitiveFields({ ok: result.settled, ...result }));
    }
    if (action === 'buy_call') {
      const result = await executeBuyPaidCall({
        routeUrl: body.routeUrl,
        method: body.method || 'POST',
        payload: body.payload || {},
        maxHumanAmount: body.maxHumanAmount || '0.05',
        asset: body.asset || 'USDC',
      });
      return res.status(200).json(redactSensitiveFields(result));
    }
    return res.status(400).json({ ok: false, error: `Unknown action '${action}'.` });
  } catch (err) {
    const status = err?.status || (err?.code === 'AGENT_VAULT_NOT_CONFIGURED' ? 503 : 400);
    return res.status(status).json(
      redactSensitiveFields({
        ok: false,
        code: err?.code || 'AGENT_VAULT_ERROR',
        error: err?.message || 'Agent Vault request failed.',
        requiresHumanHandoff: Boolean(err?.requiresHumanHandoff),
        activityId: err?.activityId || null,
      })
    );
  }
}

async function handleVtu(req, res) {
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
      return res.status(200).json({ ok: true, services: await provider.getServices() });
    }
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });

    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const { type = 'airtime', network = 'mtn', phone, amountNgn = 500, variationCode = null, userTag = '₦GUEST', asset = 'USDC', idempotencyKey = null } = body;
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
      const challenge = buildX402V2PaymentRequiredResponse({ url: '/api/vtu', description: `AgentVTU ${network.toUpperCase()} ${type} (₦${quote.amountNgn})`, accepts: [requirement] });
      for (const [k, v] of Object.entries(challenge.headers)) res.setHeader(k, v);
      return res.status(402).json(challenge.body);
    }

    const result = await purchaseVtu({
      type, network, phone, amountNgn, variationCode, userTag, asset, idempotencyKey, provider,
      executePayment: async () => verifyAndSettleX402V2Payment({ paymentPayload, paymentRequirements: requirement, resourceId: `vtu:${type}:${network}`, agentTag: '₦nairatag' }),
    });
    if (result?.request?.paymentAttempt?.txHash) res.setHeader('X-Settlement-Tx', result.request.paymentAttempt.txHash);
    return res.status(result.status || (result.ok ? 200 : 400)).json(result);
  } catch (err) {
    const status = err?.status || (err?.code === 'VTPASS_NOT_CONFIGURED' ? 503 : 400);
    return res.status(status).json({ ok: false, code: err?.code || 'VTU_ERROR', error: err?.message || 'AgentVTU request failed.' });
  }
}

async function handleTickets(req, res) {
  const provider = new RestTicketProvider();
  try {
    if (req.method === 'GET') {
      const action = req.query?.action || 'search';
      if (action === 'availability' && req.query?.eventId) {
        return res.status(200).json({ ok: true, categories: await provider.getAvailability(req.query.eventId) });
      }
      const events = await searchTicketEvents({ query: req.query?.q || '', city: req.query?.city || '', maxTotalNgn: req.query?.maxTotalNgn ? Number(req.query.maxTotalNgn) : null, provider });
      return res.status(200).json({ ok: true, events });
    }
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });

    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const { action = 'purchase', eventId, categoryId, quantity = 1, reservation = null, expectedTotalNgn = null, userTag = '₦GUEST', asset = 'USDC', idempotencyKey = null } = body;
    if (action === 'reserve') {
      return res.status(200).json({ ok: true, reservation: await reserveTickets({ eventId, categoryId, quantity, buyerTag: userTag, provider }) });
    }

    const categories = await provider.getAvailability(eventId);
    const liveCat = categories.find((c) => c.id === categoryId);
    if (!liveCat) return res.status(404).json({ ok: false, error: `Ticket category '${categoryId}' not found.` });
    const liveTotalNgn = (Number(liveCat.unitPriceNgn) + Number(liveCat.feeNgn || 0)) * Number(quantity);
    const quote = calculateTicketQuote({ totalNgn: liveTotalNgn, asset });
    const requirement = buildX402V2PaymentRequirement({
      resource: `/api/tickets (${eventId})`,
      description: `AgentTickets ${quantity}x ${liveCat.name} (₦${liveTotalNgn.toLocaleString()})`,
      asset,
      atomicAmount: quote.atomicAmount,
      payTo: quote.payTo,
    });

    const paymentPayload = extractX402V2PaymentPayload(req);
    if (!paymentPayload) {
      const challenge = buildX402V2PaymentRequiredResponse({ url: '/api/tickets', description: `AgentTickets checkout (₦${liveTotalNgn.toLocaleString()})`, accepts: [requirement] });
      for (const [k, v] of Object.entries(challenge.headers)) res.setHeader(k, v);
      return res.status(402).json(challenge.body);
    }

    const result = await purchaseTickets({
      eventId, categoryId, quantity, reservation, expectedTotalNgn, userTag, asset, idempotencyKey, provider,
      executePayment: async () => verifyAndSettleX402V2Payment({ paymentPayload, paymentRequirements: requirement, resourceId: `tickets:${eventId}:${categoryId}`, agentTag: '₦nairatag' }),
    });
    if (result?.request?.paymentAttempt?.txHash) res.setHeader('X-Settlement-Tx', result.request.paymentAttempt.txHash);
    return res.status(result.status || (result.ok ? 200 : 400)).json(result);
  } catch (err) {
    const status = err?.status || (err?.code === 'TICKETS_PROVIDER_NOT_CONFIGURED' ? 503 : 400);
    return res.status(status).json({ ok: false, code: err?.code || 'TICKETS_ERROR', error: err?.message || 'AgentTickets request failed.' });
  }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, PAYMENT-SIGNATURE, X-PAYMENT');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const route = String(req.query?.route || '').toLowerCase();
  if (route === 'agent-vault') return handleAgentVault(req, res);
  if (route === 'vtu') return handleVtu(req, res);
  if (route === 'tickets') return handleTickets(req, res);
  return res.status(404).json({ ok: false, error: `Unknown x402 service route '${route}'.` });
}
