/**
 * @file agentVaultClient.js
 * @description Server-side Agent Vault integration for:
 * 1. Protected website sign-in & checkout (credential placeholders, zero raw secret exposure).
 * 2. Agent Card spending-rule enforcement & refusal telemetry.
 * 3. x402 `pay_request` execution from the Agent Vault agent wallet.
 *
 * Official references:
 * - https://docs.agentvault.io/
 * - https://usebuy.ai/docs
 */

import { isAddress, getAddress } from 'viem';
import { resolveSupportedX402Asset, resolveX402Network } from './x402V2Service.js';

const SENSITIVE_KEY_PATTERNS = [
  /password/i,
  /passcode/i,
  /card_?number/i,
  /pan/i,
  /cvv/i,
  /cvc/i,
  /private_?key/i,
  /mnemonic/i,
  /secret/i,
];

const PLACEHOLDER_REGEX = /^av_(card|cred|login|token|wallet)_[a-zA-Z0-9_-]+$/;

/**
 * Validates that a credential reference is an Agent Vault placeholder and NOT a raw secret.
 */
export function assertCredentialPlaceholder(tokenRef, label = 'credential') {
  const val = String(tokenRef || '').trim();
  if (!val) {
    throw new Error(`Missing Agent Vault ${label} placeholder.`);
  }
  if (!PLACEHOLDER_REGEX.test(val)) {
    throw new Error(
      `SECURITY_VIOLATION: '${label}' must be an Agent Vault placeholder (av_*), never a raw password or card number.`
    );
  }
  return val;
}

/**
 * Recursively redacts any sensitive keys or raw card/PAN-like numbers from logs and responses.
 */
export function redactSensitiveFields(input) {
  if (input == null || typeof input !== 'object') {
    if (typeof input === 'string' && !PLACEHOLDER_REGEX.test(input)) {
      return input.replace(/\b\d(?:[\s-]?\d){12,18}\b/g, '[REDACTED_PAN]');
    }
    return input;
  }
  if (Array.isArray(input)) {
    return input.map((item) => redactSensitiveFields(item));
  }
  const out = {};
  for (const [key, val] of Object.entries(input)) {
    if (SENSITIVE_KEY_PATTERNS.some((rx) => rx.test(key))) {
      out[key] = typeof val === 'string' && PLACEHOLDER_REGEX.test(val) ? val : '[REDACTED]';
    } else {
      out[key] = redactSensitiveFields(val);
    }
  }
  return out;
}

export function getAgentVaultConfig() {
  const env = typeof process !== 'undefined' ? process.env : {};
  return {
    apiKey: env.AGENT_VAULT_API_KEY || '',
    apiUrl: (env.AGENT_VAULT_API_URL || 'https://api.agentvault.io').replace(/\/$/, ''),
    proxyUrl: env.AGENT_VAULT_PROXY_URL || '',
    walletAddress: env.AGENT_VAULT_WALLET_ADDRESS && isAddress(env.AGENT_VAULT_WALLET_ADDRESS)
      ? getAddress(env.AGENT_VAULT_WALLET_ADDRESS)
      : null,
    cardId: env.AGENT_VAULT_CARD_ID || null,
    configured: Boolean(env.AGENT_VAULT_API_KEY),
  };
}

export function requireAgentVaultConfig() {
  const cfg = getAgentVaultConfig();
  if (!cfg.configured) {
    const err = new Error(
      'Agent Vault is not configured on the server. Set AGENT_VAULT_API_KEY (and AGENT_VAULT_WALLET_ADDRESS / AGENT_VAULT_CARD_ID) in server environment variables.'
    );
    err.code = 'AGENT_VAULT_NOT_CONFIGURED';
    err.status = 503;
    throw err;
  }
  return cfg;
}

/**
 * Evaluates Agent Vault spending rules against the configured Agent Card / API.
 * Never silently overrides an Agent Vault refusal.
 */
export async function checkAgentVaultSpendingRule({
  amountUsd,
  merchantDomain = null,
  cardId = null,
  adapter = null,
}) {
  const numericUsd = Number(amountUsd);
  if (!Number.isFinite(numericUsd) || numericUsd <= 0) {
    return { allowed: false, code: 'INVALID_AMOUNT', reason: 'Amount must be positive.' };
  }

  if (adapter && typeof adapter.checkSpendingRule === 'function') {
    return await adapter.checkSpendingRule({ amountUsd: numericUsd, merchantDomain, cardId });
  }

  const cfg = requireAgentVaultConfig();
  const targetCardId = cardId || cfg.cardId;
  const res = await fetch(`${cfg.apiUrl}/v1/cards/${encodeURIComponent(targetCardId || 'default')}/authorize`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({
      amountUsd: numericUsd,
      merchantDomain,
    }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.allowed === false) {
    return {
      allowed: false,
      code: data.code || 'AGENT_VAULT_SPEND_LIMIT_EXCEEDED',
      reason: data.reason || data.error || `Agent Vault refused transaction ($${numericUsd.toFixed(2)}).`,
      requiresHumanApproval: Boolean(data.requiresHumanApproval),
      activityId: data.activityId || null,
      rule: redactSensitiveFields(data.rule || null),
    };
  }

  return {
    allowed: true,
    requiresHumanApproval: Boolean(data.requiresHumanApproval),
    activityId: data.activityId || null,
    rule: redactSensitiveFields(data.rule || null),
  };
}

/**
 * Executes a protected website sign-in or checkout session through Agent Vault's proxy/MCP/Playwright layer.
 * The agent only passes placeholder references (e.g. `av_cred_*`); raw passwords/cards never enter this process.
 */
export async function executeAgentVaultWebsiteSession({
  siteUrl,
  credentialPlaceholder,
  cardPlaceholder = null,
  action = 'sign_in',
  checkoutAmountUsd = null,
  adapter = null,
}) {
  if (!siteUrl || !/^https?:\/\//i.test(siteUrl)) {
    throw new Error('Valid https:// siteUrl is required for Agent Vault session.');
  }
  const credRef = assertCredentialPlaceholder(credentialPlaceholder, 'credentialPlaceholder');
  const cardRef = cardPlaceholder ? assertCredentialPlaceholder(cardPlaceholder, 'cardPlaceholder') : null;

  if (adapter && typeof adapter.runWebsiteSession === 'function') {
    const out = await adapter.runWebsiteSession({
      siteUrl,
      credentialPlaceholder: credRef,
      cardPlaceholder: cardRef,
      action,
      checkoutAmountUsd,
    });
    return redactSensitiveFields(out);
  }

  const cfg = requireAgentVaultConfig();
  const res = await fetch(`${cfg.apiUrl}/v1/sessions/execute`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({
      siteUrl,
      action,
      placeholders: {
        credential: credRef,
        card: cardRef,
      },
      checkoutAmountUsd,
    }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || data.message || `Agent Vault website session failed (${res.status}).`);
    err.code = data.code || 'AGENT_VAULT_SESSION_FAILED';
    err.requiresHumanHandoff = Boolean(data.requiresHumanHandoff || data.mfaRequired || data.captchaRequired);
    throw err;
  }

  return redactSensitiveFields({
    ok: true,
    sessionId: data.sessionId || null,
    siteUrl,
    action,
    signedIn: Boolean(data.signedIn ?? true),
    requiresHumanHandoff: Boolean(data.requiresHumanHandoff),
    handoffReason: data.handoffReason || null,
    placeholdersUsed: [credRef, ...(cardRef ? [cardRef] : [])],
    activityId: data.activityId || null,
  });
}

/**
 * Executes an x402 paid HTTP request from the Agent Vault agent wallet via `pay_request`.
 * Enforces strict maxAmount and supported Celo asset allowlist.
 */
export async function executeAgentVaultPayRequest({
  url,
  method = 'GET',
  headers = {},
  body = null,
  maxAmountAtomic,
  asset = 'USDC',
  network = null,
  adapter = null,
}) {
  if (!url || !/^https?:\/\//i.test(url)) {
    throw new Error('Valid target URL is required for pay_request.');
  }
  const assetInfo = resolveSupportedX402Asset(asset);
  const resolvedNetwork = resolveX402Network(network);
  const maxAtomic = BigInt(maxAmountAtomic || 0);
  if (maxAtomic <= 0n) {
    throw new Error('Strict positive maxAmountAtomic is required for pay_request.');
  }

  if (adapter && typeof adapter.payRequest === 'function') {
    const out = await adapter.payRequest({
      url,
      method,
      headers,
      body,
      maxAmountAtomic: maxAtomic.toString(),
      asset: assetInfo.address,
      assetSymbol: assetInfo.symbol,
      network: resolvedNetwork,
    });
    return redactSensitiveFields(out);
  }

  const cfg = requireAgentVaultConfig();
  const res = await fetch(`${cfg.apiUrl}/v1/wallet/pay_request`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({
      walletAddress: cfg.walletAddress,
      url,
      method,
      headers,
      body,
      network: resolvedNetwork,
      asset: assetInfo.address,
      maxAmount: maxAtomic.toString(),
    }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.allowed === false) {
    const err = new Error(data.error || data.reason || `Agent Vault pay_request refused or failed (${res.status}).`);
    err.code = data.code || (res.status === 403 ? 'AGENT_VAULT_SPEND_LIMIT_EXCEEDED' : 'AGENT_VAULT_PAY_REQUEST_FAILED');
    err.status = res.status;
    err.activityId = data.activityId || null;
    throw err;
  }

  return redactSensitiveFields({
    settled: Boolean(data.txHash || data.settled),
    txHash: data.txHash || null,
    payer: data.payer || cfg.walletAddress,
    network: data.network || resolvedNetwork,
    asset: assetInfo.address,
    assetSymbol: assetInfo.symbol,
    amountAtomic: String(data.amountAtomic || maxAtomic.toString()),
    responseStatus: data.responseStatus || 200,
    responseBody: data.responseBody || data.data || null,
    activityId: data.activityId || null,
  });
}
