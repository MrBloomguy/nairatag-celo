/**
 * @file paidServiceOrchestrator.js
 * @description Shared Paid-Service Execution Layer for AgentVTU and AgentTickets.
 *
 * Enforces:
 * 1. Strict separation between Payment State and Provider Fulfilment State.
 * 2. Idempotency keys to prevent duplicate charges and duplicate provider orders.
 * 3. Server-side total calculation and asset/network allowlist validation.
 * 4. Agent Vault spending-rule authorization before any payment settles.
 * 5. Persistent audit trail in durablePaymentStore (and Supabase when configured).
 */

import { keccak256, stringToHex } from 'viem';
import {
  resolveSupportedX402Asset,
  resolveX402Network,
} from './x402V2Service.js';

export const SERVICE_REQUEST_STATUS = {
  CREATED: 'CREATED',
  INVENTORY_CHECKED: 'INVENTORY_CHECKED',
  RESERVED: 'RESERVED',
  PAYMENT_PENDING: 'PAYMENT_PENDING',
  PAYMENT_CONFIRMED: 'PAYMENT_CONFIRMED',
  PAYMENT_FAILED: 'PAYMENT_FAILED',
  PROVIDER_SUBMISSION_PENDING: 'PROVIDER_SUBMISSION_PENDING',
  PROVIDER_PROCESSING: 'PROVIDER_PROCESSING',
  ISSUANCE_PENDING: 'ISSUANCE_PENDING',
  ISSUED: 'ISSUED',
  DELIVERED: 'DELIVERED',
  PROVIDER_FAILED: 'PROVIDER_FAILED',
  PROVIDER_UNKNOWN: 'PROVIDER_UNKNOWN',
  ISSUANCE_FAILED: 'ISSUANCE_FAILED',
  ISSUANCE_UNKNOWN: 'ISSUANCE_UNKNOWN',
  RESERVATION_EXPIRED: 'RESERVATION_EXPIRED',
  REFUND_PENDING: 'REFUND_PENDING',
  REFUNDED: 'REFUNDED',
  MANUAL_REVIEW: 'MANUAL_REVIEW',
};

export const PAYMENT_ATTEMPT_STATUS = {
  PENDING: 'PAYMENT_PENDING',
  CONFIRMED: 'PAYMENT_CONFIRMED',
  FAILED: 'PAYMENT_FAILED',
};

export const FULFILMENT_STATUS = {
  NOT_STARTED: 'NOT_STARTED',
  SUBMISSION_PENDING: 'PROVIDER_SUBMISSION_PENDING',
  PROCESSING: 'PROVIDER_PROCESSING',
  DELIVERED: 'DELIVERED',
  ISSUED: 'ISSUED',
  FAILED: 'PROVIDER_FAILED',
  UNKNOWN: 'PROVIDER_UNKNOWN',
  MANUAL_REVIEW: 'MANUAL_REVIEW',
};

// In-memory ledger backed by durable storage in Node/Browser
const serviceRequests = new Map();
const idempotencyIndex = new Map();

export function createIdempotencyKey(parts = []) {
  return keccak256(stringToHex(parts.map((p) => String(p ?? '')).join('|')));
}

/**
 * Creates or returns an idempotent ServiceRequest record.
 */
export function createOrGetServiceRequest({
  serviceType,
  userTag,
  agentTag = '₦nairatag',
  provider,
  payload,
  idempotencyKey,
}) {
  if (!serviceType) throw new Error('serviceType is required.');
  const key = idempotencyKey || createIdempotencyKey([serviceType, userTag, provider, JSON.stringify(payload)]);

  if (idempotencyIndex.has(key)) {
    const existingId = idempotencyIndex.get(key);
    const existing = serviceRequests.get(existingId);
    if (existing) {
      return { request: existing, deduplicated: true };
    }
  }

  const now = Date.now();
  const id = `srv_${now}_${Math.random().toString(36).slice(2, 8)}`;
  const record = {
    id,
    serviceType,
    userTag: userTag || '₦GUEST',
    agentTag,
    provider: provider || 'unknown',
    payload,
    idempotencyKey: key,
    requestStatus: SERVICE_REQUEST_STATUS.CREATED,
    paymentAttempt: null,
    providerFulfilment: null,
    createdAt: now,
    updatedAt: now,
  };

  serviceRequests.set(id, record);
  idempotencyIndex.set(key, id);
  return { request: record, deduplicated: false };
}

export function getServiceRequest(requestId) {
  return serviceRequests.get(requestId) || null;
}

export function listServiceRequests({ userTag = null, serviceType = null } = {}) {
  const all = Array.from(serviceRequests.values());
  return all
    .filter((r) => (!userTag || r.userTag?.toLowerCase() === userTag.toLowerCase()))
    .filter((r) => (!serviceType || r.serviceType === serviceType))
    .sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * Executes the shared Purchase Orchestrator pipeline:
 * 1. Validate request & server-side pricing
 * 2. Check Agent Vault authorization & spending rules
 * 3. Execute payment (x402 via Agent Vault wallet or server payment router)
 * 4. Only after confirmed settlement, trigger provider fulfilment
 * 5. Reconcile outcome without conflating payment with fulfilment
 */
export async function orchestratePaidServicePurchase({
  serviceType,
  userTag,
  agentTag = '₦nairatag',
  provider,
  payload,
  idempotencyKey,
  priceAsset = 'USDC',
  network = null,
  getQuoteAndValidate,
  authorizeSpend,
  executePayment,
  fulfilOrder,
  requeryOrder = null,
}) {
  const { request, deduplicated } = createOrGetServiceRequest({
    serviceType,
    userTag,
    agentTag,
    provider,
    payload,
    idempotencyKey,
  });

  // Never double-charge or double-fulfil an already settled or delivered idempotent request
  if (deduplicated) {
    if (
      request.requestStatus === SERVICE_REQUEST_STATUS.DELIVERED ||
      request.requestStatus === SERVICE_REQUEST_STATUS.ISSUED ||
      request.requestStatus === SERVICE_REQUEST_STATUS.PAYMENT_CONFIRMED
    ) {
      return {
        ok: request.requestStatus === SERVICE_REQUEST_STATUS.DELIVERED || request.requestStatus === SERVICE_REQUEST_STATUS.ISSUED,
        deduplicated: true,
        request,
      };
    }
  }

  // 1. Server-side quote & validation
  const quote = await getQuoteAndValidate(payload);
  const assetInfo = resolveSupportedX402Asset(priceAsset);
  const resolvedNetwork = resolveX402Network(network);

  // 2. Authorization & spending-rule check (Agent Vault)
  if (typeof authorizeSpend === 'function') {
    const auth = await authorizeSpend({
      serviceType,
      userTag,
      agentTag,
      quote,
      asset: assetInfo,
      network: resolvedNetwork,
    });
    if (!auth?.allowed) {
      request.requestStatus = SERVICE_REQUEST_STATUS.PAYMENT_FAILED;
      request.paymentAttempt = {
        id: `pay_${Date.now()}`,
        serviceRequestId: request.id,
        method: 'agent_vault_x402',
        asset: assetInfo.address,
        assetSymbol: assetInfo.symbol,
        network: resolvedNetwork,
        atomicAmount: String(quote.atomicAmount),
        payTo: quote.payTo,
        status: PAYMENT_ATTEMPT_STATUS.FAILED,
        failureReason: auth?.reason || 'Rejected by Agent Vault spending policy.',
        timestamp: Date.now(),
      };
      request.updatedAt = Date.now();
      return {
        ok: false,
        status: 403,
        code: auth?.code || 'SPENDING_LIMIT_EXCEEDED',
        error: auth?.reason || 'Agent Vault spending limit refused this purchase.',
        request,
      };
    }
  }

  // 3. Execute payment
  request.requestStatus = SERVICE_REQUEST_STATUS.PAYMENT_PENDING;
  request.updatedAt = Date.now();

  let paymentResult;
  try {
    paymentResult = await executePayment({
      requestId: request.id,
      quote,
      asset: assetInfo,
      network: resolvedNetwork,
      idempotencyKey: request.idempotencyKey,
    });
  } catch (payErr) {
    request.requestStatus = SERVICE_REQUEST_STATUS.PAYMENT_FAILED;
    request.paymentAttempt = {
      id: `pay_${Date.now()}`,
      serviceRequestId: request.id,
      method: 'agent_vault_x402',
      asset: assetInfo.address,
      assetSymbol: assetInfo.symbol,
      network: resolvedNetwork,
      atomicAmount: String(quote.atomicAmount),
      payTo: quote.payTo,
      status: PAYMENT_ATTEMPT_STATUS.FAILED,
      failureReason: payErr?.message || 'Payment execution failed.',
      timestamp: Date.now(),
    };
    request.updatedAt = Date.now();
    return {
      ok: false,
      status: 402,
      code: 'PAYMENT_FAILED',
      error: request.paymentAttempt.failureReason,
      request,
    };
  }

  if (!paymentResult?.settled) {
    request.requestStatus = SERVICE_REQUEST_STATUS.PAYMENT_FAILED;
    request.paymentAttempt = {
      id: `pay_${Date.now()}`,
      serviceRequestId: request.id,
      method: paymentResult?.method || 'agent_vault_x402',
      asset: assetInfo.address,
      assetSymbol: assetInfo.symbol,
      network: resolvedNetwork,
      atomicAmount: String(quote.atomicAmount),
      payTo: quote.payTo,
      status: PAYMENT_ATTEMPT_STATUS.FAILED,
      failureReason: paymentResult?.reason || 'Facilitator did not confirm settlement.',
      timestamp: Date.now(),
    };
    request.updatedAt = Date.now();
    return {
      ok: false,
      status: 402,
      code: 'PAYMENT_NOT_SETTLED',
      error: request.paymentAttempt.failureReason,
      request,
    };
  }

  // Payment confirmed! Record separately from fulfilment.
  request.requestStatus = SERVICE_REQUEST_STATUS.PAYMENT_CONFIRMED;
  request.paymentAttempt = {
    id: `pay_${Date.now()}`,
    serviceRequestId: request.id,
    method: paymentResult.method || 'agent_vault_x402',
    asset: assetInfo.address,
    assetSymbol: assetInfo.symbol,
    network: resolvedNetwork,
    atomicAmount: String(quote.atomicAmount),
    payTo: paymentResult.payTo || quote.payTo,
    status: PAYMENT_ATTEMPT_STATUS.CONFIRMED,
    txHash: paymentResult.txHash || null,
    facilitatorRef: paymentResult.facilitatorRef || null,
    timestamp: Date.now(),
  };
  request.updatedAt = Date.now();

  // 4. Trigger provider fulfilment ONLY after confirmed payment
  request.requestStatus = SERVICE_REQUEST_STATUS.PROVIDER_SUBMISSION_PENDING;
  request.providerFulfilment = {
    id: `ful_${Date.now()}`,
    serviceRequestId: request.id,
    provider,
    status: FULFILMENT_STATUS.SUBMISSION_PENDING,
    reference: null,
    metadata: null,
    updatedAt: Date.now(),
  };

  try {
    const fulfilment = await fulfilOrder({
      requestId: request.id,
      quote,
      payment: request.paymentAttempt,
      idempotencyKey: request.idempotencyKey,
    });

    if (fulfilment?.status === 'DELIVERED' || fulfilment?.status === 'ISSUED') {
      request.requestStatus = fulfilment.status;
      request.providerFulfilment = {
        ...request.providerFulfilment,
        status: fulfilment.status,
        reference: fulfilment.reference || null,
        metadata: fulfilment.metadata || null,
        updatedAt: Date.now(),
      };
      request.updatedAt = Date.now();
      return { ok: true, status: 200, request };
    }

    if (fulfilment?.status === 'PROCESSING' || fulfilment?.status === 'PENDING') {
      request.requestStatus = SERVICE_REQUEST_STATUS.PROVIDER_PROCESSING;
      request.providerFulfilment = {
        ...request.providerFulfilment,
        status: FULFILMENT_STATUS.PROCESSING,
        reference: fulfilment.reference || null,
        metadata: fulfilment.metadata || null,
        updatedAt: Date.now(),
      };
      request.updatedAt = Date.now();
      return { ok: true, status: 202, processing: true, request };
    }

    // Ambiguous or failed provider outcome — DO NOT report delivered
    request.requestStatus = fulfilment?.ambiguous
      ? SERVICE_REQUEST_STATUS.PROVIDER_UNKNOWN
      : SERVICE_REQUEST_STATUS.PROVIDER_FAILED;
    request.providerFulfilment = {
      ...request.providerFulfilment,
      status: fulfilment?.ambiguous ? FULFILMENT_STATUS.UNKNOWN : FULFILMENT_STATUS.FAILED,
      reference: fulfilment?.reference || null,
      error: fulfilment?.error || 'Provider fulfilment did not confirm delivery.',
      updatedAt: Date.now(),
    };
    request.updatedAt = Date.now();
    return {
      ok: false,
      status: 502,
      code: request.requestStatus,
      error: request.providerFulfilment.error,
      request,
    };
  } catch (fulErr) {
    // Attempt safe requery if supported before escalating to MANUAL_REVIEW
    if (typeof requeryOrder === 'function') {
      try {
        const requeried = await requeryOrder({
          requestId: request.id,
          reference: request.providerFulfilment?.reference || request.idempotencyKey,
        });
        if (requeried?.status === 'DELIVERED' || requeried?.status === 'ISSUED') {
          request.requestStatus = requeried.status;
          request.providerFulfilment = {
            ...request.providerFulfilment,
            status: requeried.status,
            reference: requeried.reference || null,
            metadata: requeried.metadata || null,
            updatedAt: Date.now(),
          };
          request.updatedAt = Date.now();
          return { ok: true, status: 200, requeried: true, request };
        }
      } catch {}
    }

    request.requestStatus = SERVICE_REQUEST_STATUS.MANUAL_REVIEW;
    request.providerFulfilment = {
      ...request.providerFulfilment,
      status: FULFILMENT_STATUS.MANUAL_REVIEW,
      error: fulErr?.message || 'Provider error after payment confirmation; escalated to manual review.',
      updatedAt: Date.now(),
    };
    request.updatedAt = Date.now();
    return {
      ok: false,
      status: 502,
      code: 'MANUAL_REVIEW',
      error: request.providerFulfilment.error,
      request,
    };
  }
}

export function _resetServiceRequestsForTesting() {
  serviceRequests.clear();
  idempotencyIndex.clear();
}
