/**
 * @file ticketService.js
 * @description AgentTickets domain service: event search, availability, timed reservations,
 * price-change protection, and x402-settled ticket issuance.
 */

import { RestTicketProvider } from './ticketProvider.js';
import {
  orchestratePaidServicePurchase,
  createIdempotencyKey,
} from '../paidServiceOrchestrator.js';
import { checkAgentVaultSpendingRule } from '../agentVaultClient.js';
import { toX402AtomicAmount, resolveSupportedX402Asset } from '../x402V2Service.js';
import { OFFICIAL_AGENT_WALLET } from '../../config/celo.js';

const DEFAULT_NGN_PER_USD = 1500;

export function calculateTicketQuote({ totalNgn, asset = 'USDC', ngnPerUsd = DEFAULT_NGN_PER_USD }) {
  const naira = Number(totalNgn);
  if (!Number.isFinite(naira) || naira <= 0) {
    throw new Error('Ticket total must be greater than 0.');
  }
  const assetInfo = resolveSupportedX402Asset(asset);
  if (assetInfo.symbol === 'cNGN') {
    return {
      totalNgn: naira,
      amountUsd: Number((naira / ngnPerUsd).toFixed(4)),
      humanAmount: naira.toFixed(2),
      atomicAmount: toX402AtomicAmount(naira.toFixed(2), assetInfo.decimals),
      asset: assetInfo.symbol,
      payTo: OFFICIAL_AGENT_WALLET,
    };
  }
  const usd = Math.max(0.01, Number((naira / ngnPerUsd).toFixed(4)));
  return {
    totalNgn: naira,
    amountUsd: usd,
    humanAmount: usd.toFixed(4),
    atomicAmount: toX402AtomicAmount(usd.toFixed(4), assetInfo.decimals),
    asset: assetInfo.symbol,
    payTo: OFFICIAL_AGENT_WALLET,
  };
}

export async function searchTicketEvents({
  query = '',
  city = '',
  maxTotalNgn = null,
  provider = new RestTicketProvider(),
}) {
  return await provider.searchEvents({ query, city, maxTotalNgn });
}

export async function reserveTickets({
  eventId,
  categoryId,
  quantity = 1,
  buyerTag = '₦GUEST',
  provider = new RestTicketProvider(),
}) {
  if (!eventId || !categoryId) {
    throw new Error('eventId and categoryId are required to reserve tickets.');
  }
  const qty = Number(quantity);
  if (!Number.isInteger(qty) || qty <= 0) {
    throw new Error('Ticket quantity must be a positive integer.');
  }
  return await provider.reserve({ eventId, categoryId, quantity: qty, buyerTag });
}

/**
 * Purchases & issues tickets through the shared Purchase Orchestrator:
 * - Verifies reservation is not expired
 * - Detects price changes before checkout
 * - Enforces Agent Vault spending rules
 * - Settles x402 payment before triggering ticket issuance
 */
export async function purchaseTickets({
  eventId,
  categoryId,
  quantity = 1,
  reservation = null,
  expectedTotalNgn = null,
  userTag = '₦GUEST',
  agentTag = '₦nairatag',
  asset = 'USDC',
  idempotencyKey = null,
  provider = new RestTicketProvider(),
  vaultAdapter = null,
  executePayment,
}) {
  const activeRes = reservation || (await reserveTickets({ eventId, categoryId, quantity, buyerTag: userTag, provider }));

  if (activeRes.expiresAt && Date.now() > Number(activeRes.expiresAt)) {
    const err = new Error('Ticket reservation has expired. Please check availability and reserve again.');
    err.code = 'RESERVATION_EXPIRED';
    throw err;
  }

  // Verify live availability & price hasn't changed before charging
  const categories = await provider.getAvailability(eventId);
  const liveCat = categories.find((c) => c.id === categoryId);
  if (!liveCat || Number(liveCat.available) < Number(quantity)) {
    const err = new Error('Selected ticket category is no longer available in the requested quantity.');
    err.code = 'EVENT_UNAVAILABLE';
    throw err;
  }
  const liveTotalNgn = (Number(liveCat.unitPriceNgn) + Number(liveCat.feeNgn || 0)) * Number(quantity);
  if (expectedTotalNgn != null && Number(expectedTotalNgn) !== liveTotalNgn) {
    const err = new Error(
      `Ticket price changed from ₦${Number(expectedTotalNgn).toLocaleString()} to ₦${liveTotalNgn.toLocaleString()}. Please reconfirm before checkout.`
    );
    err.code = 'PRICE_CHANGED';
    throw err;
  }

  const quote = calculateTicketQuote({ totalNgn: liveTotalNgn, asset });
  const key = idempotencyKey || createIdempotencyKey(['tickets', eventId, categoryId, quantity, activeRes.reservationId || '', userTag]);

  return await orchestratePaidServicePurchase({
    serviceType: 'tickets.purchase',
    userTag,
    agentTag,
    provider: 'tickets',
    payload: {
      eventId,
      categoryId,
      quantity: Number(quantity),
      reservationId: activeRes.reservationId || null,
      totalNgn: liveTotalNgn,
    },
    idempotencyKey: key,
    priceAsset: asset,
    getQuoteAndValidate: async () => quote,
    authorizeSpend: async ({ quote: q }) =>
      checkAgentVaultSpendingRule({
        amountUsd: q.amountUsd,
        merchantDomain: 'tickets.nairatag.ng',
        adapter: vaultAdapter,
      }),
    executePayment,
    fulfilOrder: async ({ idempotencyKey: keyArg }) => {
      const issued = await provider.purchase({
        reservationId: activeRes.reservationId,
        eventId,
        categoryId,
        quantity: Number(quantity),
        buyerTag: userTag,
        idempotencyKey: keyArg,
      });
      if (issued?.status === 'ISSUED') {
        return {
          status: 'ISSUED',
          reference: issued.reference,
          metadata: {
            eventId: issued.eventId,
            eventTitle: issued.eventTitle,
            categoryName: issued.categoryName,
            quantity: issued.quantity,
            qrPayload: issued.qrPayload,
            issuedAt: issued.issuedAt,
          },
        };
      }
      return issued;
    },
    requeryOrder: async ({ reference }) => provider.getBookingStatus(reference),
  });
}
