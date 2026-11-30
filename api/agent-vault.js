/**
 * @file api/agent-vault.js
 * @description Server-side API route for Agent Vault status, spending-rule authorization,
 * protected website sign-in, and x402 `pay_request` execution.
 * Keeps AGENT_VAULT_API_KEY strictly server-side and redacts sensitive fields.
 */

import {
  getAgentVaultConfig,
  checkAgentVaultSpendingRule,
  executeAgentVaultWebsiteSession,
  executeAgentVaultPayRequest,
  redactSensitiveFields,
} from '../src/services/agentVaultClient.js';
import { executeBuyPaidCall } from '../src/services/buyService.js';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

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

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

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
