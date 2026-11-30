import React, { useState, useEffect } from 'react';
import {
  Phone,
  Ticket,
  ShieldCheck,
  ShieldAlert,
  Lock,
  ExternalLink,
  RefreshCw,
  Zap,
  CheckCircle2,
  AlertCircle,
} from 'lucide-react';

/**
 * Unified UI Panel for AgentVTU, AgentTickets, Agent Vault Website Sign-In,
 * Spending Rules Refusal Demo, and usebuy.ai `pay_request` on Celo x402 v2.
 */
export default function AgentServicesX402Panel({ userTag = '₦NAIRATAG' }) {
  const [subTab, setSubTab] = useState('vtu'); // 'vtu' | 'tickets' | 'vault'
  const [vaultStatus, setVaultStatus] = useState(null);
  const [loading, setLoading] = useState(false);
  const [statusMsg, setStatusMsg] = useState(null);

  // VTU state
  const [vtuNetwork, setVtuNetwork] = useState('mtn');
  const [vtuPhone, setVtuPhone] = useState('08031234567');
  const [vtuAmount, setVtuAmount] = useState('500');
  const [vtuAsset, setVtuAsset] = useState('USDC');

  // Tickets state
  const [ticketCity, setTicketCity] = useState('Lagos');
  const [ticketBudget, setTicketBudget] = useState('40000');
  const [events, setEvents] = useState([]);

  // Agent Vault state
  const [siteUrl, setSiteUrl] = useState('https://www.eventbrite.com');
  const [credPlaceholder, setCredPlaceholder] = useState('av_cred_demo_login');
  const [ruleTestAmountUsd, setRuleTestAmountUsd] = useState('5.00');
  const [buyRouteUrl, setBuyRouteUrl] = useState('https://usebuy.ai/api/demo');
  const [buyMaxUsd, setBuyMaxUsd] = useState('0.05');

  useEffect(() => {
    fetch('/api/agent-vault')
      .then((r) => r.json())
      .then((d) => setVaultStatus(d))
      .catch(() => {});
  }, []);

  const runAction = async (fn) => {
    setLoading(true);
    setStatusMsg(null);
    try {
      await fn();
    } catch (err) {
      setStatusMsg({ type: 'error', text: err?.message || 'Operation failed.' });
    } finally {
      setLoading(false);
    }
  };

  const handleVtuSubmit = () =>
    runAction(async () => {
      const res = await fetch('/api/vtu', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'airtime',
          network: vtuNetwork,
          phone: vtuPhone,
          amountNgn: Number(vtuAmount),
          userTag,
          asset: vtuAsset,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 402) {
        const reqInfo = data?.accepts?.[0];
        setStatusMsg({
          type: 'info',
          text: `HTTP 402 x402 v2 Challenge issued: ${reqInfo?.amount} atomic units (${vtuAsset}) to ${reqInfo?.payTo}. Pay via Agent Vault wallet (PAYMENT-SIGNATURE) to trigger VTpass fulfilment.`,
        });
        return;
      }
      if (!res.ok) throw new Error(data.error || `VTU request returned ${res.status}`);
      setStatusMsg({ type: 'success', text: `VTU status: ${data?.request?.requestStatus || 'OK'}` });
    });

  const handleTicketSearch = () =>
    runAction(async () => {
      const res = await fetch(`/api/tickets?action=search&city=${encodeURIComponent(ticketCity)}&maxTotalNgn=${encodeURIComponent(ticketBudget)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Ticket search returned ${res.status}`);
      setEvents(data.events || []);
      setStatusMsg({ type: 'success', text: `Found ${(data.events || []).length} event(s).` });
    });

  const handleVaultPost = (payload, label) =>
    runAction(async () => {
      const res = await fetch('/api/agent-vault', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(`${label}: ${data.error || data.reason || `HTTP ${res.status}`}`);
      }
      setStatusMsg({
        type: 'success',
        text: `${label} succeeded${data.txHash ? ` (tx: ${data.txHash})` : ''}${data.activityId ? ` · activity: ${data.activityId}` : ''}`,
      });
    });

  return (
    <div style={{ border: '1px solid var(--border, rgba(148,163,184,0.22))', borderRadius: '14px', padding: '14px', marginBottom: '16px', background: 'rgba(15, 23, 42, 0.03)' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '12px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <Zap size={16} color="#10B981" />
          <strong style={{ fontSize: '14px' }}>AgentVTU + AgentTickets · Agent Vault & Celo x402 v2</strong>
        </div>
        <span style={{ fontSize: '11px', padding: '3px 8px', borderRadius: '999px', background: vaultStatus?.configured ? 'rgba(16,185,129,0.12)' : 'rgba(245,158,11,0.14)', color: vaultStatus?.configured ? '#059669' : '#B45309', fontWeight: 700 }}>
          {vaultStatus?.configured ? `Agent Vault Ready (${vaultStatus.walletAddress?.slice(0, 6)}...${vaultStatus.walletAddress?.slice(-4)})` : 'Agent Vault Env Setup Required'}
        </span>
      </div>

      <div style={{ display: 'flex', gap: '6px', marginBottom: '12px', flexWrap: 'wrap' }}>
        {[
          { id: 'vtu', label: 'AgentVTU (VTpass)', icon: Phone },
          { id: 'tickets', label: 'AgentTickets', icon: Ticket },
          { id: 'vault', label: 'Agent Vault & Buy', icon: Lock },
        ].map((tab) => {
          const Icon = tab.icon;
          const active = subTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => { setSubTab(tab.id); setStatusMsg(null); }}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                padding: '6px 12px',
                borderRadius: '8px',
                fontSize: '12px',
                fontWeight: 700,
                cursor: 'pointer',
                border: active ? '1.5px solid #10B981' : '1px solid rgba(148,163,184,0.28)',
                background: active ? 'rgba(16,185,129,0.12)' : 'transparent',
                color: active ? '#059669' : 'inherit',
              }}
            >
              <Icon size={13} /> {tab.label}
            </button>
          );
        })}
      </div>

      {subTab === 'vtu' && (
        <div style={{ display: 'grid', gap: '8px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '8px' }}>
            <select value={vtuNetwork} onChange={(e) => setVtuNetwork(e.target.value)} className="token-amount-field" style={{ padding: '8px', fontSize: '12.5px' }}>
              <option value="mtn">MTN</option>
              <option value="airtel">Airtel</option>
              <option value="glo">Glo</option>
              <option value="9mobile">9mobile</option>
            </select>
            <input value={vtuPhone} onChange={(e) => setVtuPhone(e.target.value)} placeholder="08031234567" className="token-amount-field" style={{ padding: '8px', fontSize: '12.5px' }} />
            <input value={vtuAmount} onChange={(e) => setVtuAmount(e.target.value)} placeholder="Amount (NGN)" type="number" min="50" className="token-amount-field" style={{ padding: '8px', fontSize: '12.5px' }} />
            <select value={vtuAsset} onChange={(e) => setVtuAsset(e.target.value)} className="token-amount-field" style={{ padding: '8px', fontSize: '12.5px' }}>
              <option value="USDC">USDC (EIP-3009)</option>
              <option value="USDT">USDT (EIP-3009)</option>
              <option value="USAT">USAT (EIP-3009)</option>
              <option value="cNGN">cNGN (Permit2)</option>
            </select>
          </div>
          <button type="button" className="btn-action-primary" disabled={loading} onClick={handleVtuSubmit} style={{ padding: '9px 14px', fontSize: '12.5px' }}>
            {loading ? 'Processing…' : 'Request x402 Quote & Purchase Airtime'}
          </button>
        </div>
      )}

      {subTab === 'tickets' && (
        <div style={{ display: 'grid', gap: '8px' }}>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <input value={ticketCity} onChange={(e) => setTicketCity(e.target.value)} placeholder="City (e.g. Lagos)" className="token-amount-field" style={{ flex: 1, padding: '8px', fontSize: '12.5px' }} />
            <input value={ticketBudget} onChange={(e) => setTicketBudget(e.target.value)} placeholder="Max Budget (NGN)" type="number" className="token-amount-field" style={{ flex: 1, padding: '8px', fontSize: '12.5px' }} />
            <button type="button" className="btn-action-primary" disabled={loading} onClick={handleTicketSearch} style={{ padding: '8px 14px', fontSize: '12.5px' }}>
              Search Events
            </button>
          </div>
          {events.length > 0 && (
            <div style={{ fontSize: '12px', display: 'grid', gap: '6px' }}>
              {events.map((ev) => (
                <div key={ev.id} style={{ padding: '8px', borderRadius: '8px', border: '1px solid rgba(148,163,184,0.2)' }}>
                  <strong>{ev.title}</strong> · {ev.venue}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {subTab === 'vault' && (
        <div style={{ display: 'grid', gap: '10px', fontSize: '12px' }}>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            <input value={siteUrl} onChange={(e) => setSiteUrl(e.target.value)} placeholder="https://..." className="token-amount-field" style={{ flex: 2, padding: '7px', fontSize: '12px' }} />
            <input value={credPlaceholder} onChange={(e) => setCredPlaceholder(e.target.value)} placeholder="av_cred_..." className="token-amount-field" style={{ flex: 1, padding: '7px', fontSize: '12px' }} />
            <button type="button" className="quick-chip-btn" disabled={loading} onClick={() => handleVaultPost({ action: 'website_signin', siteUrl, credentialPlaceholder: credPlaceholder }, 'Protected Sign-In')}>
              Sign In via Agent Vault
            </button>
          </div>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            <input value={ruleTestAmountUsd} onChange={(e) => setRuleTestAmountUsd(e.target.value)} placeholder="USD amount" className="token-amount-field" style={{ flex: 1, padding: '7px', fontSize: '12px' }} />
            <button type="button" className="quick-chip-btn" disabled={loading} onClick={() => handleVaultPost({ action: 'check_rule', amountUsd: Number(ruleTestAmountUsd) }, 'Spending Rule Check')}>
              Test Spending Rule
            </button>
          </div>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            <input value={buyRouteUrl} onChange={(e) => setBuyRouteUrl(e.target.value)} placeholder="https://usebuy.ai/..." className="token-amount-field" style={{ flex: 2, padding: '7px', fontSize: '12px' }} />
            <input value={buyMaxUsd} onChange={(e) => setBuyMaxUsd(e.target.value)} placeholder="Max USDC" className="token-amount-field" style={{ flex: 1, padding: '7px', fontSize: '12px' }} />
            <button type="button" className="quick-chip-btn" disabled={loading} onClick={() => handleVaultPost({ action: 'buy_call', routeUrl: buyRouteUrl, maxHumanAmount: buyMaxUsd, asset: 'USDC' }, 'Buy pay_request')}>
              Execute Buy Call
            </button>
          </div>
        </div>
      )}

      {statusMsg && (
        <div style={{
          marginTop: '10px',
          padding: '8px 10px',
          borderRadius: '8px',
          fontSize: '12px',
          display: 'flex',
          alignItems: 'center',
          gap: '6px',
          background: statusMsg.type === 'error' ? 'rgba(239,68,68,0.1)' : statusMsg.type === 'success' ? 'rgba(16,185,129,0.1)' : 'rgba(59,130,246,0.1)',
          color: statusMsg.type === 'error' ? '#DC2626' : statusMsg.type === 'success' ? '#059669' : '#2563EB',
        }}>
          {statusMsg.type === 'error' ? <AlertCircle size={14} /> : <CheckCircle2 size={14} />}
          <span>{statusMsg.text}</span>
        </div>
      )}
    </div>
  );
}
