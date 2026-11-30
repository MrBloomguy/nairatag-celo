/**
 * @file buyService.js
 * @description Bonus integration for `usebuy.ai` paid agent services via Agent Vault `pay_request`
 * on Celo Mainnet (USDC / USDT / USAT).
 *
 * Official docs: https://usebuy.ai/docs
 */

import { executeAgentVaultPayRequest } from './agentVaultClient.js';
import { toX402AtomicAmount, resolveSupportedX402Asset, X402_V2_NETWORKS } from './x402V2Service.js';

export const BUY_API_BASE = 'https://usebuy.ai';

/**
 * Fetches available services from the live usebuy.ai catalog (never fabricates routes).
 */
export async function discoverBuyServices({ fetchImpl = globalThis.fetch } = {}) {
  const res = await fetchImpl(`${BUY_API_BASE}/api/services`, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    throw new Error(`Unable to fetch usebuy.ai catalog (${res.status}).`);
  }
  const data = await res.json();
  return Array.isArray(data?.services) ? data.services : (Array.isArray(data) ? data : []);
}

/**
 * Executes a single bounded paid call to a usebuy.ai route using Agent Vault's `pay_request`.
 * Captures settlement txHash and service response for hackathon evidence.
 */
export async function executeBuyPaidCall({
  routeUrl,
  method = 'POST',
  payload = {},
  maxHumanAmount = '0.05',
  asset = 'USDC',
  adapter = null,
}) {
  if (!routeUrl || !routeUrl.startsWith('https://')) {
    throw new Error('Valid https:// usebuy.ai routeUrl is required.');
  }
  const assetInfo = resolveSupportedX402Asset(asset);
  if (!['USDC', 'USDT', 'USAT'].includes(assetInfo.symbol)) {
    throw new Error(`usebuy.ai routes support USDC, USDT, or USAT on Celo Mainnet (got ${assetInfo.symbol}).`);
  }

  const maxAmountAtomic = toX402AtomicAmount(maxHumanAmount, assetInfo.decimals);
  const result = await executeAgentVaultPayRequest({
    url: routeUrl,
    method,
    body: payload,
    maxAmountAtomic,
    asset: assetInfo.symbol,
    network: X402_V2_NETWORKS.MAINNET,
    adapter,
  });

  return {
    ok: Boolean(result.settled),
    provider: 'usebuy.ai',
    routeUrl,
    asset: assetInfo.symbol,
    maxAmountAtomic,
    txHash: result.txHash,
    payer: result.payer,
    activityId: result.activityId,
    serviceResult: result.responseBody,
    timestamp: Date.now(),
  };
}
