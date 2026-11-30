/**
 * @file api/tickets.js
 * @description Celo x402 v2 protected API route for AgentTickets.
 * - GET: Free event search and availability lookup
 * - POST (action='reserve'): Reserve tickets with expiry hold
 * - POST (action='purchase'): Paid ticket issuance gated by Celo x402 v2
 */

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

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, PAYMENT-SIGNATURE, X-PAYMENT');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const provider = new RestTicketProvider();

  try {
    if (req.method === 'GET') {
      const action = req.query?.action || 'search';
      if (action === 'availability' && req.query?.eventId) {
        const categories = await provider.getAvailability(req.query.eventId);
        return res.status(200).json({ ok: true, categories });
      }
      const events = await searchTicketEvents({
        query: req.query?.q || '',
        city: req.query?.city || '',
        maxTotalNgn: req.query?.maxTotalNgn ? Number(req.query.maxTotalNgn) : null,
        provider,
      });
      return res.status(200).json({ ok: true, events });
    }

    if (req.method !== 'POST') {
      return res.status(405).json({ ok: false, error: 'Method not allowed' });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const {
      action = 'purchase',
      eventId,
      categoryId,
      quantity = 1,
      reservation = null,
      expectedTotalNgn = null,
      userTag = '₦GUEST',
      asset = 'USDC',
      idempotencyKey = null,
    } = body;

    if (action === 'reserve') {
      const resv = await reserveTickets({ eventId, categoryId, quantity, buyerTag: userTag, provider });
      return res.status(200).json({ ok: true, reservation: resv });
    }

    const categories = await provider.getAvailability(eventId);
    const liveCat = categories.find((c) => c.id === categoryId);
    if (!liveCat) {
      return res.status(404).json({ ok: false, error: `Ticket category '${categoryId}' not found.` });
    }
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
      const challenge = buildX402V2PaymentRequiredResponse({
        url: '/api/tickets',
        description: `AgentTickets checkout (₦${liveTotalNgn.toLocaleString()})`,
        accepts: [requirement],
      });
      for (const [k, v] of Object.entries(challenge.headers)) {
        res.setHeader(k, v);
      }
      return res.status(402).json(challenge.body);
    }

    const result = await purchaseTickets({
      eventId,
      categoryId,
      quantity,
      reservation,
      expectedTotalNgn,
      userTag,
      asset,
      idempotencyKey,
      provider,
      executePayment: async () =>
        verifyAndSettleX402V2Payment({
          paymentPayload,
          paymentRequirements: requirement,
          resourceId: `tickets:${eventId}:${categoryId}`,
          agentTag: '₦nairatag',
        }),
    });

    if (result?.request?.paymentAttempt?.txHash) {
      res.setHeader('X-Settlement-Tx', result.request.paymentAttempt.txHash);
    }
    return res.status(result.status || (result.ok ? 200 : 400)).json(result);
  } catch (err) {
    const status = err?.status || (err?.code === 'TICKETS_PROVIDER_NOT_CONFIGURED' ? 503 : 400);
    return res.status(status).json({
      ok: false,
      code: err?.code || 'TICKETS_ERROR',
      error: err?.message || 'AgentTickets request failed.',
    });
  }
}
