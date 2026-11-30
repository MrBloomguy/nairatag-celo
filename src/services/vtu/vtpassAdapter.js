/**
 * @file vtpassAdapter.js
 * @description Official VTpass REST API adapter (Sandbox & Production) + deterministic MockVTUProvider for tests.
 * Reference: https://vtpass.com/documentation/
 *
 * Server-side only: VTPASS_API_KEY, VTPASS_PUBLIC_KEY, VTPASS_SECRET_KEY never leave the server.
 */

export const SUPPORTED_VTU_NETWORKS = {
  mtn: { id: 'mtn', name: 'MTN', airtimeServiceId: 'mtn', dataServiceId: 'mtn-data' },
  airtel: { id: 'airtel', name: 'Airtel', airtimeServiceId: 'airtel', dataServiceId: 'airtel-data' },
  glo: { id: 'glo', name: 'Glo', airtimeServiceId: 'glo', dataServiceId: 'glo-data' },
  '9mobile': { id: '9mobile', name: '9mobile', airtimeServiceId: 'etisalat', dataServiceId: 'etisalat-data' },
  etisalat: { id: '9mobile', name: '9mobile', airtimeServiceId: 'etisalat', dataServiceId: 'etisalat-data' },
};

/**
 * Normalizes and validates Nigerian phone numbers to 11-digit local format (070/080/081/090/091...).
 */
export function normalizeNigerianPhone(rawPhone) {
  const digits = String(rawPhone || '').replace(/[\s\-()+]/g, '');
  let local = digits;
  if (digits.startsWith('234') && digits.length === 13) {
    local = `0${digits.slice(3)}`;
  }
  if (!/^0[789][01]\d{8}$/.test(local)) {
    throw new Error(`Invalid Nigerian phone number '${rawPhone}'. Expected 11 digits (e.g. 08031234567).`);
  }
  return local;
}

export function resolveVtuNetwork(networkInput) {
  const key = String(networkInput || '').trim().toLowerCase();
  const net = SUPPORTED_VTU_NETWORKS[key];
  if (!net) {
    throw new Error(`Unsupported VTU network '${networkInput}'. Supported: MTN, Airtel, Glo, 9mobile.`);
  }
  return net;
}

/**
 * Generates a VTpass-compliant request_id: YYYYMMDDHHII (Africa/Lagos UTC+1) + unique suffix.
 */
export function generateVtpassRequestId(suffix = '') {
  const lagosMs = Date.now() + 3600 * 1000;
  const d = new Date(lagosMs);
  const pad = (n) => String(n).padStart(2, '0');
  const prefix = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
  const tail = suffix ? String(suffix).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) : Math.random().toString(36).slice(2, 10);
  return `${prefix}${tail}`;
}

export function getVtpassConfig() {
  const env = typeof process !== 'undefined' ? process.env : {};
  const baseUrl = (env.VTPASS_BASE_URL || 'https://sandbox.vtpass.com/api').replace(/\/$/, '');
  return {
    baseUrl,
    apiKey: env.VTPASS_API_KEY || '',
    publicKey: env.VTPASS_PUBLIC_KEY || '',
    secretKey: env.VTPASS_SECRET_KEY || '',
    isSandbox: baseUrl.includes('sandbox'),
    configured: Boolean(env.VTPASS_API_KEY && env.VTPASS_SECRET_KEY),
  };
}

function requireVtpassConfig() {
  const cfg = getVtpassConfig();
  if (!cfg.configured) {
    const err = new Error(
      'VTpass credentials are not configured on the server. Set VTPASS_API_KEY, VTPASS_PUBLIC_KEY, and VTPASS_SECRET_KEY.'
    );
    err.code = 'VTPASS_NOT_CONFIGURED';
    err.status = 503;
    throw err;
  }
  return cfg;
}

export class VtpassProvider {
  constructor(configOverride = null) {
    this.configOverride = configOverride;
  }

  _cfg() {
    return this.configOverride || requireVtpassConfig();
  }

  async getServices() {
    return Object.values(SUPPORTED_VTU_NETWORKS).filter((v, idx, arr) => arr.findIndex((x) => x.id === v.id) === idx);
  }

  async getProducts({ network, type = 'data' }) {
    const net = resolveVtuNetwork(network);
    if (type === 'airtime') {
      return [
        { variation_code: 'airtime-custom', name: `${net.name} Airtime`, variation_amount: null, serviceID: net.airtimeServiceId },
      ];
    }
    const cfg = this._cfg();
    const res = await fetch(`${cfg.baseUrl}/service-variations?serviceID=${encodeURIComponent(net.dataServiceId)}`, {
      headers: {
        'api-key': cfg.apiKey,
        'public-key': cfg.publicKey,
        Accept: 'application/json',
      },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.response_description === '011') {
      throw new Error(data.response_description || `VTpass variations lookup failed (${res.status}).`);
    }
    const variations = data?.content?.varations || data?.content?.variations || [];
    return variations.map((v) => ({
      variation_code: v.variation_code,
      name: v.name,
      variation_amount: Number(v.variation_amount || 0),
      serviceID: net.dataServiceId,
    }));
  }

  async validateRecipient({ phone, network }) {
    const normalizedPhone = normalizeNigerianPhone(phone);
    const net = resolveVtuNetwork(network);
    return { valid: true, phone: normalizedPhone, network: net };
  }

  async purchase({ requestId, serviceID, phone, amountNgn, variationCode = null }) {
    const cfg = this._cfg();
    const normalizedPhone = normalizeNigerianPhone(phone);
    const body = {
      request_id: requestId || generateVtpassRequestId(),
      serviceID,
      phone: normalizedPhone,
    };
    if (variationCode) {
      body.variation_code = variationCode;
      body.billersCode = normalizedPhone;
    }
    if (amountNgn != null) {
      body.amount = Number(amountNgn);
    }

    const res = await fetch(`${cfg.baseUrl}/pay`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'api-key': cfg.apiKey,
        'secret-key': cfg.secretKey,
      },
      body: JSON.stringify(body),
    });

    const data = await res.json().catch(() => ({}));
    const tx = data?.content?.transactions || {};
    const code = String(data?.code || '');

    if (code === '000' && tx.status === 'delivered') {
      return {
        status: 'DELIVERED',
        reference: data.requestId || body.request_id,
        transactionId: tx.transactionId || null,
        amountNgn: Number(tx.amount || amountNgn || 0),
        metadata: data,
      };
    }

    if (code === '099' || tx.status === 'pending' || tx.status === 'initiated') {
      return {
        status: 'PROCESSING',
        reference: data.requestId || body.request_id,
        transactionId: tx.transactionId || null,
        ambiguous: true,
        metadata: data,
      };
    }

    return {
      status: 'FAILED',
      reference: data.requestId || body.request_id,
      error: data?.response_description || `VTpass purchase failed (code: ${code || res.status}).`,
      metadata: data,
    };
  }

  async getTransactionStatus(reference) {
    const cfg = this._cfg();
    const res = await fetch(`${cfg.baseUrl}/requery`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'api-key': cfg.apiKey,
        'secret-key': cfg.secretKey,
      },
      body: JSON.stringify({ request_id: reference }),
    });
    const data = await res.json().catch(() => ({}));
    const tx = data?.content?.transactions || {};
    const code = String(data?.code || '');

    if (code === '000' && tx.status === 'delivered') {
      return { status: 'DELIVERED', reference, transactionId: tx.transactionId || null, metadata: data };
    }
    if (code === '099' || tx.status === 'pending' || tx.status === 'initiated') {
      return { status: 'PROCESSING', reference, transactionId: tx.transactionId || null, metadata: data };
    }
    return {
      status: 'FAILED',
      reference,
      error: data?.response_description || `VTpass requery status: ${tx.status || code}`,
      metadata: data,
    };
  }
}

/**
 * Deterministic MockVTUProvider for automated unit/integration tests only.
 */
export class MockVTUProvider {
  constructor({ mode = 'delivered' } = {}) {
    this.mode = mode;
    this.calls = [];
    this.orders = new Map();
  }

  async getServices() {
    return Object.values(SUPPORTED_VTU_NETWORKS).filter((v, idx, arr) => arr.findIndex((x) => x.id === v.id) === idx);
  }

  async getProducts({ network, type = 'data' }) {
    const net = resolveVtuNetwork(network);
    if (type === 'airtime') {
      return [{ variation_code: 'airtime-custom', name: `${net.name} Airtime`, variation_amount: null, serviceID: net.airtimeServiceId }];
    }
    return [
      { variation_code: `${net.id}-500mb`, name: `${net.name} 500MB 30 Days`, variation_amount: 500, serviceID: net.dataServiceId },
      { variation_code: `${net.id}-1gb`, name: `${net.name} 1.5GB 30 Days`, variation_amount: 1000, serviceID: net.dataServiceId },
    ];
  }

  async validateRecipient({ phone, network }) {
    return { valid: true, phone: normalizeNigerianPhone(phone), network: resolveVtuNetwork(network) };
  }

  async purchase(input) {
    this.calls.push({ method: 'purchase', input });
    if (this.mode === 'timeout') {
      throw new Error('VTpass gateway timeout');
    }
    if (this.mode === 'processing') {
      this.orders.set(input.requestId, { status: 'PROCESSING', input });
      return { status: 'PROCESSING', reference: input.requestId, transactionId: `mock_tx_${input.requestId}` };
    }
    if (this.mode === 'failed') {
      return { status: 'FAILED', reference: input.requestId, error: 'VTpass insufficient balance or rejected.' };
    }
    const res = {
      status: 'DELIVERED',
      reference: input.requestId,
      transactionId: `vtpass_${input.requestId}`,
      amountNgn: input.amountNgn,
      metadata: { phone: input.phone, serviceID: input.serviceID },
    };
    this.orders.set(input.requestId, res);
    return res;
  }

  async getTransactionStatus(reference) {
    this.calls.push({ method: 'getTransactionStatus', reference });
    if (this.mode === 'timeout_then_delivered') {
      return { status: 'DELIVERED', reference, transactionId: `vtpass_${reference}` };
    }
    return this.orders.get(reference) || { status: 'PROCESSING', reference };
  }
}
