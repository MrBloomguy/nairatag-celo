/**
 * @file ticketProvider.js
 * @description Provider-neutral TicketProvider contract, live REST adapter, and deterministic MockTicketProvider.
 * Never fabricates real ticket issuance when external credentials are unconfigured.
 */

export function getTicketsConfig() {
  const env = typeof process !== 'undefined' ? process.env : {};
  return {
    provider: env.TICKETS_PROVIDER || 'nairatag_events',
    baseUrl: (env.TICKETS_API_BASE_URL || '').replace(/\/$/, ''),
    apiKey: env.TICKETS_API_KEY || '',
    configured: Boolean(env.TICKETS_API_BASE_URL && env.TICKETS_API_KEY),
  };
}

function requireTicketsConfig() {
  const cfg = getTicketsConfig();
  if (!cfg.configured) {
    const err = new Error(
      'Ticket provider API is not configured on the server. Set TICKETS_API_BASE_URL and TICKETS_API_KEY (or use an authorized Agent Vault website session).'
    );
    err.code = 'TICKETS_PROVIDER_NOT_CONFIGURED';
    err.status = 503;
    throw err;
  }
  return cfg;
}

export class RestTicketProvider {
  constructor(configOverride = null) {
    this.configOverride = configOverride;
  }

  _cfg() {
    return this.configOverride || requireTicketsConfig();
  }

  async _request(path, options = {}) {
    const cfg = this._cfg();
    const res = await fetch(`${cfg.baseUrl}${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
        ...(options.headers || {}),
      },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || data.message || `Ticket provider error (${res.status}).`);
    }
    return data;
  }

  async searchEvents({ query = '', city = '', maxTotalNgn = null } = {}) {
    const params = new URLSearchParams();
    if (query) params.set('q', query);
    if (city) params.set('city', city);
    if (maxTotalNgn != null) params.set('maxPrice', String(maxTotalNgn));
    const data = await this._request(`/events?${params.toString()}`);
    return Array.isArray(data?.events) ? data.events : [];
  }

  async getEvent(eventId) {
    return await this._request(`/events/${encodeURIComponent(eventId)}`);
  }

  async getAvailability(eventId) {
    const data = await this._request(`/events/${encodeURIComponent(eventId)}/availability`);
    return Array.isArray(data?.categories) ? data.categories : [];
  }

  async reserve({ eventId, categoryId, quantity, buyerTag }) {
    return await this._request('/reservations', {
      method: 'POST',
      body: JSON.stringify({ eventId, categoryId, quantity, buyerTag }),
    });
  }

  async purchase({ reservationId, eventId, categoryId, quantity, buyerTag, idempotencyKey }) {
    return await this._request('/bookings', {
      method: 'POST',
      body: JSON.stringify({ reservationId, eventId, categoryId, quantity, buyerTag, idempotencyKey }),
    });
  }

  async getBookingStatus(reference) {
    return await this._request(`/bookings/${encodeURIComponent(reference)}`);
  }
}

/**
 * Deterministic MockTicketProvider for automated unit and integration testing only.
 */
export class MockTicketProvider {
  constructor({ mode = 'issued', events = null } = {}) {
    this.mode = mode;
    this.reservations = new Map();
    this.bookings = new Map();
    this.events = events || [
      {
        id: 'evt_afrobeats_lagos_01',
        title: 'Afrobeats Live in Lagos',
        category: 'concert',
        city: 'Lagos',
        venue: 'Landmark Event Centre, Victoria Island',
        dateIso: '2026-12-05T20:00:00Z',
        categories: [
          { id: 'cat_ga', name: 'General Admission', unitPriceNgn: 15000, feeNgn: 1500, available: 25 },
          { id: 'cat_vip', name: 'VIP Table Pass', unitPriceNgn: 50000, feeNgn: 3000, available: 5 },
        ],
      },
      {
        id: 'evt_celo_conf_02',
        title: 'Celo Builders Summit Lagos',
        category: 'conference',
        city: 'Lagos',
        venue: 'Civic Centre, Lagos',
        dateIso: '2026-12-12T10:00:00Z',
        categories: [
          { id: 'cat_std', name: 'Standard Pass', unitPriceNgn: 8000, feeNgn: 500, available: 40 },
        ],
      },
    ];
  }

  async searchEvents({ query = '', city = '', maxTotalNgn = null } = {}) {
    const q = query.toLowerCase();
    const c = city.toLowerCase();
    return this.events.filter((e) => {
      const matchQ = !q || e.title.toLowerCase().includes(q) || e.category.toLowerCase().includes(q);
      const matchC = !c || e.city.toLowerCase().includes(c);
      const minTotal = Math.min(...e.categories.map((cat) => cat.unitPriceNgn + cat.feeNgn));
      const matchMax = maxTotalNgn == null || minTotal <= Number(maxTotalNgn);
      return matchQ && matchC && matchMax;
    });
  }

  async getEvent(eventId) {
    const ev = this.events.find((e) => e.id === eventId);
    if (!ev) throw new Error(`Event '${eventId}' not found.`);
    return ev;
  }

  async getAvailability(eventId) {
    const ev = await this.getEvent(eventId);
    return ev.categories;
  }

  async reserve({ eventId, categoryId, quantity = 1, buyerTag }) {
    const ev = await this.getEvent(eventId);
    const cat = ev.categories.find((c) => c.id === categoryId);
    if (!cat) throw new Error(`Ticket category '${categoryId}' not found.`);
    if (cat.available < quantity) {
      throw new Error(`Insufficient inventory: only ${cat.available} tickets remaining.`);
    }

    const totalNgn = (cat.unitPriceNgn + cat.feeNgn) * Number(quantity);
    const reservationId = `res_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const expiresAt = this.mode === 'expired_reservation'
      ? Date.now() - 1000
      : Date.now() + 10 * 60 * 1000;

    const record = {
      reservationId,
      eventId,
      eventTitle: ev.title,
      categoryId,
      categoryName: cat.name,
      quantity: Number(quantity),
      unitPriceNgn: cat.unitPriceNgn,
      feeNgn: cat.feeNgn,
      totalNgn,
      buyerTag,
      expiresAt,
      status: 'RESERVED',
    };
    this.reservations.set(reservationId, record);
    return record;
  }

  async purchase({ reservationId, eventId, categoryId, quantity, buyerTag, idempotencyKey }) {
    if (this.mode === 'issuance_failed') {
      return { status: 'FAILED', error: 'Ticket provider rejected issuance.' };
    }
    if (this.mode === 'issuance_delayed') {
      return { status: 'PROCESSING', reference: `bk_${idempotencyKey.slice(2, 10)}` };
    }
    const ev = await this.getEvent(eventId);
    const cat = ev.categories.find((c) => c.id === categoryId);
    if (cat) cat.available = Math.max(0, cat.available - Number(quantity));

    const reference = `tkt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const booking = {
      status: 'ISSUED',
      reference,
      reservationId,
      eventId,
      eventTitle: ev.title,
      categoryName: cat?.name || categoryId,
      quantity: Number(quantity),
      buyerTag,
      qrPayload: `NAIRATAG-TKT:${reference}:${eventId}:${quantity}`,
      issuedAt: Date.now(),
    };
    this.bookings.set(reference, booking);
    return booking;
  }

  async getBookingStatus(reference) {
    return this.bookings.get(reference) || { status: 'PROCESSING', reference };
  }
}
