/**
 * @file vtuService.js
 * @description AgentVTU domain service: airtime, data bundles, and business reward campaigns.
 * Shares payment, authorization, and state-machine guarantees via paidServiceOrchestrator.js.
 */

import {
  VtpassProvider,
  normalizeNigerianPhone,
  resolveVtuNetwork,
  generateVtpassRequestId,
} from './vtpassAdapter.js';
import {
  orchestratePaidServicePurchase,
  createIdempotencyKey,
} from '../paidServiceOrchestrator.js';
import { checkAgentVaultSpendingRule } from '../agentVaultClient.js';
import { toX402AtomicAmount, resolveSupportedX402Asset } from '../x402V2Service.js';
import { OFFICIAL_AGENT_WALLET } from '../../config/celo.js';

const DEFAULT_NGN_PER_USD = 1500;

/**
 * Converts an NGN VTU amount to USD equivalent and target x402 asset atomic amount.
 * Never invents rates; uses explicit rate parameter or server env override.
 */
export function calculateVtuQuote({ amountNgn, asset = 'USDC', ngnPerUsd = DEFAULT_NGN_PER_USD }) {
  const naira = Number(amountNgn);
  if (!Number.isFinite(naira) || naira < 50) {
    throw new Error('VTU purchase amount must be at least ₦50.');
  }
  const assetInfo = resolveSupportedX402Asset(asset);
  if (assetInfo.symbol === 'cNGN') {
    return {
      amountNgn: naira,
      amountUsd: Number((naira / ngnPerUsd).toFixed(4)),
      humanAmount: naira.toFixed(2),
      atomicAmount: toX402AtomicAmount(naira.toFixed(2), assetInfo.decimals),
      asset: assetInfo.symbol,
      payTo: OFFICIAL_AGENT_WALLET,
    };
  }
  const usd = Math.max(0.01, Number((naira / ngnPerUsd).toFixed(4)));
  return {
    amountNgn: naira,
    amountUsd: usd,
    humanAmount: usd.toFixed(4),
    atomicAmount: toX402AtomicAmount(usd.toFixed(4), assetInfo.decimals),
    asset: assetInfo.symbol,
    payTo: OFFICIAL_AGENT_WALLET,
  };
}

/**
 * Executes an airtime or data purchase through the shared Purchase Orchestrator.
 */
export async function purchaseVtu({
  type = 'airtime', // 'airtime' | 'data'
  network,
  phone,
  amountNgn = null,
  variationCode = null,
  userTag = '₦GUEST',
  agentTag = '₦nairatag',
  asset = 'USDC',
  idempotencyKey = null,
  provider = new VtpassProvider(),
  vaultAdapter = null,
  executePayment,
}) {
  const validated = await provider.validateRecipient({ phone, network });
  const serviceID = type === 'data' ? validated.network.dataServiceId : validated.network.airtimeServiceId;
  let finalNgn = amountNgn != null ? Number(amountNgn) : null;

  if (type === 'data') {
    if (!variationCode) throw new Error('variationCode is required for data bundle purchases.');
    const products = await provider.getProducts({ network: validated.network.id, type: 'data' });
    const match = products.find((p) => p.variation_code === variationCode);
    if (!match) {
      throw new Error(`Data plan '${variationCode}' is not available on ${validated.network.name}.`);
    }
    finalNgn = Number(match.variation_amount);
  }

  const quote = calculateVtuQuote({ amountNgn: finalNgn, asset });
  const requestId = generateVtpassRequestId(userTag);
  const key = idempotencyKey || createIdempotencyKey(['vtu', type, serviceID, validated.phone, finalNgn, variationCode || '', userTag]);

  return await orchestratePaidServicePurchase({
    serviceType: `vtu.${type}`,
    userTag,
    agentTag,
    provider: 'vtpass',
    payload: {
      type,
      network: validated.network.id,
      serviceID,
      phone: validated.phone,
      amountNgn: finalNgn,
      variationCode,
      vtpassRequestId: requestId,
    },
    idempotencyKey: key,
    priceAsset: asset,
    getQuoteAndValidate: async () => quote,
    authorizeSpend: async ({ quote: q }) =>
      checkAgentVaultSpendingRule({
        amountUsd: q.amountUsd,
        merchantDomain: 'vtpass.com',
        adapter: vaultAdapter,
      }),
    executePayment,
    fulfilOrder: async () =>
      provider.purchase({
        requestId,
        serviceID,
        phone: validated.phone,
        amountNgn: finalNgn,
        variationCode,
      }),
    requeryOrder: async ({ reference }) => provider.getTransactionStatus(reference),
  });
}

/**
 * Executes a controlled business VTU reward campaign within an authorized budget.
 */
export async function executeVtuCampaign({
  businessTag,
  budgetNgn,
  recipients = [],
  asset = 'USDC',
  provider = new VtpassProvider(),
  vaultAdapter = null,
  executePayment,
}) {
  if (!businessTag) throw new Error('businessTag is required for VTU campaign.');
  if (!Array.isArray(recipients) || recipients.length === 0) {
    throw new Error('At least one recipient is required.');
  }

  const totalNgn = recipients.reduce((acc, r) => acc + Number(r.amountNgn || 0), 0);
  if (totalNgn > Number(budgetNgn || 0)) {
    throw new Error(`Campaign total (₦${totalNgn}) exceeds authorized budget (₦${budgetNgn}).`);
  }

  const deliveries = [];
  for (const r of recipients) {
    const normalized = normalizeNigerianPhone(r.phone);
    const net = resolveVtuNetwork(r.network);
    const result = await purchaseVtu({
      type: r.type || 'airtime',
      network: net.id,
      phone: normalized,
      amountNgn: Number(r.amountNgn),
      variationCode: r.variationCode || null,
      userTag: businessTag,
      asset,
      provider,
      vaultAdapter,
      executePayment,
    });
    deliveries.push({ phone: normalized, network: net.name, amountNgn: Number(r.amountNgn), result });
  }

  return {
    ok: deliveries.every((d) => d.result.ok),
    businessTag,
    budgetNgn: Number(budgetNgn),
    totalRequestedNgn: totalNgn,
    deliveredCount: deliveries.filter((d) => d.result.ok).length,
    totalCount: deliveries.length,
    deliveries,
  };
}
