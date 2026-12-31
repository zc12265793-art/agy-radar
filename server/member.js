const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => Number(n || 0).toLocaleString();
const fmtCny = (n) => '¥' + Number(n || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtK = (n) => { const v = Number(n || 0); return v >= 1e9 ? (v / 1e9).toFixed(2) + 'B' : v >= 1e6 ? (v / 1e6).toFixed(2) + 'M' : v >= 1e3 ? (v / 1e3).toFixed(1) + 'K' : String(v); };
const localYMD = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const localYM = (d = new Date()) => localYMD(d).slice(0, 7);

let authMode = 'login';
let currentGroupId = '';
let viewerMemberId = null;
let selectedMemberId = null;
let selectedMonth = localYM();
let selectedDate = '';
let selectedPool = 'all';
let lastDashData = null;
let lastFetchMs = 0;
let detailAbortCtrl = null;

function showAuthErr(msg) {
  const el = document.getElementById('authErr');
  if (!el) return;
  el.textContent = msg || '';
  el.style.display = msg ? 'block' : 'none';
}

function switchAuthTab(mode) {
  authMode = mode === 'register' ? 'register' : 'login';
  document.getElementById('tabLogin').classList.toggle('active', authMode === 'login');
  document.getElementById('tabRegister').classList.toggle('active', authMode === 'register');
  document.getElementById('authJoinCode').style.display = authMode === 'register' ? 'block' : 'none';
  document.getElementById('authJoinCode').required = authMode === 'register';
  document.getElementById('authSubmitBtn').textContent = authMode === 'register' ? '验证家庭组并完成注册' : '登录查看我的家庭组';
  showAuthErr('');
}

async function submitAuth(ev) {
  ev.preventDefault();
  showAuthErr('');
  const email = document.getElementById('authEmail').value.trim();
  const password = document.getElementById('authPwd').value;
  const join_code = document.getElementById('authJoinCode').value.trim().toUpperCase();
  const url = authMode === 'register' ? '/api/auth/register' : '/api/auth/login';
  const payload = authMode === 'register' ? { email, password, join_code } : { email, password };
  const btn = document.getElementById('authSubmitBtn');
  btn.disabled = true;
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (d.code === 'NOT_REGISTERED_YET') switchAuthTab('register');
      return showAuthErr(d.error || `请求失败 (${res.status})`);
    }
    enterApp(d.member, d.groups || []);
  } catch (err) {
    showAuthErr('网络异常：' + (err?.message || err));
  } finally {
    btn.disabled = false;
  }
}

function enterApp(member, groups) {
  if (location.search && location.search.includes('code=')) {
    try { history.replaceState(null, '', location.pathname); } catch {}
  }
  document.getElementById('authView').style.display = 'none';
  document.getElementById('appView').style.display = 'block';
  currentGroupId = member?.group_id || (groups[0] && groups[0].group_id) || '';
  viewerMemberId = member?.member_id || null;
  document.getElementById('meBadge').textContent = member?.display_name ? `👤 ${member.display_name}` : '';
  const sel = document.getElementById('myGroupSel');
  if (groups.length > 1) {
    sel.style.display = 'inline-block';
    sel.innerHTML = groups.map(g => `<option value="${esc(g.group_id)}">${esc(g.name || g.group_id)}</option>`).join('');
    sel.value = currentGroupId;
  } else {
    sel.style.display = 'none';
  }
  loadMemberDashboard();
}

function onMyGroupChange() {
  currentGroupId = document.getElementById('myGroupSel').value;
  selectedMemberId = null;
  document.getElementById('detailPanel').style.display = 'none';
  loadMemberDashboard();
}

async function doLogout() {
  await fetch('/api/auth/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {});
  document.getElementById('appView').style.display = 'none';
  document.getElementById('authView').style.display = 'flex';
  document.getElementById('authPwd').value = '';
}

function openPwdModal() { document.getElementById('pwdDrawer').style.display = 'flex'; }
function closePwdModal() { document.getElementById('pwdDrawer').style.display = 'none'; }

async function submitChangePwd(ev) {
  ev.preventDefault();
  const old_password = document.getElementById('oldPwd').value;
  const new_password = document.getElementById('newPwd').value;
  const res = await fetch('/api/auth/change-password', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ old_password, new_password })
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) return alert(d.error || '改密失败');
  alert('密码修改成功！');
  document.getElementById('oldPwd').value = '';
  document.getElementById('newPwd').value = '';
  closePwdModal();
}

function poolColorClass(pct) { return pct == null ? 'c-5h' : pct >= 50 ? 'c-ok' : pct >= 20 ? 'c-warn' : 'c-low'; }

function renderApiValueBanner(apiVal) {
  const sec = document.getElementById('apiValueSection');
  const box = document.getElementById('apiValueBanner');
  if (!apiVal) { sec.style.display = 'none'; return; }
  sec.style.display = 'block';
  const fx = apiVal.fx || {};
  box.innerHTML = `
    <div>
      <div class="value-main-lbl">💰 今日全组 API 等效价值总额（${esc(apiVal.date || '')}）</div>
      <div class="value-big">${fmtCny(apiVal.today_cny)}</div>
      <div class="value-sub">折合 $${Number(apiVal.today_usd || 0).toFixed(2)} USD · 实时汇率 1 USD = ${Number(fx.usd_to_cny || 7.25).toFixed(4)} CNY（与插件同源定价目录 ${esc(fx.catalog_version || '')}）</div>
    </div>
    <div class="value-chips">
      <div class="value-chip"><span>💎 今日 Gemini 池</span><strong>${fmtCny(apiVal.today_by_pool?.Gemini?.cny ?? 0)}</strong></div>
      <div class="value-chip"><span>🟠 今日 Claude &amp; GPT 池</span><strong>${fmtCny(apiVal.today_by_pool?.['Claude & GPT']?.cny ?? 0)}</strong></div>
      <div class="value-chip"><span>📅 近 7 天全组累计</span><strong>${fmtCny(apiVal.week_7d_cny)}</strong></div>
    </div>`;
}

function renderOfficialPools(familyPools) {
  const box = document.getElementById('officialPoolsGrid');
  const pools = familyPools?.official_pools || [];
  if (!pools.length) { box.innerHTML = '<div class="empty">暂无官方额度池数据</div>'; return; }
  box.innerHTML = pools.map(p => {
    const isC = /claude|gpt/i.test(p.pool_key);
    const r5 = p.remaining_5h_pct, r7 = p.remaining_weekly_pct;
    const reset5 = p.reset_5h_time ? '重置 ' + new Date(p.reset_5h_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    const reset7 = p.reset_weekly_time ? '重置 ' + new Date(p.reset_weekly_time).toLocaleDateString() : '';
    const srcLabel = p.quota_source === 'peer_relay' ? '组员实时接力于 ' : p.quota_source === 'shared_live' ? '全员实时同步于 ' : '组长核准于 ';
    const upd = p.updated_at ? srcLabel + new Date(p.updated_at * 1000).toLocaleTimeString() : '待同步';
    const peerHtml = p.peer_sample_count > 0
      ? `<div class="muted" style="font-size:11.5px;margin-top:8px;">👥 组员在线快照 (${p.peer_sample_count}人)：5h 剩 <strong>${p.peer_ref_5h_pct ?? '-'}%</strong> ｜ 周池剩 <strong>${p.peer_ref_weekly_pct ?? '-'}%</strong>${p.quota_source === 'peer_relay' ? '（组长离线 >15m，当前自动接力生效中）' : ''}</div>`
      : '';
    const warnHtml = p.has_unreported_drain
      ? `<div class="pool-warn">⚠️ 该池官方已耗 5h ${p.used_5h_pct ?? '-'}% / 周 ${p.used_weekly_pct ?? '-'}%，存在未接入插件成员或设备消耗</div>`
      : '';
    return `<div class="pool-card">
      <div class="pool-head"><span class="pool-title">${isC ? '🟠' : '💎'} ${esc(p.pool_key)} 额度池</span><span class="muted" style="font-size:11.5px;">${esc(upd)}</span></div>
      <div class="pool-split">
        <div class="pool-sub">
          <div class="pool-sub-lbl">⚡ 5h 周期剩余 ${reset5 ? '· ' + reset5 : ''}</div>
          <div class="pool-big">${r5 !== null ? r5 + '%' : '--%'}</div>
          <div class="bar"><div class="fill ${poolColorClass(r5)}" style="width:${Math.max(0, Math.min(100, r5 ?? 0))}%"></div></div>
          <div class="muted" style="font-size:11px;margin-top:5px;">已报总吞吐：${fmtK(p.reported_throughput_5h ?? p.reported_tokens_5h)} tok · ${fmtCny(p.reported_cny_5h || 0)}</div>
        </div>
        <div class="pool-sub">
          <div class="pool-sub-lbl">📅 周额度剩余 ${reset7 ? '· ' + reset7 : ''}</div>
          <div class="pool-big">${r7 !== null ? r7 + '%' : '--%'}</div>
          <div class="bar"><div class="fill ${poolColorClass(r7)}" style="width:${Math.max(0, Math.min(100, r7 ?? 0))}%"></div></div>
          <div class="muted" style="font-size:11px;margin-top:5px;">已报总吞吐：${fmtK(p.reported_throughput_7d ?? p.reported_tokens_7d)} tok · ${fmtCny(p.reported_cny_7d || 0)}</div>
        </div>
      </div>
      ${peerHtml}
      ${warnHtml}
    </div>`;
  }).join('');
}

async function loadMemberDashboard({ silent = false, _retryingGroup = false } = {}) {
  const tzOffset = -new Date().getTimezoneOffset();
  const qs = `group_id=${encodeURIComponent(currentGroupId)}&tz_offset=${tzOffset}`;
  const banner = document.getElementById('syncBanner');
  try {
    const res = await fetch(`/api/member/dashboard?${qs}`);
    if (res.status === 401) { doLogout(); return; }
    if (res.status === 403 && !_retryingGroup) {
      // 组长在后台调组后，自动重新拉取所属家庭组并无感切换
      const meRes = await fetch('/api/auth/me').catch(() => null);
      const me = meRes && meRes.ok ? await meRes.json().catch(() => null) : null;
      if (me?.authenticated && me.member?.group_id) {
        selectedMemberId = null;
        document.getElementById('detailPanel').style.display = 'none';
        enterApp(me.member, me.groups || []);
        return;
      }
      doLogout();
      return;
    }
    if (!res.ok) { if (!silent) alert('加载失败: ' + res.status); return; }
    const data = await res.json();
    lastDashData = data;
    lastFetchMs = Date.now();
    document.getElementById('grpTitle').textContent = data.group_name || data.group_id;
    if (banner) banner.textContent = `上次刷新 ${new Date().toLocaleTimeString()} · 每 5 分钟自动同步`;
    renderApiValueBanner(data.api_value);
    renderOfficialPools(data.family_pools);
    renderMemberGrid(data.leaderboard || [], data.family_pools?.official_pools || []);
    if (!selectedMemberId && data.viewer_member_id) selectedMemberId = data.viewer_member_id;
    if (selectedMemberId && (data.leaderboard || []).some(m => m.member_id === selectedMemberId)) {
      loadMemberDetail(selectedMemberId, selectedMonth, selectedDate, { silent: true });
    }
  } catch (err) {
    if (!silent) alert('网络异常: ' + (err?.message || err));
  }
}

function renderMemberGrid(members, officialPools = []) {
  const grid = document.getElementById('memberGrid');
  if (!members.length) { grid.innerHTML = '<div class="empty">暂无家庭组成员数据</div>'; return; }
  const poolKeys = officialPools.length ? officialPools.map(p => p.pool_key) : ['Gemini'];
  const now = Math.floor(Date.now() / 1000);
  grid.innerHTML = members.map(m => {
    const ago = m.last_heartbeat_at ? Math.round((now - m.last_heartbeat_at) / 60) : null;
    const alive = m.active && ago !== null && ago <= 65;
    const dotCls = !alive ? 'off' : m.last_account_mode === 'personal_standby' ? 'standby' : 'on';
    const stTxt = !alive ? (ago === null ? '未连接' : `离线${ago}m`) : m.last_account_mode === 'personal_standby' ? '⏸ 切个人号' : `在线`;
    const selfTag = m.is_self ? `<span class="badge green">👤 我</span>` : '';
    const poolBlocks = poolKeys.map(pk => {
      const pu = m.pools_usage?.[pk] || { tokens_5h: 0, throughput_5h: 0, cny_5h: 0, share_5h_pct: 0, est_pool_5h_used_pct: null, tokens_7d: 0, throughput_7d: 0, cny_7d: 0, share_7d_pct: 0, est_pool_7d_used_pct: null };
      const isC = /claude|gpt/i.test(pk);
      const wkLabel = pu.weekly_basis === 'early_reset' ? '📅 重置后周池' : '📅 本轮周池';
      const thr5 = pu.throughput_5h ?? pu.tokens_5h;
      const thr7 = pu.throughput_7d ?? pu.tokens_7d;
      const v5 = thr5 > 0 ? (pu.est_pool_5h_used_pct != null ? pu.est_pool_5h_used_pct + '%' : '本轮 ' + fmtCny(pu.cny_5h)) : '0%';
      const v7 = thr7 > 0 ? (pu.est_pool_7d_used_pct != null ? pu.est_pool_7d_used_pct + '%' : '本轮 ' + fmtCny(pu.cny_7d)) : '0%';
      const b5 = thr5 > 0 ? Math.min(100, pu.est_pool_5h_used_pct != null ? pu.est_pool_5h_used_pct : pu.share_5h_pct) : 0;
      const b7 = thr7 > 0 ? Math.min(100, pu.est_pool_7d_used_pct != null ? pu.est_pool_7d_used_pct : pu.share_7d_pct) : 0;
      return `<div class="m-pool-box">
        <div class="m-pool-tag ${isC ? 'claude' : ''}">${isC ? '🟠' : '💎'} ${esc(pk)} 池</div>
        <div class="m-metric"><div class="m-metric-row"><span>⚡ 本轮 5h</span><strong>${v5}</strong></div>
          <div class="bar"><div class="fill c-5h" style="width:${b5}%"></div></div>
          <div class="muted" style="font-size:11px;margin-top:2px;">吞吐 ${fmtK(thr5)} tok · ${fmtCny(pu.cny_5h)} · 占已报 ${pu.share_5h_pct}%${pu.unmonitored_5h ? ' (含未接入)' : ''}</div></div>
        <div class="m-metric"><div class="m-metric-row"><span>${wkLabel}</span><strong>${v7}</strong></div>
          <div class="bar"><div class="fill c-7d" style="width:${b7}%"></div></div>
          <div class="muted" style="font-size:11px;margin-top:2px;">吞吐 ${fmtK(thr7)} tok · ${fmtCny(pu.cny_7d)} · 占已报 ${pu.share_7d_pct}%${pu.unmonitored_7d ? ' (含未接入)' : ''}</div></div>
      </div>`;
    }).join('');
    return `<div class="m-card ${m.is_self ? 'is-self' : ''} ${selectedMemberId === m.member_id ? 'selected' : ''}" onclick="selectMember('${esc(m.member_id)}')">
      <div class="m-top">
        <div class="m-name"><span class="dot ${dotCls}"></span>${esc(m.display_name)} ${selfTag}</div>
        <div style="display:flex;align-items:center;gap:6px;">
          <span class="m-cny-pill" title="今日等效 API 价值（近7天累计 ${fmtCny(m.api_value_7d_cny)}）">今日 ${fmtCny(m.api_value_today_cny)}</span>
          <span class="muted">${esc(stTxt)}</span>
        </div>
      </div>${poolBlocks}</div>`;
  }).join('');
}

function selectMember(id) { selectedMemberId = id; selectedDate = ''; if (lastDashData) renderMemberGrid(lastDashData.leaderboard || [], lastDashData.family_pools?.official_pools || []); loadMemberDetail(id, selectedMonth, ''); }
function closeDetail() { selectedMemberId = null; document.getElementById('detailPanel').style.display = 'none'; }
function onPoolFilterChange() { selectedPool = document.getElementById('poolFilter').value || 'all'; if (selectedMemberId) loadMemberDetail(selectedMemberId, selectedMonth, selectedDate); }
function onMonthChange() { selectedMonth = document.getElementById('monthPicker').value || localYM(); selectedDate = ''; if (selectedMemberId) loadMemberDetail(selectedMemberId, selectedMonth, ''); }
function onDateChange() { const v = document.getElementById('datePicker').value; if (!v) return; selectedDate = v > localYMD() ? localYMD() : v; selectedMonth = selectedDate.slice(0, 7); if (selectedMemberId) loadMemberDetail(selectedMemberId, selectedMonth, selectedDate); }
function shiftDay(d) { const dt = new Date((selectedDate || localYMD()) + 'T12:00:00'); dt.setDate(dt.getDate() + d); const n = localYMD(dt); if (n > localYMD()) return; selectedDate = n; selectedMonth = n.slice(0, 7); if (selectedMemberId) loadMemberDetail(selectedMemberId, selectedMonth, selectedDate); }
function jumpToday() { selectedDate = localYMD(); selectedMonth = selectedDate.slice(0, 7); if (selectedMemberId) loadMemberDetail(selectedMemberId, selectedMonth, selectedDate); }
function selectDay(ds) { selectedDate = ds; selectedMonth = ds.slice(0, 7); if (selectedMemberId) loadMemberDetail(selectedMemberId, selectedMonth, ds); }

async function loadMemberDetail(memberId, month, date, { silent = false } = {}) {
  if (detailAbortCtrl) detailAbortCtrl.abort();
  detailAbortCtrl = new AbortController();
  const tzOffset = -new Date().getTimezoneOffset();
  const qs = `group_id=${encodeURIComponent(currentGroupId)}&member_id=${encodeURIComponent(memberId)}&month=${encodeURIComponent(month)}&date=${encodeURIComponent(date)}&pool=${encodeURIComponent(selectedPool)}&tz_offset=${tzOffset}`;
  let res;
  try { res = await fetch(`/api/member/member-detail?${qs}`, { signal: detailAbortCtrl.signal }); } catch (e) { if (e?.name !== 'AbortError' && !silent) alert('加载详情失败'); return; }
  if (!res.ok) return;
  const d = await res.json();
  selectedMonth = d.monthly.month; selectedDate = d.daily.date;
  document.getElementById('monthPicker').value = selectedMonth;
  const dp = document.getElementById('datePicker'); dp.max = localYMD(); dp.value = selectedDate;
  document.getElementById('nextDayBtn').disabled = selectedDate >= localYMD();
  document.getElementById('dMemberName').textContent = d.member.display_name;
  document.getElementById('dMonthLabel').textContent = d.monthly.month;
  document.getElementById('dDateLabel').textContent = d.daily.date + (d.daily.is_today ? ' (今日)' : '');
  document.getElementById('detailPanel').style.display = 'block';

  const ms = d.monthly.summary;
  document.getElementById('monthSummaryPills').innerHTML =
    `<span class="pill" style="border-color:rgba(245,158,11,.45);">当月 API 价值 <strong style="color:#fbbf24;">${fmtCny(ms.api_value_cny)}</strong></span>` +
    `<span class="pill" title="与本地插件面板“总 Token”完全同口径（输入+缓存+输出）">总吞吐(含缓存) <strong>${fmtK(ms.throughput_tokens ?? (ms.total_tokens + ms.cache_read_tokens))}</strong></span>` +
    `<span class="pill">输入 <strong>${fmtK(ms.input_tokens)}</strong></span><span class="pill">输出 <strong>${fmtK(ms.output_tokens)}</strong></span>` +
    `<span class="pill">思考 <strong>${fmtK(ms.thinking_tokens)}</strong></span><span class="pill">缓存 <strong>${fmtK(ms.cache_read_tokens)}</strong></span><span class="pill">活跃 <strong>${ms.active_days} 天</strong></span>`;
  const maxDayVal = Math.max(0.01, ...d.monthly.days.map(x => Number(x.api_value_cny || 0)));
  document.getElementById('dayChart').innerHTML = d.monthly.days.map(x => `<div class="day-col ${(x.throughput_tokens || x.total_tokens) > 0 ? 'has-data' : ''} ${x.date === selectedDate ? 'active' : ''}" title="${x.date}: ${fmtCny(x.api_value_cny)} · 总吞吐 ${fmtK(x.throughput_tokens ?? x.total_tokens)}" onclick="selectDay('${x.date}')"><div class="day-bar-wrap"><div class="day-bar" style="height:${(x.throughput_tokens || x.total_tokens) > 0 ? Math.max(10, Math.round(Number(x.api_value_cny || 0) / maxDayVal * 100)) : 4}%"></div></div><div class="day-num">${x.day}</div></div>`).join('');

  const day = d.daily;
  document.getElementById('dDayTotal').innerHTML = `当天 API 价值 <strong style="color:#fbbf24;">${fmtCny(day.member_api_value_day_cny)}</strong>（全组当日 ${fmtCny(day.group_api_value_day_cny)}，占 ${day.day_share_pct}%）· 总吞吐(含缓存) <strong>${fmtK(day.member_throughput_day ?? day.member_tokens_day)}</strong>（净输入+输出 ${fmtK(day.member_tokens_day)}）`;
  const m5 = day.live_5h || day.peak_5h;
  document.getElementById('dailyRatioGrid').innerHTML = `
    <div class="ratio-box"><div class="r-label">${day.live_5h ? '⚡ 当前实时 5h 占比' : '⚡ 当天峰值 5h 占比'}</div><div class="r-val" style="color:var(--blue)">${m5 ? m5.share_pct : 0}%</div><div class="bar"><div class="fill c-5h" style="width:${Math.min(100, m5 ? m5.share_pct : 0)}%"></div></div><div class="r-sub">${m5 ? `个人 ${fmtK(m5.member_tokens)} / 全组 ${fmtK(m5.group_tokens)} tokens` : '暂无记录'}</div></div>
    <div class="ratio-box"><div class="r-label">📅 截至当日 7 天周池占比</div><div class="r-val" style="color:var(--purple)">${day.weekly_7d.share_pct}%</div><div class="bar"><div class="fill c-7d" style="width:${Math.min(100, day.weekly_7d.share_pct)}%"></div></div><div class="r-sub">个人 ${fmtK(day.weekly_7d.member_tokens)} / 全组 ${fmtK(day.weekly_7d.group_tokens)} tokens</div></div>`;
  document.getElementById('slices5hRow').innerHTML = (day.windows_5h || []).map(w => `<div class="slice-chip"><div>${esc(w.label)}</div><strong>${w.share_pct}%</strong><div class="muted">${fmtK(w.member_tokens)} tok</div></div>`).join('');

  const TL = { xhigh: 'XHigh 超高', high: 'High 高', medium: 'Medium 中', low: 'Low 低', none: '无思考', unknown: '未标注' };
  document.getElementById('modelsList').innerHTML = (d.models_breakdown || []).length
    ? d.models_breakdown.map(m => `<div class="model-card"><div class="model-head"><span class="model-name">${esc(m.model)}</span><span class="muted"><strong style="color:#fbbf24;">${fmtCny(m.api_value_cny)}</strong> · 总吞吐(含缓存) ${fmtK(m.throughput_tokens ?? m.total_tokens)} · 净输入+输出 ${fmt(m.total_tokens)} · ${fmt(m.requests)} 次请求</span></div><table class="tier-table"><thead><tr><th>思考强度 (4档)</th><th>总吞吐 (含缓存)</th><th>输入</th><th>输出</th><th>思考 Tokens</th><th>缓存命中</th><th>请求数</th><th>API 价值 (¥)</th></tr></thead><tbody>${m.tiers.filter(t => (t.throughput_tokens || t.total_tokens) > 0 || t.requests > 0).map(t => `<tr><td><span class="tier-pill tp-${t.tier === 'unknown' ? 'none' : t.tier}">${TL[t.tier] || t.tier}</span></td><td><strong>${fmt(t.throughput_tokens ?? t.total_tokens)}</strong></td><td>${fmt(t.input_tokens)}</td><td>${fmt(t.output_tokens)}</td><td>${fmt(t.thinking_tokens)}</td><td>${fmt(t.cache_read_tokens)}</td><td>${fmt(t.requests)}</td><td style="color:#fbbf24;font-weight:700;">${fmtCny(t.api_value_cny)}</td></tr>`).join('')}</tbody></table></div>`).join('')
    : '<div class="muted">当天暂无模型消耗记录</div>';
}

(async function bootstrap() {
  const qp = new URLSearchParams(location.search);
  const urlCode = (qp.get('code') || '').trim().toUpperCase();
  if (urlCode) { document.getElementById('authJoinCode').value = urlCode; switchAuthTab('register'); }
  try {
    const res = await fetch('/api/auth/me');
    const me = await res.json();
    if (me?.authenticated) { enterApp(me.member, me.groups || []); return; }
  } catch {}
  document.getElementById('authView').style.display = 'flex';
})();

setInterval(() => { if (document.getElementById('appView').style.display !== 'none' && !document.hidden) loadMemberDashboard({ silent: true }); }, 5 * 60 * 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && document.getElementById('appView').style.display !== 'none' && Date.now() - lastFetchMs > 30_000) loadMemberDashboard({ silent: true }); });
