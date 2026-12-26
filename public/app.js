'use strict';

(() => {
  const state = {
    user: null,
    config: null,
    view: 'overview',
    authTab: 'login',
    unreadCount: 0,
    liveStatus: 'offline',
    sidebarOpen: false,
    cache: {
      dashboard: null,
      accounts: [],
      beneficiaries: [],
      transactions: [],
      loans: [],
      loanPayments: [],
      termDeposits: [],
      statement: null,
      adminOverview: null,
      adminUsers: [],
      adminAccounts: [],
      adminLoans: [],
      adminTransactions: [],
      adminLogs: [],
    },
    transferTab: 'transfer',
    txFilters: { account_id: 'all', type: 'ALL', q: '', from: '', to: '' },
    stmtParams: { account_id: '', from: '', to: '' },
    adminLoanFilter: 'all',
  };

  let eventSource = null;
  let liveRefreshTimer = null;

  function setLiveStatus(status) {
    state.liveStatus = status;
    const pill = document.getElementById('live-status-pill');
    if (!pill) return;
    pill.className = `live-pill ${status === 'live' ? '' : 'offline'}`;
    pill.innerHTML = `<span class="live-dot"></span>${status === 'live' ? 'Live' : 'Syncing'}`;
  }

  function disconnectRealtime() {
    if (liveRefreshTimer) {
      clearTimeout(liveRefreshTimer);
      liveRefreshTimer = null;
    }
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    state.liveStatus = 'offline';
  }

  function isUserEditingForm() {
    const active = document.activeElement;
    if (!active) return false;
    const tag = active.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    return Boolean(document.getElementById('modal-backdrop'));
  }

  function scheduleLiveRefresh(targetViews = null) {
    if (!state.user) return;
    if (targetViews && !targetViews.includes(state.view)) return;
    if (liveRefreshTimer) clearTimeout(liveRefreshTimer);
    liveRefreshTimer = setTimeout(async () => {
      liveRefreshTimer = null;
      if (!state.user) return;
      if (state.view === 'transfer' && isUserEditingForm()) return;
      if (document.getElementById('modal-backdrop')) return;
      await loadViewData(state.view);
      render();
    }, 180);
  }

  function connectRealtime() {
    disconnectRealtime();
    if (!state.user || typeof EventSource === 'undefined') return;
    const es = new EventSource('/api/events', { withCredentials: true });
    eventSource = es;

    es.onopen = () => setLiveStatus('live');
    es.addEventListener('connected', () => setLiveStatus('live'));
    es.onerror = () => setLiveStatus('offline');

    es.addEventListener('notification', (ev) => {
      try {
        const data = JSON.parse(ev.data || '{}');
        state.unreadCount = (state.unreadCount || 0) + 1;
        if (data.title) {
          toast(`${data.title}: ${data.message || ''}`, data.kind === 'danger' ? 'error' : (data.kind === 'success' ? 'success' : 'info'));
        }
        const badge = document.querySelector('.nav-item[data-nav="overview"] .nav-badge');
        if (badge) badge.textContent = String(state.unreadCount);
        scheduleLiveRefresh(['overview']);
      } catch (_) {}
    });

    es.addEventListener('notifications_read', () => {
      state.unreadCount = 0;
      scheduleLiveRefresh(['overview']);
    });

    es.addEventListener('transaction_created', () => {
      scheduleLiveRefresh(['overview', 'accounts', 'transactions', 'statements', 'loans', 'deposits', 'transfer']);
    });

    es.addEventListener('account_updated', () => {
      scheduleLiveRefresh(['overview', 'accounts', 'transfer', 'statements']);
    });

    es.addEventListener('loan_updated', () => {
      scheduleLiveRefresh(['overview', 'loans', 'accounts']);
    });

    es.addEventListener('term_deposit_updated', () => {
      scheduleLiveRefresh(['overview', 'deposits', 'accounts']);
    });

    es.addEventListener('admin_updated', () => {
      scheduleLiveRefresh(['admin-overview', 'admin-users', 'admin-accounts', 'admin-loans', 'admin-ledger', 'admin-audit']);
    });

    es.addEventListener('force_logout', (ev) => {
      try {
        const data = JSON.parse(ev.data || '{}');
        toast(data.reason || 'Your session has been terminated.', 'error');
      } catch (_) {
        toast('Your session has been terminated.', 'error');
      }
      disconnectRealtime();
      state.user = null;
      state.authTab = 'login';
      render();
    });
  }

  // ==================== Helpers ====================
  const appEl = () => document.getElementById('app');
  const modalRoot = () => document.getElementById('modal-root');

  function esc(val) {
    return String(val ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }

  function fmtMoney(amount, withSymbol = true) {
    const n = Number(amount || 0);
    const formatted = n.toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    return withSymbol ? `${state.config?.currencySymbol || '৳'}${formatted}` : formatted;
  }

  function fmtDate(value) {
    if (!value) return '—';
    return String(value).slice(0, 10);
  }

  function fmtDateTime(value) {
    if (!value) return '—';
    return String(value).slice(0, 16).replace('T', ' ');
  }

  function fmtAccNum(num) {
    const s = String(num || '');
    return s.replace(/(\d{4})(?=\d)/g, '$1 ');
  }

  function initials(name) {
    return String(name || 'U')
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((p) => p[0]?.toUpperCase() || '')
      .join('') || 'U';
  }

  function statusBadge(status) {
    const s = String(status || '').toLowerCase();
    const map = {
      active: 'success',
      approved: 'success',
      paid_off: 'info',
      matured: 'info',
      encashed: 'neutral',
      pending: 'warning',
      frozen: 'warning',
      suspended: 'danger',
      rejected: 'danger',
      closed: 'neutral',
    };
    return `<span class="badge badge-${map[s] || 'neutral'}">${esc(s.replace('_', ' '))}</span>`;
  }

  function txTypeLabel(type) {
    const map = {
      DEPOSIT: 'Deposit',
      WITHDRAW: 'Withdraw',
      TRANSFER_OUT: 'Transfer Out',
      TRANSFER_IN: 'Transfer In',
      LOAN_DISBURSE: 'Loan Disburse',
      LOAN_REPAY: 'Loan Repay',
      FDR_OPEN: 'FDR Open',
      FDR_MATURE: 'FDR Payout',
      DPS_INSTALLMENT: 'DPS Installment',
      DPS_MATURE: 'DPS Payout',
    };
    return map[type] || type;
  }

  function toast(message, kind = 'info') {
    const root = document.getElementById('toast-root');
    if (!root) return;
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = message;
    root.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.25s ease';
      setTimeout(() => el.remove(), 260);
    }, 3600);
  }

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      credentials: 'same-origin',
      headers: {
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.headers || {}),
      },
      ...opts,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    let data = {};
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      data = await res.json();
    }
    if (!res.ok) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  function calcEmiPreview(principal, ratePercent, months) {
    const p = Number(principal) || 0;
    const n = Number(months) || 1;
    const r = (Number(ratePercent) || 0) / 12 / 100;
    if (p <= 0 || n <= 0) return { emi: 0, total: 0, interest: 0 };
    const emi = r === 0 ? p / n : (p * r * Math.pow(1 + r, n)) / (Math.pow(1 + r, n) - 1);
    const total = emi * n;
    return { emi, total, interest: total - p };
  }

  function calcFdrPreview(amount, ratePercent, months) {
    const p = Number(amount) || 0;
    const r = (Number(ratePercent) || 0) / 100;
    const t = (Number(months) || 0) / 12;
    const maturity = p * Math.pow(1 + r / 4, 4 * t);
    return { invested: p, maturity, profit: Math.max(0, maturity - p) };
  }

  function calcDpsPreview(monthly, ratePercent, months) {
    const m = Number(monthly) || 0;
    const n = Number(months) || 0;
    const r = (Number(ratePercent) || 0) / 12 / 100;
    const invested = m * n;
    const maturity = r === 0 ? invested : m * (((Math.pow(1 + r, n) - 1) / r) * (1 + r));
    return { invested, maturity, profit: Math.max(0, maturity - invested) };
  }

  // ==================== SVG Icons ====================
  const icons = {
    home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 10.5L12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/></svg>',
    wallet: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M16 12h2"/></svg>',
    swap: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M7 16V4m0 0L3 8m4-4l4 4M17 8v12m0 0l4-4m-4 4l-4-4"/></svg>',
    list: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>',
    loan: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5M2 12l10 5 10-5"/></svg>',
    piggy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3v18M17 7H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>',
    file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h6"/></svg>',
    users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
    user: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="8" r="4"/><path d="M4 20c1.8-4 14.2-4 16 0"/></svg>',
    menu: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12h18M3 6h18M3 18h18"/></svg>',
    download: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/></svg>',
  };

  // ==================== SVG Charts ====================
  function renderCashflowChart(rows) {
    if (!rows || rows.length === 0) {
      return '<div class="empty-state">No transaction data available for cashflow chart yet.</div>';
    }
    const width = 560;
    const height = 210;
    const padL = 48;
    const padB = 30;
    const padT = 16;
    const chartW = width - padL - 16;
    const chartH = height - padT - padB;
    const maxVal = Math.max(100, ...rows.flatMap((r) => [r.credits, r.debits]));
    const slotW = chartW / rows.length;
    const barW = Math.min(26, slotW * 0.28);

    const gridLines = [0, 0.25, 0.5, 0.75, 1].map((t) => {
      const y = padT + chartH - t * chartH;
      const val = Math.round((maxVal * t) / 1000);
      return `
        <line x1="${padL}" y1="${y}" x2="${width - 12}" y2="${y}" stroke="#e2e8f0" stroke-dasharray="3 3" />
        <text x="${padL - 8}" y="${y + 4}" text-anchor="end" font-size="10" fill="#64748b">${val}k</text>
      `;
    }).join('');

    const bars = rows.map((r, i) => {
      const cx = padL + i * slotW + slotW / 2;
      const hIn = (r.credits / maxVal) * chartH;
      const hOut = (r.debits / maxVal) * chartH;
      const label = r.month.slice(5) + '/' + r.month.slice(2, 4);
      return `
        <rect x="${cx - barW - 2}" y="${padT + chartH - hIn}" width="${barW}" height="${Math.max(2, hIn)}" rx="4" fill="#0f766e">
          <title>${esc(r.month)} Credits: ${fmtMoney(r.credits)}</title>
        </rect>
        <rect x="${cx + 2}" y="${padT + chartH - hOut}" width="${barW}" height="${Math.max(2, hOut)}" rx="4" fill="#d97706">
          <title>${esc(r.month)} Debits: ${fmtMoney(r.debits)}</title>
        </rect>
        <text x="${cx}" y="${height - 10}" text-anchor="middle" font-size="10.5" fill="#475569">${esc(label)}</text>
      `;
    }).join('');

    return `
      <svg viewBox="0 0 ${width} ${height}" style="width:100%;height:auto;display:block">
        ${gridLines}
        ${bars}
      </svg>
      <div class="chart-legend">
        <span><i class="legend-dot" style="background:#0f766e"></i>Inflow (Credits)</span>
        <span><i class="legend-dot" style="background:#d97706"></i>Outflow (Debits)</span>
      </div>
    `;
  }

  function renderAccountDonut(items) {
    const total = items.reduce((s, i) => s + Number(i.total_balance || i.balance || 0), 0);
    if (!items.length || total <= 0) {
      return '<div class="empty-state">No balances to display.</div>';
    }
    const colors = ['#0f3d3e', '#0d9488', '#d99a26', '#2563eb'];
    const r = 60;
    const circ = 2 * Math.PI * r;
    let offset = 0;

    const segments = items.map((item, idx) => {
      const val = Number(item.total_balance || item.balance || 0);
      const frac = val / total;
      const dash = frac * circ;
      const seg = `<circle cx="80" cy="80" r="${r}" fill="none" stroke="${colors[idx % colors.length]}" stroke-width="20" stroke-dasharray="${dash} ${circ}" stroke-dashoffset="${-offset}" transform="rotate(-90 80 80)" />`;
      offset += dash;
      return seg;
    }).join('');

    const legend = items.map((item, idx) => {
      const val = Number(item.total_balance || item.balance || 0);
      const pct = ((val / total) * 100).toFixed(1);
      return `
        <div style="display:flex;justify-content:space-between;align-items:center;font-size:0.84rem;padding:5px 0;border-bottom:1px solid #f1f5f9">
          <span><i class="legend-dot" style="background:${colors[idx % colors.length]}"></i>${esc(item.account_type || item.title)}</span>
          <strong class="tabular">${fmtMoney(val)} <span class="text-muted" style="font-weight:500">(${pct}%)</span></strong>
        </div>
      `;
    }).join('');

    return `
      <div style="display:flex;align-items:center;gap:20px;flex-wrap:wrap">
        <svg viewBox="0 0 160 160" width="150" height="150" style="flex-shrink:0">
          ${segments}
          <text x="80" y="76" text-anchor="middle" font-size="10" fill="#64748b">TOTAL</text>
          <text x="80" y="94" text-anchor="middle" font-size="13" font-weight="700" fill="#0f172a">${esc(Math.round(total / 1000))}k</text>
        </svg>
        <div style="flex:1;min-width:170px">${legend}</div>
      </div>
    `;
  }

  // ==================== Modal Helper ====================
  function openModal(title, bodyHtml, onMount) {
    modalRoot().innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal" role="dialog" aria-modal="true">
          <div class="modal-header">
            <h3>${esc(title)}</h3>
            <button class="btn btn-ghost btn-sm" id="modal-close-btn" aria-label="Close">&times;</button>
          </div>
          <div class="modal-body">${bodyHtml}</div>
        </div>
      </div>
    `;
    const close = () => { modalRoot().innerHTML = ''; };
    document.getElementById('modal-close-btn').onclick = close;
    document.getElementById('modal-backdrop').onclick = (e) => {
      if (e.target.id === 'modal-backdrop') close();
    };
    if (onMount) onMount(close);
  }

  // ==================== Data Loading ====================
  async function loadViewData(view) {
    try {
      if (view === 'overview') {
        state.cache.dashboard = await api('/api/dashboard');
        state.cache.accounts = state.cache.dashboard.accounts;
        state.unreadCount = state.cache.dashboard.unread_notifications || 0;
      } else if (view === 'accounts') {
        const res = await api('/api/accounts');
        state.cache.accounts = res.accounts;
      } else if (view === 'transfer') {
        const [accRes, benRes] = await Promise.all([api('/api/accounts'), api('/api/beneficiaries')]);
        state.cache.accounts = accRes.accounts;
        state.cache.beneficiaries = benRes.beneficiaries;
      } else if (view === 'transactions') {
        const [accRes, txRes] = await Promise.all([
          api('/api/accounts'),
          api(`/api/transactions?${new URLSearchParams(state.txFilters)}`),
        ]);
        state.cache.accounts = accRes.accounts;
        state.cache.transactions = txRes.transactions;
      } else if (view === 'loans') {
        const [accRes, loanRes] = await Promise.all([api('/api/accounts'), api('/api/loans')]);
        state.cache.accounts = accRes.accounts;
        state.cache.loans = loanRes.loans;
        state.cache.loanPayments = loanRes.payments;
      } else if (view === 'deposits') {
        const [accRes, tdRes] = await Promise.all([api('/api/accounts'), api('/api/term-deposits')]);
        state.cache.accounts = accRes.accounts;
        state.cache.termDeposits = tdRes.term_deposits;
      } else if (view === 'statements') {
        const accRes = await api('/api/accounts');
        state.cache.accounts = accRes.accounts;
        if (!state.stmtParams.account_id && accRes.accounts.length) {
          state.stmtParams.account_id = String(accRes.accounts[0].id);
        }
        if (state.stmtParams.account_id) {
          const qs = new URLSearchParams();
          if (state.stmtParams.from) qs.set('from', state.stmtParams.from);
          if (state.stmtParams.to) qs.set('to', state.stmtParams.to);
          state.cache.statement = await api(`/api/statements/${state.stmtParams.account_id}?${qs}`);
        }
      } else if (view === 'beneficiaries') {
        const benRes = await api('/api/beneficiaries');
        state.cache.beneficiaries = benRes.beneficiaries;
      } else if (view === 'admin-overview') {
        state.cache.adminOverview = await api('/api/admin/overview');
      } else if (view === 'admin-users') {
        const res = await api('/api/admin/users');
        state.cache.adminUsers = res.users;
      } else if (view === 'admin-accounts') {
        const res = await api('/api/admin/accounts');
        state.cache.adminAccounts = res.accounts;
      } else if (view === 'admin-loans') {
        const res = await api(`/api/admin/loans?status=${encodeURIComponent(state.adminLoanFilter)}`);
        state.cache.adminLoans = res.loans;
      } else if (view === 'admin-ledger') {
        const res = await api('/api/admin/transactions');
        state.cache.adminTransactions = res.transactions;
      } else if (view === 'admin-audit') {
        const res = await api('/api/admin/audit-logs');
        state.cache.adminLogs = res.logs;
      }
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function navigate(view) {
    state.view = view;
    state.sidebarOpen = false;
    await loadViewData(view);
    render();
  }

  // ==================== Auth & First-Time Setup View ====================
  function renderAuth() {
    const needsSetup = Boolean(state.config?.needsSetup);
    const isLogin = !needsSetup && state.authTab === 'login';
    appEl().innerHTML = `
      <div class="auth-page">
        <section class="auth-hero">
          <div class="brand-mark">
            <div class="brand-logo">PT</div>
            <div>
              <div class="brand-title">PadmaTrust Bank PLC</div>
              <div class="brand-sub">Real-Time Core Banking</div>
            </div>
          </div>

          <div class="auth-hero-copy">
            <h1>Real-time banking built for speed, clarity & control.</h1>
            <p>Manage real Savings & Current accounts, instant live fund transfers, Loans, FDR/DPS wealth plans, downloadable PDF/CSV statements, and live administrative governance — synchronized instantaneously.</p>
            <div class="hero-features">
              <div class="hero-feat">
                <strong>Live Real-Time Sync</strong>
                <span>Server-Sent Events push balances, transfers & alerts instantly.</span>
              </div>
              <div class="hero-feat">
                <strong>Atomic Ledger</strong>
                <span>Double-entry ACID SQLite transactions with full audit trail.</span>
              </div>
              <div class="hero-feat">
                <strong>Official Statements</strong>
                <span>One-click downloadable PDF, CSV & print-ready reports.</span>
              </div>
              <div class="hero-feat">
                <strong>Role-Based Security</strong>
                <span>No default demo logins — real Admin & Customer accounts only.</span>
              </div>
            </div>
          </div>

          <div class="auth-hero-foot">
            <span>Routing: ${esc(state.config?.routing || '170261845')}</span>
            <span>SWIFT: ${esc(state.config?.swift || 'PTBKBDDH')}</span>
            <span>Motijheel Principal Branch, Dhaka</span>
          </div>
        </section>

        <section class="auth-panel">
          <div class="auth-card">
            ${needsSetup ? `
              <span class="badge badge-warning" style="margin-bottom:10px">First-Time Setup</span>
              <h2 style="margin:0 0 6px;font-size:1.35rem">Create Bank Administrator</h2>
              <p class="card-sub" style="margin:0 0 18px">No accounts exist yet. Set up your primary Administrator account to initialize the live banking system. Once completed, this screen locks permanently.</p>
              <form id="setup-form">
                <div class="form-group">
                  <label>Administrator Full Name</label>
                  <input class="form-control" name="full_name" required placeholder="Your full name" />
                </div>
                <div class="form-row">
                  <div class="form-group">
                    <label>Admin Email</label>
                    <input class="form-control" name="email" type="email" required placeholder="admin@yourbank.com" />
                  </div>
                  <div class="form-group">
                    <label>Phone</label>
                    <input class="form-control" name="phone" placeholder="+880 1XXX-XXXXXX" />
                  </div>
                </div>
                <div class="form-group">
                  <label>Address / Branch Office</label>
                  <input class="form-control" name="address" placeholder="Head Office, Dhaka" />
                </div>
                <div class="form-group">
                  <label>Master Password (min 6 characters)</label>
                  <input class="form-control" name="password" type="password" required minlength="6" placeholder="Choose a strong password" />
                </div>
                <button class="btn btn-primary btn-block" type="submit">Initialize Live Banking System</button>
              </form>
            ` : `
              <div class="auth-tabs">
                <button class="auth-tab ${isLogin ? 'active' : ''}" id="tab-login">Sign In</button>
                <button class="auth-tab ${!isLogin ? 'active' : ''}" id="tab-register">Open Account</button>
              </div>

              ${isLogin ? `
                <h2 style="margin:0 0 4px;font-size:1.35rem">Welcome back</h2>
                <p class="card-sub" style="margin:0 0 18px">Sign in with your registered banking credentials.</p>
                <form id="login-form">
                  <div class="form-group">
                    <label for="login-email">Email Address</label>
                    <input class="form-control" id="login-email" type="email" required placeholder="you@example.com" />
                  </div>
                  <div class="form-group">
                    <label for="login-password">Password</label>
                    <input class="form-control" id="login-password" type="password" required placeholder="Enter password" />
                  </div>
                  <button class="btn btn-primary btn-block" type="submit">Sign In to Portal</button>
                </form>
                <div class="callout info" style="margin-top:18px">
                  New customer? Switch to <strong>Open Account</strong> to register your real bank account with an auto-generated account number.
                </div>
              ` : `
                <h2 style="margin:0 0 4px;font-size:1.35rem">Open a Bank Account</h2>
                <p class="card-sub" style="margin:0 0 18px">Instant live onboarding with automated unique account number.</p>
                <form id="register-form">
                  <div class="form-group">
                    <label>Full Name</label>
                    <input class="form-control" name="full_name" required placeholder="Enter your full name" />
                  </div>
                  <div class="form-row">
                    <div class="form-group">
                      <label>Email</label>
                      <input class="form-control" name="email" type="email" required placeholder="you@example.com" />
                    </div>
                    <div class="form-group">
                      <label>Phone</label>
                      <input class="form-control" name="phone" placeholder="+880 1XXX-XXXXXX" />
                    </div>
                  </div>
                  <div class="form-row">
                    <div class="form-group">
                      <label>Account Type</label>
                      <select class="form-control" name="account_type">
                        <option value="SAVINGS">Savings (4.5% p.a.)</option>
                        <option value="CURRENT">Current (0.0% p.a.)</option>
                        <option value="SALARY">Salary (3.0% p.a.)</option>
                      </select>
                    </div>
                    <div class="form-group">
                      <label>Opening Deposit (BDT)</label>
                      <input class="form-control" name="initial_deposit" type="number" min="0" step="0.01" value="0" />
                    </div>
                  </div>
                  <div class="form-row">
                    <div class="form-group">
                      <label>NID Number</label>
                      <input class="form-control" name="nid" placeholder="Optional" />
                    </div>
                    <div class="form-group">
                      <label>Password</label>
                      <input class="form-control" name="password" type="password" required minlength="6" placeholder="Min 6 chars" />
                    </div>
                  </div>
                  <button class="btn btn-primary btn-block" type="submit">Create Account & Sign In</button>
                </form>
              `}
            `}
          </div>
        </section>
      </div>
    `;

    if (needsSetup) {
      document.getElementById('setup-form').onsubmit = async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        try {
          const data = await api('/api/auth/setup', {
            method: 'POST',
            body: Object.fromEntries(fd.entries()),
          });
          state.config.needsSetup = false;
          state.user = data.user;
          state.view = 'admin-overview';
          connectRealtime();
          await loadViewData('admin-overview');
          toast(`Admin account initialized! Your account no: ${data.account_number}`, 'success');
          render();
        } catch (err) {
          toast(err.message, 'error');
        }
      };
      return;
    }

    document.getElementById('tab-login').onclick = () => { state.authTab = 'login'; renderAuth(); };
    document.getElementById('tab-register').onclick = () => { state.authTab = 'register'; renderAuth(); };

    if (isLogin) {
      document.getElementById('login-form').onsubmit = async (e) => {
        e.preventDefault();
        try {
          const data = await api('/api/auth/login', {
            method: 'POST',
            body: {
              email: document.getElementById('login-email').value.trim(),
              password: document.getElementById('login-password').value,
            },
          });
          state.user = data.user;
          state.view = data.user.role === 'admin' ? 'admin-overview' : 'overview';
          connectRealtime();
          await loadViewData(state.view);
          toast(`Welcome, ${data.user.full_name}!`, 'success');
          render();
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    } else {
      document.getElementById('register-form').onsubmit = async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        try {
          const data = await api('/api/auth/register', {
            method: 'POST',
            body: Object.fromEntries(fd.entries()),
          });
          state.user = data.user;
          state.view = 'overview';
          connectRealtime();
          await loadViewData('overview');
          toast(`Account ${data.account_number} opened successfully!`, 'success');
          render();
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    }
  }

  // ==================== Navigation Config ====================
  function getNavItems() {
    const customer = [
      { id: 'overview', label: 'Dashboard', icon: 'home' },
      { id: 'accounts', label: 'My Accounts', icon: 'wallet' },
      { id: 'transfer', label: 'Transfer & Teller', icon: 'swap' },
      { id: 'transactions', label: 'Transactions', icon: 'list' },
      { id: 'loans', label: 'Loans & EMI', icon: 'loan' },
      { id: 'deposits', label: 'FDR & DPS', icon: 'piggy' },
      { id: 'statements', label: 'Statements', icon: 'file' },
      { id: 'beneficiaries', label: 'Beneficiaries', icon: 'users' },
    ];
    const admin = [
      { id: 'admin-overview', label: 'Bank Overview', icon: 'shield' },
      { id: 'admin-users', label: 'Customers', icon: 'users' },
      { id: 'admin-accounts', label: 'All Accounts', icon: 'wallet' },
      { id: 'admin-loans', label: 'Loan Approvals', icon: 'loan' },
      { id: 'admin-ledger', label: 'Global Ledger', icon: 'list' },
      { id: 'admin-audit', label: 'Audit Logs', icon: 'file' },
    ];
    return { customer, admin };
  }

  function viewTitle(view) {
    const map = {
      overview: ['Account Dashboard', 'Summary of your balances, cashflow & active products'],
      accounts: ['My Bank Accounts', 'View balances, account numbers & open new accounts'],
      transfer: ['Transfer & Teller Desk', 'Send money instantly, deposit cash, or withdraw funds'],
      transactions: ['Transaction History', 'Search and filter your complete banking ledger'],
      loans: ['Loans & Repayments', 'Apply for financing, calculate EMI & manage repayments'],
      deposits: ['FDR & DPS Wealth Plans', 'Fixed Deposit Receipts and Monthly Savings Schemes'],
      statements: ['Official Bank Statements', 'Preview, print, or export statements as PDF & CSV'],
      beneficiaries: ['Saved Beneficiaries', 'Manage quick transfer recipients'],
      profile: ['Profile & Security', 'Update personal details and account password'],
      'admin-overview': ['Executive Bank Overview', 'Institution-wide deposits, loans & cashflow metrics'],
      'admin-users': ['Customer Directory', 'Manage customer profiles and account access'],
      'admin-accounts': ['All Bank Accounts', 'Freeze, unfreeze, close, or manage teller operations'],
      'admin-loans': ['Credit & Loan Approvals', 'Review applications and trigger disbursements'],
      'admin-ledger': ['Global Transaction Ledger', 'Real-time monitoring across all accounts'],
      'admin-audit': ['Security & Audit Trail', 'Immutable log of logins, mutations & approvals'],
    };
    return map[view] || ['PadmaTrust Bank', ''];
  }

  // ==================== Customer Views ====================
  function viewOverview() {
    const d = state.cache.dashboard;
    if (!d) return '<div class="card">Loading dashboard...</div>';
    const primary = d.accounts[0];

    return `
      <div class="grid grid-4" style="margin-bottom:18px">
        <div class="card kpi-card">
          <div class="kpi-label">Total Balance <span class="kpi-icon">${icons.wallet}</span></div>
          <div class="kpi-value tabular">${fmtMoney(d.total_balance)}</div>
          <div class="kpi-foot">Across ${d.accounts.length} account(s)</div>
        </div>
        <div class="card kpi-card">
          <div class="kpi-label">Active Loan Due <span class="kpi-icon red">${icons.loan}</span></div>
          <div class="kpi-value tabular">${fmtMoney(d.loan_summary.active_due)}</div>
          <div class="kpi-foot">${d.loan_summary.pending_count} pending application(s)</div>
        </div>
        <div class="card kpi-card">
          <div class="kpi-label">FDR & DPS Invested <span class="kpi-icon green">${icons.piggy}</span></div>
          <div class="kpi-value tabular">${fmtMoney(d.term_deposit_summary.total_invested)}</div>
          <div class="kpi-foot">Est. maturity ${fmtMoney(d.term_deposit_summary.projected_maturity)}</div>
        </div>
        <div class="card kpi-card">
          <div class="kpi-label">Alerts & Notices <span class="kpi-icon gold">${icons.file}</span></div>
          <div class="kpi-value tabular">${d.unread_notifications}</div>
          <div class="kpi-foot">Unread account notifications</div>
        </div>
      </div>

      <div class="grid grid-overview" style="margin-bottom:18px">
        <div class="card">
          <div class="card-header">
            <div>
              <h3>Cashflow Overview</h3>
              <div class="card-sub">Monthly credits vs debits across your accounts</div>
            </div>
          </div>
          ${renderCashflowChart(d.monthly_cashflow)}
        </div>

        <div class="card" style="display:flex;flex-direction:column;justify-content:space-between">
          ${primary ? `
            <div class="bank-card">
              <div class="bank-card-top">
                <div class="bank-chip"></div>
                <span style="font-size:0.78rem;letter-spacing:0.1em;text-transform:uppercase;opacity:0.86">${esc(primary.account_type)}</span>
              </div>
              <div class="bank-card-number mono">${esc(fmtAccNum(primary.account_number))}</div>
              <div class="bank-card-bottom">
                <div>
                  <div class="bank-card-label">Account Holder</div>
                  <div class="bank-card-val">${esc(state.user.full_name)}</div>
                </div>
                <div style="text-align:right">
                  <div class="bank-card-label">Available Balance</div>
                  <div class="bank-card-balance tabular">${fmtMoney(primary.balance)}</div>
                </div>
              </div>
            </div>
          ` : '<div class="empty-state">No bank accounts yet.</div>'}
          <div class="quick-actions">
            <button class="quick-btn" data-quick="transfer">Transfer</button>
            <button class="quick-btn" data-quick="deposit">Deposit</button>
            <button class="quick-btn" data-quick="withdraw">Withdraw</button>
            <button class="quick-btn" data-quick="statements">Statement</button>
          </div>
        </div>
      </div>

      <div class="grid grid-overview">
        <div class="card">
          <div class="card-header">
            <h3>Recent Transactions</h3>
            <button class="btn btn-outline btn-sm" id="btn-view-all-tx">View Ledger</button>
          </div>
          ${renderTxTable(d.recent_transactions)}
        </div>

        <div class="card">
          <div class="card-header">
            <h3>Notifications</h3>
            <button class="btn btn-ghost btn-sm" id="btn-mark-read">Mark all read</button>
          </div>
          <div class="notif-list">
            ${d.notifications.length ? d.notifications.map((n) => `
              <div class="notif-item ${n.is_read ? '' : 'unread'}">
                <strong>${esc(n.title)}</strong>
                <p>${esc(n.message)}</p>
                <small>${esc(fmtDateTime(n.created_at))}</small>
              </div>
            `).join('') : '<div class="empty-state">All caught up!</div>'}
          </div>
        </div>
      </div>
    `;
  }

  function renderTxTable(rows, { showOwner = false } = {}) {
    if (!rows || rows.length === 0) {
      return '<div class="empty-state">No transactions match the current criteria.</div>';
    }
    return `
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Date</th>
              <th>Reference</th>
              ${showOwner ? '<th>Account / Holder</th>' : '<th>Account</th>'}
              <th>Description</th>
              <th>Type</th>
              <th class="text-right">Amount</th>
              <th class="text-right">Balance</th>
            </tr>
          </thead>
          <tbody>
            ${rows.map((t) => {
              const isCredit = t.direction === 'CREDIT';
              return `
                <tr>
                  <td style="white-space:nowrap">${esc(fmtDate(t.created_at))}</td>
                  <td class="mono">${esc(t.reference_no)}</td>
                  <td class="mono">
                    ${esc(t.account_number || '')}
                    ${showOwner && t.owner_name ? `<div class="text-muted" style="font-family:inherit;font-size:0.78rem">${esc(t.owner_name)}</div>` : ''}
                  </td>
                  <td>
                    ${esc(t.description || '—')}
                    ${t.counterparty_name ? `<div class="text-muted" style="font-size:0.78rem">${isCredit ? 'From' : 'To'}: ${esc(t.counterparty_name)} (${esc(t.counterparty_number)})</div>` : ''}
                  </td>
                  <td><span class="badge badge-${isCredit ? 'success' : 'neutral'}">${esc(txTypeLabel(t.type))}</span></td>
                  <td class="text-right tabular ${isCredit ? 'text-credit' : 'text-debit'}">${isCredit ? '+' : '-'}${fmtMoney(t.amount)}</td>
                  <td class="text-right tabular">${fmtMoney(t.balance_after)}</td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      </div>
    `;
  }

  function viewAccounts() {
    const accounts = state.cache.accounts;
    return `
      <div class="card-header" style="margin-bottom:16px">
        <div>
          <h3 style="margin:0;font-size:1.05rem">Your Active & Historical Accounts</h3>
          <div class="card-sub">Open additional Savings, Current, or Salary accounts anytime.</div>
        </div>
        <button class="btn btn-primary" id="btn-open-account">+ Open New Account</button>
      </div>
      <div class="grid grid-3" style="margin-bottom:20px">
        ${accounts.map((a) => `
          <div class="card" style="display:flex;flex-direction:column;gap:12px">
            <div style="display:flex;justify-content:space-between;align-items:center">
              <span class="badge badge-info">${esc(a.account_type)}</span>
              ${statusBadge(a.status)}
            </div>
            <div>
              <div style="font-weight:700;font-size:1.02rem">${esc(a.title)}</div>
              <div class="mono text-muted" style="margin-top:2px">${esc(fmtAccNum(a.account_number))}</div>
            </div>
            <div style="padding:12px;background:var(--surface-2);border-radius:8px">
              <div style="font-size:0.72rem;text-transform:uppercase;color:var(--text-subtle);font-weight:600">Available Balance</div>
              <div class="tabular" style="font-size:1.45rem;font-weight:800;color:var(--brand)">${fmtMoney(a.balance)}</div>
            </div>
            <div style="display:flex;justify-content:space-between;font-size:0.8rem;color:var(--text-muted)">
              <span>Interest: <strong>${a.interest_rate}% p.a.</strong></span>
              <span>${esc(a.branch)}</span>
            </div>
            <div style="display:flex;gap:8px">
              <button class="btn btn-outline btn-sm" style="flex:1" data-stmt-acc="${a.id}">Statement</button>
              <button class="btn btn-primary btn-sm" style="flex:1" data-transfer-acc="${a.id}">Transfer</button>
            </div>
          </div>
        `).join('')}
      </div>
      <div class="card">
        <div class="card-header"><h3>Portfolio Allocation</h3></div>
        ${renderAccountDonut(accounts)}
      </div>
    `;
  }

  function viewTransfer() {
    const accounts = state.cache.accounts.filter((a) => a.status === 'active');
    const bens = state.cache.beneficiaries;
    const tab = state.transferTab;

    const accOpts = accounts.map((a) =>
      `<option value="${a.id}">${esc(a.title)} (${esc(a.account_number)}) — ${fmtMoney(a.balance)}</option>`
    ).join('');

    return `
      <div class="sub-tabs">
        <button class="sub-tab ${tab === 'transfer' ? 'active' : ''}" data-ttab="transfer">Fund Transfer</button>
        <button class="sub-tab ${tab === 'deposit' ? 'active' : ''}" data-ttab="deposit">Cash Deposit</button>
        <button class="sub-tab ${tab === 'withdraw' ? 'active' : ''}" data-ttab="withdraw">Cash Withdrawal</button>
      </div>

      <div class="grid grid-overview">
        <div class="card">
          ${tab === 'transfer' ? `
            <div class="card-header"><div><h3>Instant Internal Transfer</h3><div class="card-sub">Atomic debit & credit with recipient verification</div></div></div>
            <form id="transfer-form">
              <div class="form-group">
                <label>From Account</label>
                <select class="form-control" name="from_account_id" required>${accOpts}</select>
              </div>
              <div class="form-group">
                <label>Recipient Account Number</label>
                <div style="display:flex;gap:8px">
                  <input class="form-control mono" id="trf-to-acc" name="to_account_number" required placeholder="Enter 12-digit account number" />
                  <button class="btn btn-outline" type="button" id="btn-verify-acc">Verify</button>
                </div>
                <div id="verify-result" class="form-hint">Tip: Click Verify to confirm the recipient's name before sending.</div>
              </div>
              <div class="form-row">
                <div class="form-group">
                  <label>Amount (BDT)</label>
                  <input class="form-control tabular" name="amount" type="number" min="10" step="0.01" required placeholder="0.00" />
                </div>
                <div class="form-group">
                  <label>Reference Note</label>
                  <input class="form-control" name="description" placeholder="e.g. Monthly rent / invoice" />
                </div>
              </div>
              <button class="btn btn-primary" type="submit">Send Money Now</button>
            </form>
          ` : tab === 'deposit' ? `
            <div class="card-header"><div><h3>Cash Deposit</h3><div class="card-sub">Instant credit to your selected bank account</div></div></div>
            <form id="deposit-form">
              <div class="form-group">
                <label>Select Account</label>
                <select class="form-control" name="account_id" required>${accOpts}</select>
              </div>
              <div class="form-row">
                <div class="form-group">
                  <label>Amount (BDT)</label>
                  <input class="form-control tabular" name="amount" type="number" min="10" step="0.01" required placeholder="0.00" />
                </div>
                <div class="form-group">
                  <label>Deposit Description</label>
                  <input class="form-control" name="description" placeholder="Branch cash deposit / cheque" />
                </div>
              </div>
              <button class="btn btn-success" type="submit">Complete Deposit</button>
            </form>
          ` : `
            <div class="card-header"><div><h3>Cash Withdrawal</h3><div class="card-sub">Withdraw available funds with instant balance check</div></div></div>
            <form id="withdraw-form">
              <div class="form-group">
                <label>Select Account</label>
                <select class="form-control" name="account_id" required>${accOpts}</select>
              </div>
              <div class="form-row">
                <div class="form-group">
                  <label>Amount (BDT)</label>
                  <input class="form-control tabular" name="amount" type="number" min="10" step="0.01" required placeholder="0.00" />
                </div>
                <div class="form-group">
                  <label>Withdrawal Note</label>
                  <input class="form-control" name="description" placeholder="ATM / Counter withdrawal" />
                </div>
              </div>
              <button class="btn btn-accent" type="submit">Confirm Withdrawal</button>
            </form>
          `}
        </div>

        <div class="card">
          <div class="card-header"><h3>Quick Beneficiaries</h3></div>
          ${bens.length ? bens.map((b) => `
            <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 0;border-bottom:1px solid var(--border)">
              <div>
                <strong>${esc(b.nickname)}</strong>
                <div class="mono text-muted" style="font-size:0.78rem">${esc(b.account_number)} · ${esc(b.account_holder)}</div>
              </div>
              <button class="btn btn-outline btn-sm" data-pick-ben="${esc(b.account_number)}">Use</button>
            </div>
          `).join('') : '<div class="empty-state">No saved beneficiaries yet.</div>'}
          <div class="callout info" style="margin-top:16px">
            <strong>Real-Time Transfers:</strong><br/>
            Enter any active PadmaTrust account number and click <strong>Verify</strong> to confirm the holder name before sending. Recipients see incoming credits live without refreshing.
          </div>
        </div>
      </div>
    `;
  }

  function viewTransactions() {
    const f = state.txFilters;
    return `
      <div class="card" style="margin-bottom:18px">
        <form id="tx-filter-form" class="filter-bar">
          <div class="form-group">
            <label>Account</label>
            <select class="form-control" name="account_id">
              <option value="all" ${f.account_id === 'all' ? 'selected' : ''}>All Accounts</option>
              ${state.cache.accounts.map((a) => `<option value="${a.id}" ${String(a.id) === String(f.account_id) ? 'selected' : ''}>${esc(a.account_number)} (${esc(a.account_type)})</option>`).join('')}
            </select>
          </div>
          <div class="form-group">
            <label>Type</label>
            <select class="form-control" name="type">
              ${['ALL', 'DEPOSIT', 'WITHDRAW', 'TRANSFER_IN', 'TRANSFER_OUT', 'LOAN_DISBURSE', 'LOAN_REPAY', 'FDR_OPEN', 'FDR_MATURE', 'DPS_INSTALLMENT', 'DPS_MATURE'].map((t) =>
                `<option value="${t}" ${f.type === t ? 'selected' : ''}>${esc(t === 'ALL' ? 'All Types' : txTypeLabel(t))}</option>`
              ).join('')}
            </select>
          </div>
          <div class="form-group">
            <label>From Date</label>
            <input class="form-control" type="date" name="from" value="${esc(f.from)}" />
          </div>
          <div class="form-group">
            <label>To Date</label>
            <input class="form-control" type="date" name="to" value="${esc(f.to)}" />
          </div>
          <div class="form-group">
            <label>Search</label>
            <input class="form-control" name="q" value="${esc(f.q)}" placeholder="Ref, note, name..." />
          </div>
          <button class="btn btn-primary" type="submit">Apply Filter</button>
          <button class="btn btn-outline" type="button" id="btn-reset-tx-filter">Reset</button>
        </form>
      </div>
      <div class="card">
        <div class="card-header">
          <h3>Ledger Records (${state.cache.transactions.length})</h3>
        </div>
        ${renderTxTable(state.cache.transactions)}
      </div>
    `;
  }

  function viewLoans() {
    const rates = state.config.rates.LOAN;
    const accOpts = state.cache.accounts.filter((a) => a.status === 'active')
      .map((a) => `<option value="${a.id}">${esc(a.account_number)} — ${fmtMoney(a.balance)}</option>`).join('');

    return `
      <div class="grid grid-overview" style="margin-bottom:20px">
        <div class="card">
          <div class="card-header"><div><h3>Apply for a Loan</h3><div class="card-sub">Live EMI estimator based on reducing balance method</div></div></div>
          <form id="loan-apply-form">
            <div class="form-row">
              <div class="form-group">
                <label>Loan Product</label>
                <select class="form-control" id="loan-type" name="loan_type">
                  ${Object.entries(rates).map(([k, v]) => `<option value="${k}">${esc(k)} (${v}% p.a.)</option>`).join('')}
                </select>
              </div>
              <div class="form-group">
                <label>Disbursement Account</label>
                <select class="form-control" name="account_id">${accOpts}</select>
              </div>
            </div>
            <div class="form-row">
              <div class="form-group">
                <label>Loan Amount (BDT)</label>
                <input class="form-control tabular" id="loan-principal" name="principal" type="number" min="10000" step="1000" value="200000" required />
              </div>
              <div class="form-group">
                <label>Tenure (Months)</label>
                <input class="form-control tabular" id="loan-months" name="term_months" type="number" min="6" max="240" value="24" required />
              </div>
            </div>
            <div class="calc-summary" id="loan-calc-preview">
              <div><span>Monthly EMI</span><strong class="tabular">—</strong></div>
              <div><span>Total Interest</span><strong class="tabular">—</strong></div>
              <div><span>Total Payable</span><strong class="tabular">—</strong></div>
            </div>
            <div class="form-group">
              <label>Loan Purpose</label>
              <input class="form-control" name="purpose" required placeholder="e.g. Home renovation, higher education, business expansion" />
            </div>
            <button class="btn btn-primary" type="submit">Submit Loan Application</button>
          </form>
        </div>

        <div class="card">
          <div class="card-header"><h3>Interest Rate Schedule</h3></div>
          <table>
            <thead><tr><th>Product</th><th class="text-right">Annual Rate</th></tr></thead>
            <tbody>
              ${Object.entries(rates).map(([k, v]) => `<tr><td><strong>${esc(k)} Loan</strong></td><td class="text-right tabular">${v.toFixed(2)}%</td></tr>`).join('')}
            </tbody>
          </table>
          <div class="callout info" style="margin-top:16px">
            Applications are reviewed by the Bank Admin. Once approved, the principal is disbursed automatically into your selected account.
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header"><h3>Your Loan Portfolio</h3></div>
        ${state.cache.loans.length ? `
          <div class="grid grid-2">
            ${state.cache.loans.map((l) => {
              const pct = l.total_payable > 0 ? Math.min(100, (l.amount_paid / l.total_payable) * 100) : 0;
              return `
                <div style="border:1px solid var(--border);border-radius:10px;padding:16px">
                  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
                    <span class="mono" style="font-weight:700">${esc(l.loan_number)} · ${esc(l.loan_type)}</span>
                    ${statusBadge(l.status)}
                  </div>
                  <div class="form-row-3" style="font-size:0.82rem;margin-bottom:8px">
                    <div><span class="text-muted">Principal</span><div class="tabular"><strong>${fmtMoney(l.principal)}</strong></div></div>
                    <div><span class="text-muted">Monthly EMI</span><div class="tabular"><strong>${fmtMoney(l.monthly_emi)}</strong></div></div>
                    <div><span class="text-muted">Remaining</span><div class="tabular"><strong>${fmtMoney(l.remaining_balance)}</strong></div></div>
                  </div>
                  <div style="font-size:0.78rem;color:var(--text-muted)">Repaid ${fmtMoney(l.amount_paid)} of ${fmtMoney(l.total_payable)} (${pct.toFixed(1)}%)</div>
                  <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
                  ${l.admin_note ? `<div class="form-hint" style="margin-top:8px">Note: ${esc(l.admin_note)}</div>` : ''}
                  ${l.status === 'approved' ? `
                    <div style="margin-top:12px">
                      <button class="btn btn-success btn-sm" data-repay-loan="${l.id}" data-repay-emi="${l.monthly_emi}" data-repay-rem="${l.remaining_balance}">Make Repayment</button>
                    </div>
                  ` : ''}
                </div>
              `;
            }).join('')}
          </div>
        ` : '<div class="empty-state">You have no loans yet.</div>'}
      </div>
    `;
  }

  function viewDeposits() {
    const fdrRates = state.config.rates.FDR;
    const dpsRates = state.config.rates.DPS;
    const accOpts = state.cache.accounts.filter((a) => a.status === 'active')
      .map((a) => `<option value="${a.id}">${esc(a.account_number)} — ${fmtMoney(a.balance)}</option>`).join('');

    return `
      <div class="grid grid-2" style="margin-bottom:20px">
        <div class="card">
          <div class="card-header"><div><h3>Open FDR (Fixed Deposit Receipt)</h3><div class="card-sub">Quarterly compounded lump-sum investment</div></div></div>
          <form id="fdr-form">
            <div class="form-group">
              <label>Funding Account</label>
              <select class="form-control" name="linked_account_id">${accOpts}</select>
            </div>
            <div class="form-row">
              <div class="form-group">
                <label>Deposit Amount (Min ৳10,000)</label>
                <input class="form-control tabular" id="fdr-amt" name="amount" type="number" min="10000" value="50000" required />
              </div>
              <div class="form-group">
                <label>Tenure</label>
                <select class="form-control" id="fdr-tenure" name="tenure_months">
                  ${Object.entries(fdrRates).map(([m, r]) => `<option value="${m}" ${m === '12' ? 'selected' : ''}>${m} Months (${r}% p.a.)</option>`).join('')}
                </select>
              </div>
            </div>
            <div class="calc-summary" id="fdr-preview">
              <div><span>Principal</span><strong class="tabular">—</strong></div>
              <div><span>Est. Profit</span><strong class="tabular">—</strong></div>
              <div><span>Maturity Value</span><strong class="tabular">—</strong></div>
            </div>
            <button class="btn btn-primary" type="submit">Open FDR Plan</button>
          </form>
        </div>

        <div class="card">
          <div class="card-header"><div><h3>Open DPS (Monthly Savings Scheme)</h3><div class="card-sub">Build wealth with disciplined monthly installments</div></div></div>
          <form id="dps-form">
            <div class="form-group">
              <label>Linked Account</label>
              <select class="form-control" name="linked_account_id">${accOpts}</select>
            </div>
            <div class="form-row">
              <div class="form-group">
                <label>Monthly Installment (Min ৳500)</label>
                <input class="form-control tabular" id="dps-amt" name="amount" type="number" min="500" value="3000" required />
              </div>
              <div class="form-group">
                <label>Tenure</label>
                <select class="form-control" id="dps-tenure" name="tenure_months">
                  ${Object.entries(dpsRates).map(([m, r]) => `<option value="${m}" ${m === '24' ? 'selected' : ''}>${m} Months (${r}% p.a.)</option>`).join('')}
                </select>
              </div>
            </div>
            <div class="calc-summary" id="dps-preview">
              <div><span>Total Deposit</span><strong class="tabular">—</strong></div>
              <div><span>Est. Profit</span><strong class="tabular">—</strong></div>
              <div><span>Maturity Value</span><strong class="tabular">—</strong></div>
            </div>
            <button class="btn btn-accent" type="submit">Start DPS Plan</button>
          </form>
        </div>
      </div>

      <div class="card">
        <div class="card-header"><h3>Active & Closed Term Deposits</h3></div>
        ${state.cache.termDeposits.length ? `
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Plan #</th>
                  <th>Scheme</th>
                  <th>Rate</th>
                  <th>Progress</th>
                  <th class="text-right">Deposited</th>
                  <th class="text-right">Maturity Value</th>
                  <th>Maturity Date</th>
                  <th>Status</th>
                  <th class="text-right">Action</th>
                </tr>
              </thead>
              <tbody>
                ${state.cache.termDeposits.map((td) => `
                  <tr>
                    <td class="mono"><strong>${esc(td.deposit_number)}</strong></td>
                    <td><span class="badge badge-info">${esc(td.scheme_type)}</span></td>
                    <td class="tabular">${td.interest_rate}%</td>
                    <td>${td.scheme_type === 'DPS' ? `${td.installments_paid} / ${td.tenure_months} inst.` : `${td.tenure_months} mo lump-sum`}</td>
                    <td class="text-right tabular">${fmtMoney(td.total_deposited)}</td>
                    <td class="text-right tabular"><strong>${fmtMoney(td.maturity_amount)}</strong></td>
                    <td>${esc(td.maturity_date)}</td>
                    <td>${statusBadge(td.status)}</td>
                    <td class="text-right" style="white-space:nowrap">
                      ${td.status === 'active' ? `
                        ${td.scheme_type === 'DPS' && td.installments_paid < td.tenure_months ? `<button class="btn btn-outline btn-sm" data-pay-dps="${td.id}">Pay Inst.</button>` : ''}
                        <button class="btn btn-danger btn-sm" data-encash-td="${td.id}" data-encash-no="${esc(td.deposit_number)}">Encash</button>
                      ` : '—'}
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        ` : '<div class="empty-state">No FDR or DPS deposits opened yet.</div>'}
      </div>
    `;
  }

  function viewStatements() {
    const p = state.stmtParams;
    const st = state.cache.statement;
    const qs = new URLSearchParams();
    if (p.from) qs.set('from', p.from);
    if (p.to) qs.set('to', p.to);
    const pdfUrl = p.account_id ? `/api/statements/${p.account_id}/pdf?${qs}` : '#';
    const csvUrl = p.account_id ? `/api/statements/${p.account_id}/csv?${qs}` : '#';

    return `
      <div class="card no-print" style="margin-bottom:18px">
        <form id="stmt-filter-form" class="filter-bar">
          <div class="form-group">
            <label>Select Account</label>
            <select class="form-control" name="account_id">
              ${state.cache.accounts.map((a) => `<option value="${a.id}" ${String(a.id) === String(p.account_id) ? 'selected' : ''}>${esc(a.title)} (${esc(a.account_number)})</option>`).join('')}
            </select>
          </div>
          <div class="form-group">
            <label>From Date</label>
            <input class="form-control" type="date" name="from" value="${esc(p.from)}" />
          </div>
          <div class="form-group">
            <label>To Date</label>
            <input class="form-control" type="date" name="to" value="${esc(p.to)}" />
          </div>
          <button class="btn btn-primary" type="submit">Generate</button>
          <a class="btn btn-accent" href="${pdfUrl}" target="_blank" rel="noopener">${icons.download} PDF</a>
          <a class="btn btn-outline" href="${csvUrl}">${icons.download} CSV</a>
          <button class="btn btn-outline" type="button" id="btn-print-stmt">Print</button>
        </form>
      </div>

      ${st ? `
        <div class="statement-paper">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid var(--brand);padding-bottom:16px;margin-bottom:18px;flex-wrap:wrap;gap:12px">
            <div>
              <h2 style="margin:0;color:var(--brand)">${esc(state.config.bankName)}</h2>
              <div class="text-muted" style="font-size:0.84rem">${esc(state.config.branch)} · Routing: ${esc(state.config.routing)}</div>
            </div>
            <div style="text-align:right">
              <div style="font-weight:800;letter-spacing:0.06em;color:var(--brand)">OFFICIAL BANK STATEMENT</div>
              <div class="text-muted" style="font-size:0.82rem">Period: ${esc(st.statementPeriod)}</div>
            </div>
          </div>

          <div class="grid grid-2" style="margin-bottom:18px;font-size:0.88rem">
            <div>
              <strong>${esc(st.owner.full_name)}</strong><br/>
              ${esc(st.owner.email)}<br/>
              ${esc(st.owner.phone || '')}<br/>
              ${esc(st.owner.address || 'Dhaka, Bangladesh')}
            </div>
            <div style="text-align:right">
              Account No: <strong class="mono">${esc(st.account.account_number)}</strong><br/>
              Type: <strong>${esc(st.account.account_type)}</strong> · Rate: ${st.account.interest_rate}% p.a.<br/>
              Status: ${statusBadge(st.account.status)}
            </div>
          </div>

          <div class="grid grid-4" style="margin-bottom:18px">
            <div style="padding:12px;background:var(--surface-2);border-radius:8px">
              <div style="font-size:0.72rem;color:var(--text-subtle);font-weight:700">OPENING BALANCE</div>
              <div class="tabular" style="font-size:1.1rem;font-weight:800">${fmtMoney(st.summary.opening_balance)}</div>
            </div>
            <div style="padding:12px;background:var(--success-bg);border-radius:8px">
              <div style="font-size:0.72rem;color:var(--success);font-weight:700">TOTAL CREDITS</div>
              <div class="tabular" style="font-size:1.1rem;font-weight:800;color:var(--success)">+${fmtMoney(st.summary.total_credits)}</div>
            </div>
            <div style="padding:12px;background:var(--danger-bg);border-radius:8px">
              <div style="font-size:0.72rem;color:var(--danger);font-weight:700">TOTAL DEBITS</div>
              <div class="tabular" style="font-size:1.1rem;font-weight:800;color:var(--danger)">-${fmtMoney(st.summary.total_debits)}</div>
            </div>
            <div style="padding:12px;background:var(--brand-soft);border-radius:8px">
              <div style="font-size:0.72rem;color:var(--brand);font-weight:700">CLOSING BALANCE</div>
              <div class="tabular" style="font-size:1.1rem;font-weight:800;color:var(--brand)">${fmtMoney(st.summary.closing_balance)}</div>
            </div>
          </div>

          ${renderTxTable(st.transactions)}
        </div>
      ` : '<div class="card empty-state">Select an account to preview your bank statement.</div>'}
    `;
  }

  function viewBeneficiaries() {
    return `
      <div class="grid grid-overview">
        <div class="card">
          <div class="card-header"><h3>Saved Recipients</h3></div>
          ${state.cache.beneficiaries.length ? `
            <div class="table-wrap">
              <table>
                <thead><tr><th>Nickname</th><th>Account Holder</th><th>Account Number</th><th class="text-right">Action</th></tr></thead>
                <tbody>
                  ${state.cache.beneficiaries.map((b) => `
                    <tr>
                      <td><strong>${esc(b.nickname)}</strong></td>
                      <td>${esc(b.account_holder)}</td>
                      <td class="mono">${esc(b.account_number)}</td>
                      <td class="text-right">
                        <button class="btn btn-danger btn-sm" data-del-ben="${b.id}">Remove</button>
                      </td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          ` : '<div class="empty-state">No beneficiaries saved yet.</div>'}
        </div>
        <div class="card">
          <div class="card-header"><h3>Add New Beneficiary</h3></div>
          <form id="add-ben-form">
            <div class="form-group">
              <label>Nickname</label>
              <input class="form-control" name="nickname" required placeholder="e.g. Father / Tuition / Office" />
            </div>
            <div class="form-group">
              <label>PadmaTrust Account Number</label>
              <input class="form-control mono" name="account_number" required placeholder="Enter 12-digit account number" />
            </div>
            <button class="btn btn-primary btn-block" type="submit">Save Beneficiary</button>
          </form>
        </div>
      </div>
    `;
  }

  function viewProfile() {
    const u = state.user;
    return `
      <div class="grid grid-2">
        <div class="card">
          <div class="card-header"><h3>Personal Information</h3></div>
          <form id="profile-form">
            <div class="form-group">
              <label>Full Name</label>
              <input class="form-control" name="full_name" value="${esc(u.full_name)}" required />
            </div>
            <div class="form-group">
              <label>Email (read-only)</label>
              <input class="form-control" value="${esc(u.email)}" disabled />
            </div>
            <div class="form-row">
              <div class="form-group">
                <label>Phone</label>
                <input class="form-control" name="phone" value="${esc(u.phone)}" />
              </div>
              <div class="form-group">
                <label>NID Number</label>
                <input class="form-control" name="nid" value="${esc(u.nid)}" />
              </div>
            </div>
            <div class="form-group">
              <label>Address</label>
              <input class="form-control" name="address" value="${esc(u.address)}" />
            </div>
            <button class="btn btn-primary" type="submit">Save Changes</button>
          </form>
        </div>
        <div class="card">
          <div class="card-header"><h3>Change Password</h3></div>
          <form id="password-form">
            <div class="form-group">
              <label>Current Password</label>
              <input class="form-control" name="current_password" type="password" required />
            </div>
            <div class="form-group">
              <label>New Password (min 6 characters)</label>
              <input class="form-control" name="new_password" type="password" minlength="6" required />
            </div>
            <button class="btn btn-accent" type="submit">Update Password</button>
          </form>
        </div>
      </div>
    `;
  }

  // ==================== Admin Views ====================
  function viewAdminOverview() {
    const ov = state.cache.adminOverview;
    if (!ov) return '<div class="card">Loading admin metrics...</div>';
    const k = ov.kpis;

    return `
      <div class="grid grid-4" style="margin-bottom:18px">
        <div class="card kpi-card">
          <div class="kpi-label">Total Bank Deposits <span class="kpi-icon">${icons.wallet}</span></div>
          <div class="kpi-value tabular">${fmtMoney(k.total_deposits)}</div>
          <div class="kpi-foot">${k.active_accounts} active / ${k.frozen_accounts} frozen accounts</div>
        </div>
        <div class="card kpi-card">
          <div class="kpi-label">Loan Portfolio <span class="kpi-icon red">${icons.loan}</span></div>
          <div class="kpi-value tabular">${fmtMoney(k.active_loan_portfolio)}</div>
          <div class="kpi-foot"><strong>${k.pending_loans}</strong> pending approval(s)</div>
        </div>
        <div class="card kpi-card">
          <div class="kpi-label">FDR & DPS Pool <span class="kpi-icon green">${icons.piggy}</span></div>
          <div class="kpi-value tabular">${fmtMoney(k.active_term_deposits)}</div>
          <div class="kpi-foot">Active customer deposits</div>
        </div>
        <div class="card kpi-card">
          <div class="kpi-label">Total Customers <span class="kpi-icon gold">${icons.users}</span></div>
          <div class="kpi-value tabular">${k.total_customers}</div>
          <div class="kpi-foot">${k.transaction_count} ledger transactions</div>
        </div>
      </div>

      <div class="grid grid-overview">
        <div class="card">
          <div class="card-header"><h3>Institution Cashflow</h3></div>
          ${renderCashflowChart(ov.monthly_cashflow)}
        </div>
        <div class="card">
          <div class="card-header"><h3>Deposits by Account Type</h3></div>
          ${renderAccountDonut(ov.by_account_type)}
        </div>
      </div>
    `;
  }

  function viewAdminUsers() {
    return `
      <div class="card">
        <div class="card-header"><h3>Registered Users (${state.cache.adminUsers.length})</h3></div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Email</th>
                <th>Role</th>
                <th>Accounts</th>
                <th class="text-right">Total Balance</th>
                <th>Status</th>
                <th class="text-right">Action</th>
              </tr>
            </thead>
            <tbody>
              ${state.cache.adminUsers.map((u) => `
                <tr>
                  <td><strong>${esc(u.full_name)}</strong><div class="text-muted" style="font-size:0.78rem">${esc(u.phone || '')}</div></td>
                  <td>${esc(u.email)}</td>
                  <td><span class="badge badge-${u.role === 'admin' ? 'warning' : 'info'}">${esc(u.role)}</span></td>
                  <td>${u.account_count}</td>
                  <td class="text-right tabular">${fmtMoney(u.total_balance)}</td>
                  <td>${statusBadge(u.status)}</td>
                  <td class="text-right">
                    ${u.id !== state.user.id ? `
                      <button class="btn btn-sm ${u.status === 'active' ? 'btn-danger' : 'btn-success'}"
                        data-toggle-user="${u.id}" data-next-status="${u.status === 'active' ? 'suspended' : 'active'}">
                        ${u.status === 'active' ? 'Suspend' : 'Activate'}
                      </button>
                    ` : '<span class="text-muted">You</span>'}
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  function viewAdminAccounts() {
    return `
      <div class="card">
        <div class="card-header"><h3>All Bank Accounts (${state.cache.adminAccounts.length})</h3></div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Account No</th>
                <th>Title & Holder</th>
                <th>Type</th>
                <th class="text-right">Balance</th>
                <th>Status</th>
                <th class="text-right">Controls</th>
              </tr>
            </thead>
            <tbody>
              ${state.cache.adminAccounts.map((a) => `
                <tr>
                  <td class="mono"><strong>${esc(a.account_number)}</strong></td>
                  <td>${esc(a.title)}<div class="text-muted" style="font-size:0.78rem">${esc(a.owner_name)} · ${esc(a.owner_email)}</div></td>
                  <td><span class="badge badge-info">${esc(a.account_type)}</span></td>
                  <td class="text-right tabular"><strong>${fmtMoney(a.balance)}</strong></td>
                  <td>${statusBadge(a.status)}</td>
                  <td class="text-right" style="white-space:nowrap">
                    <button class="btn btn-outline btn-sm" data-admin-dep="${a.id}" data-acc-no="${esc(a.account_number)}">Deposit</button>
                    ${a.status === 'active'
                      ? `<button class="btn btn-accent btn-sm" data-acc-status="${a.id}" data-status="frozen">Freeze</button>`
                      : `<button class="btn btn-success btn-sm" data-acc-status="${a.id}" data-status="active">Activate</button>`}
                    <a class="btn btn-ghost btn-sm" href="/api/statements/${a.id}/pdf" target="_blank" rel="noopener">PDF</a>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  function viewAdminLoans() {
    const f = state.adminLoanFilter;
    return `
      <div class="sub-tabs">
        ${['all', 'pending', 'approved', 'rejected', 'paid_off'].map((st) =>
          `<button class="sub-tab ${f === st ? 'active' : ''}" data-loan-filter="${st}">${esc(st.replace('_', ' ').toUpperCase())}</button>`
        ).join('')}
      </div>
      <div class="card">
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Loan #</th>
                <th>Applicant</th>
                <th>Product</th>
                <th class="text-right">Principal</th>
                <th>Tenure / EMI</th>
                <th>Purpose</th>
                <th>Status</th>
                <th class="text-right">Decision</th>
              </tr>
            </thead>
            <tbody>
              ${state.cache.adminLoans.length ? state.cache.adminLoans.map((l) => `
                <tr>
                  <td class="mono"><strong>${esc(l.loan_number)}</strong></td>
                  <td>${esc(l.owner_name)}<div class="mono text-muted" style="font-size:0.76rem">${esc(l.account_number)}</div></td>
                  <td>${esc(l.loan_type)} (${l.interest_rate}%)</td>
                  <td class="text-right tabular"><strong>${fmtMoney(l.principal)}</strong></td>
                  <td class="tabular">${l.term_months} mo · ${fmtMoney(l.monthly_emi)}</td>
                  <td style="max-width:200px">${esc(l.purpose || '—')}</td>
                  <td>${statusBadge(l.status)}</td>
                  <td class="text-right" style="white-space:nowrap">
                    ${l.status === 'pending' ? `
                      <button class="btn btn-success btn-sm" data-decide-loan="${l.id}" data-decision="approve">Approve</button>
                      <button class="btn btn-danger btn-sm" data-decide-loan="${l.id}" data-decision="reject">Reject</button>
                    ` : '<span class="text-muted">Decided</span>'}
                  </td>
                </tr>
              `).join('') : '<tr><td colspan="8" class="empty-state">No loan records found.</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  function viewAdminLedger() {
    return `
      <div class="card">
        <div class="card-header"><h3>Global Bank Ledger (Latest ${state.cache.adminTransactions.length})</h3></div>
        ${renderTxTable(state.cache.adminTransactions, { showOwner: true })}
      </div>
    `;
  }

  function viewAdminAudit() {
    return `
      <div class="card">
        <div class="card-header"><h3>Audit Trail (${state.cache.adminLogs.length} events)</h3></div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>Timestamp</th><th>Actor</th><th>Action</th><th>Entity</th><th>Details</th><th>IP</th></tr>
            </thead>
            <tbody>
              ${state.cache.adminLogs.map((log) => `
                <tr>
                  <td style="white-space:nowrap">${esc(fmtDateTime(log.created_at))}</td>
                  <td>${esc(log.actor_email)}</td>
                  <td><span class="badge badge-neutral">${esc(log.action)}</span></td>
                  <td class="mono">${esc(log.entity)} ${log.entity_id ? `#${esc(log.entity_id)}` : ''}</td>
                  <td>${esc(log.details)}</td>
                  <td class="mono text-muted">${esc(log.ip_address)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  // ==================== Shell Renderer ====================
  function render() {
    if (!state.user) return renderAuth();

    const { customer, admin } = getNavItems();
    const [title, subtitle] = viewTitle(state.view);

    let contentHtml = '';
    switch (state.view) {
      case 'overview': contentHtml = viewOverview(); break;
      case 'accounts': contentHtml = viewAccounts(); break;
      case 'transfer': contentHtml = viewTransfer(); break;
      case 'transactions': contentHtml = viewTransactions(); break;
      case 'loans': contentHtml = viewLoans(); break;
      case 'deposits': contentHtml = viewDeposits(); break;
      case 'statements': contentHtml = viewStatements(); break;
      case 'beneficiaries': contentHtml = viewBeneficiaries(); break;
      case 'profile': contentHtml = viewProfile(); break;
      case 'admin-overview': contentHtml = viewAdminOverview(); break;
      case 'admin-users': contentHtml = viewAdminUsers(); break;
      case 'admin-accounts': contentHtml = viewAdminAccounts(); break;
      case 'admin-loans': contentHtml = viewAdminLoans(); break;
      case 'admin-ledger': contentHtml = viewAdminLedger(); break;
      case 'admin-audit': contentHtml = viewAdminAudit(); break;
      default: contentHtml = viewOverview();
    }

    const navBtn = (item) => `
      <button class="nav-item ${state.view === item.id ? 'active' : ''}" data-nav="${item.id}">
        ${icons[item.icon] || ''}
        <span>${esc(item.label)}</span>
        ${item.id === 'overview' && state.unreadCount > 0 ? `<span class="nav-badge">${state.unreadCount}</span>` : ''}
      </button>
    `;

    appEl().innerHTML = `
      <div class="shell">
        <div class="sidebar-overlay ${state.sidebarOpen ? 'open' : ''}" id="sidebar-overlay"></div>
        <aside class="sidebar ${state.sidebarOpen ? 'open' : ''}">
          <div class="sidebar-header">
            <div class="brand-mark">
              <div class="brand-logo">PT</div>
              <div>
                <div class="brand-title" style="color:#fff">PadmaTrust</div>
                <div class="brand-sub" style="color:rgba(255,255,255,0.6)">Banking Portal</div>
              </div>
            </div>
          </div>

          <nav class="sidebar-nav">
            ${state.user.role === 'admin' ? `
              <div class="nav-section">Administration</div>
              ${admin.map(navBtn).join('')}
            ` : ''}
            <div class="nav-section">Personal Banking</div>
            ${customer.map(navBtn).join('')}
            <div class="nav-section">Settings</div>
            ${navBtn({ id: 'profile', label: 'Profile & Security', icon: 'user' })}
          </nav>

          <div class="sidebar-footer">
            <div class="user-chip">
              <div class="avatar">${esc(initials(state.user.full_name))}</div>
              <div class="user-meta">
                <strong>${esc(state.user.full_name)}</strong>
                <span>${esc(state.user.role)}</span>
              </div>
            </div>
            <button class="btn btn-sidebar-out btn-sm" id="btn-logout">Sign Out</button>
          </div>
        </aside>

        <div class="main-area">
          <header class="topbar">
            <div class="topbar-left">
              <button class="mobile-menu-btn" id="btn-menu" aria-label="Toggle Menu">${icons.menu}</button>
              <div>
                <h2>${esc(title)}</h2>
                <div class="topbar-sub">${esc(subtitle)}</div>
              </div>
            </div>
            <div class="topbar-actions">
              <span class="live-pill ${state.liveStatus === 'live' ? '' : 'offline'}" id="live-status-pill" title="Real-time Server-Sent Events connection">
                <span class="live-dot"></span>${state.liveStatus === 'live' ? 'Live' : 'Syncing'}
              </span>
              <span class="badge badge-${state.user.role === 'admin' ? 'warning' : 'success'}">${esc(state.user.role)}</span>
              <button class="btn btn-outline btn-sm" data-nav="transfer">Quick Transfer</button>
            </div>
          </header>

          <main class="page-content">
            ${contentHtml}
          </main>
        </div>
      </div>
    `;

    bindEvents();
  }

  // ==================== Event Bindings ====================
  function bindEvents() {
    document.querySelectorAll('[data-nav]').forEach((el) => {
      el.onclick = () => navigate(el.dataset.nav);
    });

    const menuBtn = document.getElementById('btn-menu');
    const overlay = document.getElementById('sidebar-overlay');
    if (menuBtn) {
      menuBtn.onclick = () => {
        state.sidebarOpen = !state.sidebarOpen;
        render();
      };
    }
    if (overlay) {
      overlay.onclick = () => {
        state.sidebarOpen = false;
        render();
      };
    }

    const logoutBtn = document.getElementById('btn-logout');
    if (logoutBtn) {
      logoutBtn.onclick = async () => {
        disconnectRealtime();
        await api('/api/auth/logout', { method: 'POST' });
        state.user = null;
        state.authTab = 'login';
        toast('Signed out safely.', 'info');
        render();
      };
    }

    // Overview quick actions
    document.querySelectorAll('[data-quick]').forEach((btn) => {
      btn.onclick = () => {
        const q = btn.dataset.quick;
        if (q === 'statements') return navigate('statements');
        state.transferTab = q;
        navigate('transfer');
      };
    });

    const viewAllTx = document.getElementById('btn-view-all-tx');
    if (viewAllTx) viewAllTx.onclick = () => navigate('transactions');

    const markRead = document.getElementById('btn-mark-read');
    if (markRead) {
      markRead.onclick = async () => {
        await api('/api/notifications/read-all', { method: 'POST' });
        state.unreadCount = 0;
        await loadViewData('overview');
        render();
      };
    }

    // Accounts view
    const openAccBtn = document.getElementById('btn-open-account');
    if (openAccBtn) {
      openAccBtn.onclick = () => {
        openModal('Open a New Bank Account', `
          <form id="new-acc-form">
            <div class="form-group">
              <label>Account Type</label>
              <select class="form-control" name="account_type">
                <option value="SAVINGS">Savings Account (4.5% p.a. · Min ৳500)</option>
                <option value="CURRENT">Current Account (0.0% p.a. · Min ৳2,000)</option>
                <option value="SALARY">Salary Account (3.0% p.a. · Min ৳0)</option>
              </select>
            </div>
            <div class="form-group">
              <label>Account Title</label>
              <input class="form-control" name="title" placeholder="e.g. Emergency Savings" required />
            </div>
            <div class="form-row">
              <div class="form-group">
                <label>Branch</label>
                <select class="form-control" name="branch">
                  <option>Motijheel Principal Branch</option>
                  <option>Dhanmondi Branch</option>
                  <option>Banani Branch</option>
                  <option>Uttara Branch</option>
                  <option>Agrabad Branch, Chattogram</option>
                </select>
              </div>
              <div class="form-group">
                <label>Opening Deposit (BDT)</label>
                <input class="form-control tabular" name="opening_deposit" type="number" min="0" value="5000" required />
              </div>
            </div>
            <div class="modal-footer">
              <button class="btn btn-primary" type="submit">Open Account</button>
            </div>
          </form>
        `, (close) => {
          document.getElementById('new-acc-form').onsubmit = async (e) => {
            e.preventDefault();
            try {
              const fd = Object.fromEntries(new FormData(e.target).entries());
              const res = await api('/api/accounts', { method: 'POST', body: fd });
              close();
              toast(`Account ${res.account.account_number} opened!`, 'success');
              await loadViewData('accounts');
              render();
            } catch (err) {
              toast(err.message, 'error');
            }
          };
        });
      };
    }

    document.querySelectorAll('[data-stmt-acc]').forEach((b) => {
      b.onclick = () => {
        state.stmtParams.account_id = b.dataset.stmtAcc;
        navigate('statements');
      };
    });
    document.querySelectorAll('[data-transfer-acc]').forEach((b) => {
      b.onclick = () => {
        state.transferTab = 'transfer';
        navigate('transfer');
      };
    });

    // Transfer & Teller tabs
    document.querySelectorAll('[data-ttab]').forEach((b) => {
      b.onclick = () => {
        state.transferTab = b.dataset.ttab;
        render();
      };
    });

    const verifyBtn = document.getElementById('btn-verify-acc');
    if (verifyBtn) {
      verifyBtn.onclick = async () => {
        const num = document.getElementById('trf-to-acc').value.trim();
        const hint = document.getElementById('verify-result');
        if (!num) return;
        try {
          const res = await api(`/api/accounts/lookup?account_number=${encodeURIComponent(num)}`);
          hint.innerHTML = `<span style="color:var(--success);font-weight:600">Verified: ${esc(res.account.owner_name)} (${esc(res.account.account_type)}, ${esc(res.account.status)})</span>`;
        } catch (err) {
          hint.innerHTML = `<span style="color:var(--danger);font-weight:600">${esc(err.message)}</span>`;
        }
      };
    }

    document.querySelectorAll('[data-pick-ben]').forEach((b) => {
      b.onclick = () => {
        state.transferTab = 'transfer';
        render();
        setTimeout(() => {
          const input = document.getElementById('trf-to-acc');
          if (input) {
            input.value = b.dataset.pickBen;
            document.getElementById('btn-verify-acc')?.click();
          }
        }, 0);
      };
    });

    const transferForm = document.getElementById('transfer-form');
    if (transferForm) {
      transferForm.onsubmit = async (e) => {
        e.preventDefault();
        try {
          const body = Object.fromEntries(new FormData(e.target).entries());
          const res = await api('/api/transactions/transfer', { method: 'POST', body });
          toast(`Sent successfully to ${res.to_account_name}! Ref: ${res.reference_no}`, 'success');
          await loadViewData('transfer');
          render();
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    }

    const depositForm = document.getElementById('deposit-form');
    if (depositForm) {
      depositForm.onsubmit = async (e) => {
        e.preventDefault();
        try {
          const body = Object.fromEntries(new FormData(e.target).entries());
          const res = await api('/api/transactions/deposit', { method: 'POST', body });
          toast(`Deposit successful! Ref: ${res.reference_no}`, 'success');
          await loadViewData('transfer');
          render();
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    }

    const withdrawForm = document.getElementById('withdraw-form');
    if (withdrawForm) {
      withdrawForm.onsubmit = async (e) => {
        e.preventDefault();
        try {
          const body = Object.fromEntries(new FormData(e.target).entries());
          const res = await api('/api/transactions/withdraw', { method: 'POST', body });
          toast(`Withdrawal complete! Ref: ${res.reference_no}`, 'success');
          await loadViewData('transfer');
          render();
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    }

    // Transactions filter
    const txFilterForm = document.getElementById('tx-filter-form');
    if (txFilterForm) {
      txFilterForm.onsubmit = async (e) => {
        e.preventDefault();
        state.txFilters = Object.fromEntries(new FormData(e.target).entries());
        await loadViewData('transactions');
        render();
      };
    }
    const resetTxBtn = document.getElementById('btn-reset-tx-filter');
    if (resetTxBtn) {
      resetTxBtn.onclick = async () => {
        state.txFilters = { account_id: 'all', type: 'ALL', q: '', from: '', to: '' };
        await loadViewData('transactions');
        render();
      };
    }

    // Loan Calculator & Apply
    const updateLoanPreview = () => {
      const box = document.getElementById('loan-calc-preview');
      if (!box) return;
      const type = document.getElementById('loan-type').value;
      const rate = state.config.rates.LOAN[type] || 10;
      const principal = document.getElementById('loan-principal').value;
      const months = document.getElementById('loan-months').value;
      const calc = calcEmiPreview(principal, rate, months);
      box.innerHTML = `
        <div><span>Monthly EMI</span><strong class="tabular">${fmtMoney(calc.emi)}</strong></div>
        <div><span>Total Interest</span><strong class="tabular">${fmtMoney(calc.interest)}</strong></div>
        <div><span>Total Payable</span><strong class="tabular">${fmtMoney(calc.total)}</strong></div>
      `;
    };
    if (document.getElementById('loan-calc-preview')) {
      updateLoanPreview();
      ['loan-type', 'loan-principal', 'loan-months'].forEach((id) => {
        document.getElementById(id).oninput = updateLoanPreview;
        document.getElementById(id).onchange = updateLoanPreview;
      });
    }

    const loanForm = document.getElementById('loan-apply-form');
    if (loanForm) {
      loanForm.onsubmit = async (e) => {
        e.preventDefault();
        try {
          const body = Object.fromEntries(new FormData(e.target).entries());
          const res = await api('/api/loans/apply', { method: 'POST', body });
          toast(`Loan ${res.loan.loan_number} submitted for approval!`, 'success');
          await loadViewData('loans');
          render();
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    }

    document.querySelectorAll('[data-repay-loan]').forEach((btn) => {
      btn.onclick = () => {
        const loanId = btn.dataset.repayLoan;
        const emi = Number(btn.dataset.repayEmi);
        const rem = Number(btn.dataset.repayRem);
        const suggested = Math.min(emi, rem).toFixed(2);
        const opts = state.cache.accounts.filter((a) => a.status === 'active')
          .map((a) => `<option value="${a.id}">${esc(a.account_number)} — ${fmtMoney(a.balance)}</option>`).join('');
        openModal('Repay Loan Installment', `
          <form id="repay-form">
            <div class="form-group">
              <label>Pay From Account</label>
              <select class="form-control" name="account_id">${opts}</select>
            </div>
            <div class="form-group">
              <label>Payment Amount (Remaining: ${fmtMoney(rem)})</label>
              <input class="form-control tabular" name="amount" type="number" step="0.01" min="100" max="${rem}" value="${suggested}" required />
            </div>
            <div class="modal-footer">
              <button class="btn btn-success" type="submit">Pay Now</button>
            </div>
          </form>
        `, (close) => {
          document.getElementById('repay-form').onsubmit = async (e) => {
            e.preventDefault();
            try {
              const body = Object.fromEntries(new FormData(e.target).entries());
              await api(`/api/loans/${loanId}/repay`, { method: 'POST', body });
              close();
              toast('Loan repayment posted successfully!', 'success');
              await loadViewData('loans');
              render();
            } catch (err) {
              toast(err.message, 'error');
            }
          };
        });
      };
    });

    // FDR & DPS Previews & Forms
    const updateFdr = () => {
      const box = document.getElementById('fdr-preview');
      if (!box) return;
      const m = document.getElementById('fdr-tenure').value;
      const r = state.config.rates.FDR[m] || 9;
      const p = document.getElementById('fdr-amt').value;
      const c = calcFdrPreview(p, r, m);
      box.innerHTML = `
        <div><span>Principal</span><strong class="tabular">${fmtMoney(c.invested)}</strong></div>
        <div><span>Est. Profit</span><strong class="tabular">${fmtMoney(c.profit)}</strong></div>
        <div><span>Maturity Value</span><strong class="tabular">${fmtMoney(c.maturity)}</strong></div>
      `;
    };
    const updateDps = () => {
      const box = document.getElementById('dps-preview');
      if (!box) return;
      const m = document.getElementById('dps-tenure').value;
      const r = state.config.rates.DPS[m] || 8.75;
      const amt = document.getElementById('dps-amt').value;
      const c = calcDpsPreview(amt, r, m);
      box.innerHTML = `
        <div><span>Total Deposit</span><strong class="tabular">${fmtMoney(c.invested)}</strong></div>
        <div><span>Est. Profit</span><strong class="tabular">${fmtMoney(c.profit)}</strong></div>
        <div><span>Maturity Value</span><strong class="tabular">${fmtMoney(c.maturity)}</strong></div>
      `;
    };
    if (document.getElementById('fdr-preview')) {
      updateFdr();
      document.getElementById('fdr-amt').oninput = updateFdr;
      document.getElementById('fdr-tenure').onchange = updateFdr;
    }
    if (document.getElementById('dps-preview')) {
      updateDps();
      document.getElementById('dps-amt').oninput = updateDps;
      document.getElementById('dps-tenure').onchange = updateDps;
    }

    const fdrForm = document.getElementById('fdr-form');
    if (fdrForm) {
      fdrForm.onsubmit = async (e) => {
        e.preventDefault();
        try {
          const body = { ...Object.fromEntries(new FormData(e.target).entries()), scheme_type: 'FDR' };
          const res = await api('/api/term-deposits', { method: 'POST', body });
          toast(`FDR ${res.term_deposit.deposit_number} opened!`, 'success');
          await loadViewData('deposits');
          render();
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    }

    const dpsForm = document.getElementById('dps-form');
    if (dpsForm) {
      dpsForm.onsubmit = async (e) => {
        e.preventDefault();
        try {
          const body = { ...Object.fromEntries(new FormData(e.target).entries()), scheme_type: 'DPS' };
          const res = await api('/api/term-deposits', { method: 'POST', body });
          toast(`DPS ${res.term_deposit.deposit_number} started!`, 'success');
          await loadViewData('deposits');
          render();
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    }

    document.querySelectorAll('[data-pay-dps]').forEach((b) => {
      b.onclick = async () => {
        try {
          const res = await api(`/api/term-deposits/${b.dataset.payDps}/installment`, { method: 'POST' });
          toast(`Installment #${res.term_deposit.installments_paid} paid!`, 'success');
          await loadViewData('deposits');
          render();
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    });

    document.querySelectorAll('[data-encash-td]').forEach((b) => {
      b.onclick = async () => {
        if (!confirm(`Encash ${b.dataset.encashNo}? Early encashment incurs a 1.5% fee on deposited principal.`)) return;
        try {
          const res = await api(`/api/term-deposits/${b.dataset.encashTd}/encash`, { method: 'POST' });
          toast(`Credited ${fmtMoney(res.payout)} to linked account.`, 'success');
          await loadViewData('deposits');
          render();
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    });

    // Statements
    const stmtForm = document.getElementById('stmt-filter-form');
    if (stmtForm) {
      stmtForm.onsubmit = async (e) => {
        e.preventDefault();
        state.stmtParams = Object.fromEntries(new FormData(e.target).entries());
        await loadViewData('statements');
        render();
      };
    }
    const printBtn = document.getElementById('btn-print-stmt');
    if (printBtn) printBtn.onclick = () => window.print();

    // Beneficiaries
    const addBenForm = document.getElementById('add-ben-form');
    if (addBenForm) {
      addBenForm.onsubmit = async (e) => {
        e.preventDefault();
        try {
          const body = Object.fromEntries(new FormData(e.target).entries());
          await api('/api/beneficiaries', { method: 'POST', body });
          toast('Beneficiary saved!', 'success');
          await loadViewData('beneficiaries');
          render();
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    }
    document.querySelectorAll('[data-del-ben]').forEach((b) => {
      b.onclick = async () => {
        try {
          await api(`/api/beneficiaries/${b.dataset.delBen}`, { method: 'DELETE' });
          toast('Beneficiary removed.', 'info');
          await loadViewData('beneficiaries');
          render();
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    });

    // Profile & Password
    const profileForm = document.getElementById('profile-form');
    if (profileForm) {
      profileForm.onsubmit = async (e) => {
        e.preventDefault();
        try {
          const body = Object.fromEntries(new FormData(e.target).entries());
          const res = await api('/api/auth/profile', { method: 'PATCH', body });
          state.user = res.user;
          toast('Profile updated!', 'success');
          render();
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    }
    const passForm = document.getElementById('password-form');
    if (passForm) {
      passForm.onsubmit = async (e) => {
        e.preventDefault();
        try {
          const body = Object.fromEntries(new FormData(e.target).entries());
          await api('/api/auth/change-password', { method: 'POST', body });
          e.target.reset();
          toast('Password updated securely!', 'success');
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    }

    // Admin Users
    document.querySelectorAll('[data-toggle-user]').forEach((b) => {
      b.onclick = async () => {
        try {
          await api(`/api/admin/users/${b.dataset.toggleUser}/status`, {
            method: 'PATCH',
            body: { status: b.dataset.nextStatus },
          });
          toast(`User status updated to ${b.dataset.nextStatus}.`, 'success');
          await loadViewData('admin-users');
          render();
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    });

    // Admin Accounts
    document.querySelectorAll('[data-acc-status]').forEach((b) => {
      b.onclick = async () => {
        try {
          await api(`/api/accounts/${b.dataset.accStatus}/status`, {
            method: 'PATCH',
            body: { status: b.dataset.status },
          });
          toast(`Account status updated to ${b.dataset.status}.`, 'success');
          await loadViewData('admin-accounts');
          render();
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    });

    document.querySelectorAll('[data-admin-dep]').forEach((b) => {
      b.onclick = () => {
        const accId = b.dataset.adminDep;
        const accNo = b.dataset.accNo;
        openModal(`Teller Deposit — ${accNo}`, `
          <form id="admin-dep-form">
            <div class="form-group">
              <label>Amount (BDT)</label>
              <input class="form-control tabular" name="amount" type="number" min="10" step="0.01" required />
            </div>
            <div class="form-group">
              <label>Description</label>
              <input class="form-control" name="description" value="Branch teller cash deposit" />
            </div>
            <div class="modal-footer">
              <button class="btn btn-success" type="submit">Post Deposit</button>
            </div>
          </form>
        `, (close) => {
          document.getElementById('admin-dep-form').onsubmit = async (e) => {
            e.preventDefault();
            try {
              const body = { ...Object.fromEntries(new FormData(e.target).entries()), account_id: accId };
              await api('/api/transactions/deposit', { method: 'POST', body });
              close();
              toast(`Deposit credited to ${accNo}!`, 'success');
              await loadViewData('admin-accounts');
              render();
            } catch (err) {
              toast(err.message, 'error');
            }
          };
        });
      };
    });

    // Admin Loans
    document.querySelectorAll('[data-loan-filter]').forEach((b) => {
      b.onclick = async () => {
        state.adminLoanFilter = b.dataset.loanFilter;
        await loadViewData('admin-loans');
        render();
      };
    });

    document.querySelectorAll('[data-decide-loan]').forEach((b) => {
      b.onclick = () => {
        const loanId = b.dataset.decideLoan;
        const decision = b.dataset.decision;
        openModal(`${decision === 'approve' ? 'Approve & Disburse' : 'Reject'} Loan`, `
          <form id="loan-decision-form">
            <p class="text-muted" style="margin-top:0">
              ${decision === 'approve'
                ? 'Approving this loan will automatically credit the principal amount to the customer account.'
                : 'Provide a clear reason for rejecting this loan application.'}
            </p>
            <div class="form-group">
              <label>Credit Committee Note</label>
              <input class="form-control" name="admin_note" placeholder="${decision === 'approve' ? 'Approved after KYC verification' : 'Insufficient credit history'}" />
            </div>
            <div class="modal-footer">
              <button class="btn ${decision === 'approve' ? 'btn-success' : 'btn-danger'}" type="submit">
                Confirm ${decision === 'approve' ? 'Approval' : 'Rejection'}
              </button>
            </div>
          </form>
        `, (close) => {
          document.getElementById('loan-decision-form').onsubmit = async (e) => {
            e.preventDefault();
            try {
              const adminNote = new FormData(e.target).get('admin_note');
              await api(`/api/loans/${loanId}/decision`, {
                method: 'PATCH',
                body: { decision, admin_note: adminNote },
              });
              close();
              toast(`Loan ${decision === 'approve' ? 'approved & disbursed' : 'rejected'}!`, 'success');
              await loadViewData('admin-loans');
              render();
            } catch (err) {
              toast(err.message, 'error');
            }
          };
        });
      };
    });
  }

  // ==================== Bootstrap ====================
  async function init() {
    try {
      const me = await api('/api/auth/me');
      state.config = me.config;
      state.user = me.user;
      state.unreadCount = me.unread_notifications || 0;
      if (state.user) {
        state.view = state.user.role === 'admin' ? 'admin-overview' : 'overview';
        connectRealtime();
        await loadViewData(state.view);
      }
      render();
    } catch (err) {
      appEl().innerHTML = `<div style="padding:40px;text-align:center"><h2>Unable to connect to banking server</h2><p>${esc(err.message)}</p></div>`;
    }
  }

  init();
})();
