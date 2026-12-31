const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));
const fmt = (n) => Number(n || 0).toLocaleString();
const fmtCny = (n) => '¥' + Number(n || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtK = (n) => {
  const v = Number(n || 0);
  if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(1) + 'K';
  return String(v);
};

const keyInput = document.getElementById('adminKey');
const grpInput = document.getElementById('groupId');
keyInput.value = sessionStorage.getItem('radar_admin_key') || '';
const savedGrp = sessionStorage.getItem('radar_group_id') || 'my-family';
if (![...grpInput.options].some(o => o.value === savedGrp)) {
  const opt = document.createElement('option');
  opt.value = savedGrp;
  opt.textContent = savedGrp;
  grpInput.appendChild(opt);
}
grpInput.value = savedGrp;

let allGroupsCache = [{ group_id: savedGrp, name: savedGrp }];
let currentStrictWhitelist = true;

const localYMD = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const localYM = (d = new Date()) => localYMD(d).slice(0, 7);

let selectedMemberId = null;
let selectedMonth = localYM();
let selectedDate = '';
let selectedPool = 'all';
let lastDashData = null;
let lastDashFetchMs = 0;
let detailAbortCtrl = null;

function headers() {
  sessionStorage.setItem('radar_admin_key', keyInput.value.trim());
  sessionStorage.setItem('radar_group_id', grpInput.value.trim() || 'my-family');
  return { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + keyInput.value.trim() };
}

function toggleDrawer(id) {
  const el = document.getElementById(id);
  el.style.display = el.style.display === 'none' ? 'flex' : 'none';
}

function poolColorClass(pct) {
  if (pct === null || pct === undefined) return 'c-5h';
  if (pct >= 50) return 'c-ok';
  if (pct >= 20) return 'c-warn';
  return 'c-low';
}

const STATUS_MAP = {
  baseline: '已建基线',
  normal: '✅ 守恒正常',
  reset: '🔄 池已重置',
  underreported: '⚠️ 上报偏低',
  ghost_drain: '🚨 幽灵掉电'
};

function renderOfficialPools(familyPools) {
  const box = document.getElementById('officialPoolsGrid');
  const pools = (familyPools && Array.isArray(familyPools.official_pools) && familyPools.official_pools.length)
    ? familyPools.official_pools
    : [];
  if (!pools.length) {
    box.innerHTML = '<div class="empty">暂无官方额度池数据，等待插件自动同步</div>';
    return;
  }
  box.innerHTML = pools.map(p => {
    const isClaude = /claude|gpt/i.test(p.pool_key);
    const icon = isClaude ? '🟠' : '💎';
    const r5 = p.remaining_5h_pct;
    const r7 = p.remaining_weekly_pct;
    const reset5 = p.reset_5h_time ? '重置 ' + new Date(p.reset_5h_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    const reset7 = p.reset_weekly_time ? '重置 ' + new Date(p.reset_weekly_time).toLocaleDateString() : '';
    const warnHtml = p.has_unreported_drain
      ? `<div class="pool-warn">⚠️ 官方 5h 已耗 ${p.used_5h_pct ?? '-'}% / 周已耗 ${p.used_weekly_pct ?? '-'}%，明显高于已接入成员本轮实报（说明存在未安装插件的成员或设备消耗）</div>`
      : '';
    const srcLabel = p.quota_source === 'peer_relay' ? '组员实时接力于 ' : p.quota_source === 'shared_live' ? '全员实时同步于 ' : '组长核准于 ';
    const upd = p.updated_at ? srcLabel + new Date(p.updated_at * 1000).toLocaleTimeString() : '待同步';
    const peerHtml = p.peer_sample_count > 0
      ? `<div class="muted" style="font-size:11.5px;margin-top:8px;">👥 组员在线快照 (${p.peer_sample_count}人)：5h 剩 <strong>${p.peer_ref_5h_pct ?? '-'}%</strong> ｜ 周池剩 <strong>${p.peer_ref_weekly_pct ?? '-'}%</strong>${p.quota_source === 'peer_relay' ? '（组长离线 >15m，当前自动接力生效中）' : '（共享池单调实时仲裁生效中）'}</div>`
      : '';
    return `<div class="pool-card">
      <div class="pool-head">
        <span class="pool-title">${icon} ${esc(p.pool_key)} 额度池</span>
        <span class="muted" style="font-size:11.5px;">${esc(upd)}</span>
      </div>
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

function renderApiValueBanner(apiVal) {
  const sec = document.getElementById('apiValueSection');
  const box = document.getElementById('apiValueBanner');
  if (!sec || !box || !apiVal) {
    if (sec) sec.style.display = 'none';
    return;
  }
  sec.style.display = 'block';
  const fx = apiVal.fx || {};
  const gemCny = apiVal.today_by_pool?.Gemini?.cny ?? 0;
  const claudeCny = apiVal.today_by_pool?.['Claude & GPT']?.cny ?? 0;
  box.innerHTML = `
    <div>
      <div class="value-main-lbl">💰 今日全组 API 等效价值总额（${esc(apiVal.date || '')}）</div>
      <div class="value-big">${fmtCny(apiVal.today_cny)}</div>
      <div class="value-sub">折合 $${Number(apiVal.today_usd || 0).toFixed(2)} USD · 实时汇率 1 USD = ${Number(fx.usd_to_cny || 7.25).toFixed(4)} CNY（与插件同源定价目录 ${esc(fx.catalog_version || '')}）</div>
    </div>
    <div class="value-chips">
      <div class="value-chip"><span>💎 今日 Gemini 池</span><strong>${fmtCny(gemCny)}</strong></div>
      <div class="value-chip"><span>🟠 今日 Claude &amp; GPT 池</span><strong>${fmtCny(claudeCny)}</strong></div>
      <div class="value-chip"><span>📅 近 7 天全组累计</span><strong>${fmtCny(apiVal.week_7d_cny)}</strong></div>
    </div>`;
}

function toLocalDatetimeInputVal(epochSec) {
  if (!epochSec) return '';
  const d = new Date(Number(epochSec) * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function renderPortalInviteBox(groupInfo) {
  const box = document.getElementById('portalInviteBox');
  if (!box) return;
  const code = String(groupInfo?.portal_join_code || '').trim();
  const bStartVal = toLocalDatetimeInputVal(groupInfo?.billing_start_at || 1798110000);
  const inviteUrl = code ? `${location.origin}/?code=${encodeURIComponent(code)}` : '';
  box.innerHTML = `
    ${code ? `<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
      <div><strong>🌐 家庭组成员自助网页入口</strong> · 当前组注册口令：<strong style="color:#38bdf8;letter-spacing:1px;">${esc(code)}</strong></div>
      <div class="controls">
        <button class="btn xs primary" onclick="copyPortalInvite('${esc(inviteUrl)}')">📋 复制专属注册链接</button>
        <button class="btn xs ghost" onclick="rotateJoinCode()">🔄 刷新口令</button>
      </div>
    </div>
    <div class="muted" style="margin-top:5px;">成员点击此链接后，只需输入<strong>已预录的家庭组邮箱 + 自设登录密码</strong>，即可注册会员并只读查看本家庭组的额度与人民币消耗。</div>
    <code style="margin-top:5px;">${esc(inviteUrl)}</code>` : ''}
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-top:10px;padding-top:9px;border-top:1px solid rgba(56,189,248,.2);">
      <span class="muted">📆 本组会员计费起算时间（按组独立生效，续费或新建组可随时调整）：</span>
      <div class="controls">
        <input id="groupBillingStartInput" type="datetime-local" value="${esc(bStartVal)}" style="padding:5px 8px;font-size:12px;" />
        <button class="btn xs ghost" onclick="saveGroupBillingStart()">保存起算时间</button>
      </div>
    </div>`;
}

async function saveGroupBillingStart() {
  const group_id = grpInput.value.trim() || 'my-family';
  const raw = document.getElementById('groupBillingStartInput')?.value || '';
  if (!raw) return alert('请选择有效的日期时间');
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return alert('日期格式无效');
  const billing_start_at = Math.floor(ms / 1000);
  const res = await fetch('/admin/groups', {
    method: 'POST', headers: headers(),
    body: JSON.stringify({ group_id, billing_start_at })
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) return alert(d.error || '保存起算时间失败');
  alert(`已将 [${group_id}] 计费起算时间更新为 ${new Date(billing_start_at * 1000).toLocaleString()}！`);
  loadDashboard();
}

function copyPortalInvite(urlStr) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(urlStr).then(() => alert('已复制成员专属注册链接！直接发到家庭群即可。')).catch(() => prompt('请手动复制链接：', urlStr));
  } else {
    prompt('请手动复制链接：', urlStr);
  }
}

async function rotateJoinCode() {
  const group_id = grpInput.value.trim() || 'my-family';
  if (!confirm(`确定为 [${group_id}] 生成新的 6 位注册口令吗？旧口令将立即失效（已注册成员不受影响）。`)) return;
  const res = await fetch('/admin/groups', { method: 'POST', headers: headers(), body: JSON.stringify({ group_id, rotate_join_code: true }) });
  if (!res.ok) return alert('刷新口令失败');
  loadDashboard({ silent: true });
}

async function resetPortalPassword(member_id) {
  if (!confirm('确定重置该成员的网页登录密码并强制踢出其旧登录态吗？重置后成员可用注册链接重新设置密码。')) return;
  const res = await fetch('/admin/members/toggle', { method: 'POST', headers: headers(), body: JSON.stringify({ member_id, reset_portal_password: true }) });
  if (res.ok) {
    alert('已重置该成员网页密码！');
    loadDashboard({ silent: true });
  }
}

async function loadDashboard({ silent = false } = {}) {
  const groupId = encodeURIComponent(grpInput.value.trim() || 'my-family');
  const tzOffset = -new Date().getTimezoneOffset();
  const banner = document.getElementById('syncBanner');
  try {
    const res = await fetch(`/admin/dashboard?group_id=${groupId}&hours=168&tz_offset=${tzOffset}`, { headers: headers() });
    if (!res.ok) {
      if (!silent) alert('鉴权失败或服务异常: ' + res.status);
      else if (banner) banner.textContent = `⚠️ 同步异常 (HTTP ${res.status}) · 等待下次重试`;
      return;
    }
    const data = await res.json();
    lastDashData = data;
    lastDashFetchMs = Date.now();
    if (banner) banner.textContent = `上次刷新 ${new Date().toLocaleTimeString()} · 每 5 分钟自动同步`;

    if (Array.isArray(data.all_groups) && data.all_groups.length) {
      allGroupsCache = data.all_groups;
      const curVal = grpInput.value || 'my-family';
      grpInput.innerHTML = data.all_groups.map(g =>
        `<option value="${esc(g.group_id)}">${esc(g.name || g.group_id)} (${g.active_members || 0}人)</option>`
      ).join('');
      if ([...grpInput.options].some(o => o.value === curVal)) grpInput.value = curVal;
    }

    const pending = data.pending_enrollments || [];
    currentStrictWhitelist = data.strict_whitelist_mode !== false;
    updateWhitelistUi();
    const enrollBtn = document.getElementById('enrollBtn');
    if (enrollBtn) {
      enrollBtn.textContent = pending.length > 0 ? `📩 入组申请 (${pending.length})` : '📩 入组申请';
      enrollBtn.style.borderColor = pending.length > 0 ? '#f59e0b' : '';
    }
    renderEnrollDrawer(pending);

    renderApiValueBanner(data.api_value);
    renderPortalInviteBox(data.group_info);
    renderOfficialPools(data.family_pools);

    const repCnt = data.family_pools?.active_reported_members || 0;
    const subHint = document.getElementById('memberSubHint');
    if (subHint) {
      subHint.textContent = repCnt <= 1
        ? '当前仅 1 位成员接入插件，未接入小伙伴的消耗暂未拆分 · 点击卡片查看月/日/模型4档明细'
        : `已有 ${repCnt} 位成员接入实时上报 · 点击任意成员卡片查看月/日/模型4档明细`;
    }

    const alertBtn = document.getElementById('alertBtn');
    alertBtn.textContent = data.alerts.length > 0 ? `🚨 告警 (${data.alerts.length}) & 对账` : '⚖️ 对账与告警';
    renderAuditDrawer(data);
    renderMemberGrid(data.leaderboard || [], data.family_pools?.official_pools || [], repCnt);
    renderManageList(data.leaderboard || []);

    if (selectedMemberId && (data.leaderboard || []).some(m => m.member_id === selectedMemberId)) {
      loadMemberDetail(selectedMemberId, selectedMonth, selectedDate, { silent });
    }
  } catch (err) {
    if (!silent) alert('网络请求失败: ' + (err?.message || err));
    else if (banner) banner.textContent = '⚠️ 离线或服务重启中 · 等待自动重连';
  }
}

function renderMemberGrid(members, officialPools = [], activeReportedCount = 1) {
  const grid = document.getElementById('memberGrid');
  if (!members.length) {
    grid.innerHTML = '<div class="empty">暂无家庭成员，点击右上角「➕ 成员管理」添加</div>';
    return;
  }
  const poolKeys = officialPools.length ? officialPools.map(p => p.pool_key) : ['Gemini'];
  const now = Math.floor(Date.now() / 1000);
  grid.innerHTML = members.map(m => {
    const ago = m.last_heartbeat_at ? Math.round((now - m.last_heartbeat_at) / 60) : null;
    const alive = m.active && ago !== null && ago <= 65;
    const dotCls = !m.active ? 'off' : !alive ? 'off' : m.last_account_mode === 'personal_standby' ? 'standby' : 'on';
    const stTitle = !m.active ? '已停用' : !alive ? (ago === null ? '未连接' : `失联${ago}m`) : m.last_account_mode === 'personal_standby' ? '⏸ 切个人号·免计' : `在线 ${ago}m前`;
    const hashTag = m.account_hash_prefix ? `<span class="badge green" title="已绑定邮箱 SHA-256 哈希防串号">🔒 ${esc(m.account_hash_prefix)}</span>` : '';
    const trustTag = Number(m.is_trusted_quota_source || 0) === 1 ? `<span class="badge green" title="授信设备：仅此设备可更新官方 5h/周余量">👑 余量授信</span>` : '';

    const poolBlocks = poolKeys.map(pk => {
      const pu = (m.pools_usage && m.pools_usage[pk]) || { tokens_5h: 0, throughput_5h: 0, cny_5h: 0, share_5h_pct: 0, est_pool_5h_used_pct: null, tokens_7d: 0, throughput_7d: 0, cny_7d: 0, share_7d_pct: 0, est_pool_7d_used_pct: null };
      const isClaude = /claude|gpt/i.test(pk);
      const p5 = pu.est_pool_5h_used_pct;
      const p7 = pu.est_pool_7d_used_pct;
      const thr5 = pu.throughput_5h ?? pu.tokens_5h;
      const thr7 = pu.throughput_7d ?? pu.tokens_7d;
      const wkLabel = pu.weekly_basis === 'early_reset' ? '📅 重置后周池' : '📅 本轮周池';
      const val5Txt = thr5 > 0 ? (p5 != null ? `${p5}%` : `本轮 ${fmtCny(pu.cny_5h)}`) : '0%';
      const val7Txt = thr7 > 0 ? (p7 != null ? `${p7}%` : `本轮 ${fmtCny(pu.cny_7d)}`) : '0%';
      const bar5W = thr5 > 0 ? Math.min(100, p5 != null ? p5 : pu.share_5h_pct) : 0;
      const bar7W = thr7 > 0 ? Math.min(100, p7 != null ? p7 : pu.share_7d_pct) : 0;
      return `<div class="m-pool-box">
        <div class="m-pool-tag ${isClaude ? 'claude' : ''}">${isClaude ? '🟠' : '💎'} ${esc(pk)} 池</div>
        <div class="m-metric">
          <div class="m-metric-row"><span>⚡ 本轮 5h</span><strong>${val5Txt}</strong></div>
          <div class="bar"><div class="fill c-5h" style="width:${bar5W}%"></div></div>
          <div class="muted" style="font-size:11px;margin-top:2px;">吞吐 ${fmtK(thr5)} tok · ${fmtCny(pu.cny_5h)} · 占已报 ${pu.share_5h_pct}%${pu.unmonitored_5h ? ' (含未接入消耗)' : ''}</div>
        </div>
        <div class="m-metric">
          <div class="m-metric-row"><span>${wkLabel}</span><strong>${val7Txt}</strong></div>
          <div class="bar"><div class="fill c-7d" style="width:${bar7W}%"></div></div>
          <div class="muted" style="font-size:11px;margin-top:2px;">吞吐 ${fmtK(thr7)} tok · ${fmtCny(pu.cny_7d)} · 占已报 ${pu.share_7d_pct}%${pu.unmonitored_7d ? ' (含未接入消耗)' : ''}</div>
        </div>
      </div>`;
    }).join('');

    const risks = [];
    if (m.last_client_version) {
      const isLatest = /^1\.[5-9]|^[2-9]\./.test(m.last_client_version);
      risks.push(`<span class="badge ${isLatest ? 'green' : 'amber'}" title="${isLatest ? '已支持全端采集与自动升级' : '建议执行一次 git pull 升级至 v1.5.0'}">插件 v${esc(m.last_client_version)}</span>`);
    }
    if (Number(m.tamper_count_7d || 0) > 0) risks.push(`<span class="badge red">🛡️ 疑似篡改 ${m.tamper_count_7d}次</span>`);
    if (Number(m.warn_count_7d || 0) > 0) risks.push(`<span class="badge amber">⚠️ 余量/时钟异常 ${m.warn_count_7d}次</span>`);
    const maxDevs = Math.max(1, Number(m.approved_devices || 1));
    if (Number(m.active_devices_24h || 0) > maxDevs) risks.push(`<span class="badge red">📱 ${m.active_devices_24h}设备(超${maxDevs}台上限)</span>`);
    else if (Number(m.active_devices_24h || 0) >= 2) risks.push(`<span class="badge green">💻 ${m.active_devices_24h}台已授权设备</span>`);
    if (Number(m.shared_host_peers || 0) >= 1) risks.push(`<span class="badge red">💻 同机双号</span>`);
    if (Number(m.last_seen_account_count || 1) >= 2) risks.push(`<span class="badge amber">🔀 切号${m.last_account_switches_24h || 0}次</span>`);

    const todayCny = Number(m.api_value_today_cny || 0);
    const weekCny = Number(m.api_value_7d_cny || 0);
    return `<div class="m-card ${selectedMemberId === m.member_id ? 'selected' : ''}" onclick="selectMember('${esc(m.member_id)}')">
      <div class="m-top">
        <div class="m-name"><span class="dot ${dotCls}"></span>${esc(m.display_name)}</div>
        <div style="display:flex;align-items:center;gap:6px;">
          <span class="m-cny-pill" title="今日等效 API 价值（近7天累计 ${fmtCny(weekCny)}）">今日 ${fmtCny(todayCny)}</span>
          <span class="muted">${esc(stTitle)}</span>
        </div>
      </div>
      ${poolBlocks}
      <div class="risk-row">${trustTag}${hashTag}${risks.join('')}</div>
    </div>`;
  }).join('');
}

function selectMember(memberId) {
  selectedMemberId = memberId;
  selectedDate = '';
  document.getElementById('monthPicker').value = selectedMonth;
  if (lastDashData) renderMemberGrid(lastDashData.leaderboard || [], lastDashData.family_pools?.official_pools || [], lastDashData.family_pools?.active_reported_members || 1);
  loadMemberDetail(memberId, selectedMonth, '');
}

function closeDetail() {
  selectedMemberId = null;
  document.getElementById('detailPanel').style.display = 'none';
  if (lastDashData) renderMemberGrid(lastDashData.leaderboard || [], lastDashData.family_pools?.official_pools || [], lastDashData.family_pools?.active_reported_members || 1);
}

function onPoolFilterChange() {
  selectedPool = document.getElementById('poolFilter').value || 'all';
  if (selectedMemberId) loadMemberDetail(selectedMemberId, selectedMonth, selectedDate);
}

function onMonthChange() {
  selectedMonth = document.getElementById('monthPicker').value || localYM();
  selectedDate = '';
  if (selectedMemberId) loadMemberDetail(selectedMemberId, selectedMonth, '');
}

function onDateChange() {
  const v = document.getElementById('datePicker').value;
  if (!v) return;
  const today = localYMD();
  selectedDate = v > today ? today : v;
  selectedMonth = selectedDate.slice(0, 7);
  if (selectedMemberId) loadMemberDetail(selectedMemberId, selectedMonth, selectedDate);
}

function shiftDay(delta) {
  const today = localYMD();
  const baseStr = selectedDate || today;
  const dt = new Date(baseStr + 'T12:00:00');
  dt.setDate(dt.getDate() + delta);
  const next = localYMD(dt);
  if (next > today) return;
  selectedDate = next;
  selectedMonth = next.slice(0, 7);
  if (selectedMemberId) loadMemberDetail(selectedMemberId, selectedMonth, selectedDate);
}

function jumpToday() {
  const today = localYMD();
  selectedDate = today;
  selectedMonth = today.slice(0, 7);
  if (selectedMemberId) loadMemberDetail(selectedMemberId, selectedMonth, selectedDate);
}

function selectDay(dateStr) {
  selectedDate = dateStr;
  selectedMonth = dateStr.slice(0, 7);
  if (selectedMemberId) loadMemberDetail(selectedMemberId, selectedMonth, dateStr);
}

async function loadMemberDetail(memberId, month, date, { silent = false } = {}) {
  if (detailAbortCtrl) detailAbortCtrl.abort();
  detailAbortCtrl = new AbortController();
  const groupId = encodeURIComponent(grpInput.value.trim() || 'my-family');
  const tzOffset = -new Date().getTimezoneOffset();
  const qs = `group_id=${groupId}&member_id=${encodeURIComponent(memberId)}&month=${encodeURIComponent(month)}&date=${encodeURIComponent(date)}&pool=${encodeURIComponent(selectedPool)}&tz_offset=${tzOffset}`;
  let res;
  try {
    res = await fetch(`/admin/member-detail?${qs}`, { headers: headers(), signal: detailAbortCtrl.signal });
  } catch (err) {
    if (err?.name === 'AbortError') return;
    if (!silent) alert('加载成员详情失败: ' + (err?.message || err));
    return;
  }
  if (!res.ok) {
    if (!silent) alert('加载成员详情失败: ' + res.status);
    return;
  }
  const d = await res.json();

  const today = localYMD();
  selectedMonth = d.monthly.month;
  selectedDate = d.daily.date;
  document.getElementById('monthPicker').value = selectedMonth;
  const dp = document.getElementById('datePicker');
  if (dp) {
    dp.max = today;
    dp.value = selectedDate;
  }
  const nextBtn = document.getElementById('nextDayBtn');
  if (nextBtn) nextBtn.disabled = selectedDate >= today;
  document.getElementById('dMemberName').textContent = d.member.display_name;
  document.getElementById('dMonthLabel').textContent = d.monthly.month;
  document.getElementById('dDateLabel').textContent = d.daily.date + (d.daily.is_today ? ' (今日)' : '');
  document.getElementById('detailPanel').style.display = 'block';

  // 1. 当月总览 + 每日柱状图
  const ms = d.monthly.summary;
  document.getElementById('monthSummaryPills').innerHTML =
    `<span class="pill" style="border-color:rgba(245,158,11,.45);">当月 API 价值 <strong style="color:#fbbf24;">${fmtCny(ms.api_value_cny)}</strong></span>` +
    `<span class="pill" title="与本地插件面板“总 Token”完全同口径（输入+缓存+输出）">总吞吐(含缓存) <strong>${fmtK(ms.throughput_tokens ?? (ms.total_tokens + ms.cache_read_tokens))}</strong></span>` +
    `<span class="pill">输入 <strong>${fmtK(ms.input_tokens)}</strong></span>` +
    `<span class="pill">输出 <strong>${fmtK(ms.output_tokens)}</strong></span>` +
    `<span class="pill">思考 <strong>${fmtK(ms.thinking_tokens)}</strong></span>` +
    `<span class="pill">缓存 <strong>${fmtK(ms.cache_read_tokens)}</strong></span>` +
    `<span class="pill">活跃 <strong>${ms.active_days} 天</strong></span>`;

  const maxDayVal = Math.max(0.01, ...d.monthly.days.map(x => Number(x.api_value_cny || 0)));
  document.getElementById('dayChart').innerHTML = d.monthly.days.map(x => {
    const hasD = (x.throughput_tokens || x.total_tokens) > 0;
    const hPct = hasD ? Math.max(10, Math.round(Number(x.api_value_cny || 0) / maxDayVal * 100)) : 4;
    const cls = `${hasD ? 'has-data' : ''} ${x.date === selectedDate ? 'active' : ''}`;
    return `<div class="day-col ${cls}" title="${x.date}: ${fmtCny(x.api_value_cny)} · 总吞吐 ${fmtK(x.throughput_tokens ?? x.total_tokens)} (${x.request_count} reqs)" onclick="selectDay('${x.date}')">
      <div class="day-bar-wrap"><div class="day-bar" style="height:${hPct}%"></div></div>
      <div class="day-num">${x.day}</div>
    </div>`;
  }).join('');

  // 2. 当天 5h 占比 + 截至当天周池占比
  const day = d.daily;
  document.getElementById('dDayTotal').innerHTML = `当天 API 价值 <strong style="color:#fbbf24;">${fmtCny(day.member_api_value_day_cny)}</strong>（全组当日 ${fmtCny(day.group_api_value_day_cny)}，占 ${day.day_share_pct}%）· 总吞吐(含缓存) <strong>${fmtK(day.member_throughput_day ?? day.member_tokens_day)}</strong>（净输入+输出 ${fmtK(day.member_tokens_day)}）`;
  const main5h = day.live_5h || day.peak_5h;
  const label5h = day.live_5h ? '⚡ 当前实时 5h 占比' : (day.peak_5h ? `⚡ 当天峰值 5h 占比 (${day.peak_5h.label})` : '⚡ 当天 5h 周期占比');
  const pct5h = main5h ? main5h.share_pct : 0;
  const sub5h = main5h ? `个人 ${fmtK(main5h.member_tokens)} / 全组 ${fmtK(main5h.group_tokens)} tokens` : '当天暂无 5h 消耗记录';

  const wk = day.weekly_7d;
  document.getElementById('dailyRatioGrid').innerHTML = `
    <div class="ratio-box">
      <div class="r-label">${label5h}</div>
      <div class="r-val" style="color:var(--blue)">${pct5h}%</div>
      <div class="bar"><div class="fill c-5h" style="width:${Math.min(100, pct5h)}%"></div></div>
      <div class="r-sub">${sub5h}</div>
    </div>
    <div class="ratio-box">
      <div class="r-label">📅 截至当日 7 天周池占比</div>
      <div class="r-val" style="color:var(--purple)">${wk.share_pct}%</div>
      <div class="bar"><div class="fill c-7d" style="width:${Math.min(100, wk.share_pct)}%"></div></div>
      <div class="r-sub">个人 ${fmtK(wk.member_tokens)} / 全组 ${fmtK(wk.group_tokens)} tokens</div>
    </div>`;

  document.getElementById('slices5hRow').innerHTML = (day.windows_5h || []).map(w =>
    `<div class="slice-chip"><div>${esc(w.label)}</div><strong>${w.share_pct}%</strong><div class="muted">${fmtK(w.member_tokens)} tok</div></div>`
  ).join('');

  // 3. 模型 × 思考强度明细（完整支持 4 档 + 无思考 + unknown 兜底）
  const TIER_LABEL = { xhigh: 'XHigh 超高', high: 'High 高', medium: 'Medium 中', low: 'Low 低', none: '无思考', unknown: '未标注' };
  const modelsEl = document.getElementById('modelsList');
  if (!d.models_breakdown || !d.models_breakdown.length) {
    modelsEl.innerHTML = '<div class="muted">当天暂无模型消耗记录</div>';
  } else {
    modelsEl.innerHTML = d.models_breakdown.map(m => {
      const rows = m.tiers.filter(t => (t.throughput_tokens || t.total_tokens) > 0 || t.requests > 0).map(t => `<tr>
        <td><span class="tier-pill tp-${t.tier === 'unknown' ? 'none' : t.tier}">${TIER_LABEL[t.tier] || t.tier}</span></td>
        <td><strong>${fmt(t.throughput_tokens ?? t.total_tokens)}</strong></td>
        <td>${fmt(t.input_tokens)}</td>
        <td>${fmt(t.output_tokens)}</td>
        <td>${fmt(t.thinking_tokens)}</td>
        <td>${fmt(t.cache_read_tokens)}</td>
        <td>${fmt(t.requests)}</td>
        <td style="color:#fbbf24;font-weight:700;">${fmtCny(t.api_value_cny)}</td>
      </tr>`).join('');
      return `<div class="model-card">
        <div class="model-head">
          <span class="model-name">${esc(m.model)}</span>
          <span class="muted"><strong style="color:#fbbf24;">${fmtCny(m.api_value_cny)}</strong> · 总吞吐(含缓存) ${fmtK(m.throughput_tokens ?? m.total_tokens)} · 净输入+输出 ${fmt(m.total_tokens)} · ${fmt(m.requests)} 次请求</span>
        </div>
        <table class="tier-table">
          <thead><tr><th>思考强度 (4档)</th><th>总吞吐 (含缓存)</th><th>输入</th><th>输出</th><th>思考 Tokens</th><th>缓存命中</th><th>请求数</th><th>API 价值 (¥)</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
    }).join('');
  }
}

async function openCalibrate(poolType) {
  const label = poolType === '5h' ? '5h 短池' : '周额度池';
  const raw = prompt(`请输入当前官方【${label}】剩余百分比（0 ~ 100，如 72.5）：`);
  if (raw === null || raw.trim() === '') return;
  const remaining_pct = Number(raw);
  if (!Number.isFinite(remaining_pct) || remaining_pct < 0 || remaining_pct > 100) return alert('请输入 0 到 100 的有效数字');
  const group_id = grpInput.value.trim() || 'my-family';
  const res = await fetch('/admin/official-quota', {
    method: 'POST', headers: headers(), body: JSON.stringify({ group_id, pool_type: poolType, remaining_pct })
  });
  const d = await res.json();
  if (!res.ok) return alert(d.error || '校准失败');
  alert(`校准成功 [${label}]！状态：${STATUS_MAP[d.conservation_status] || d.conservation_status}，全员相加新增 ${fmt(d.delta_tokens_since_last_check)} tokens`);
  loadDashboard();
}

function renderAuditDrawer(data) {
  const al = data.alerts || [];
  document.getElementById('alertsList').innerHTML = al.length
    ? al.map(a => `<div class="alert-item"><div><strong>[${esc(a.alert_type)}]</strong> ${esc(a.message)}</div><span class="muted">${new Date(a.created_at * 1000).toLocaleString()}</span></div>`).join('')
    : '<div class="muted">当前无未读异常告警 ✅</div>';
  const tLogs = data.tamper_logs || [];
  const tEl = document.getElementById('tamperLogsList');
  if (tEl) {
    tEl.innerHTML = tLogs.length
      ? tLogs.map(t => `<div class="alert-item" style="border-left-color:#ec4899;background:rgba(236,72,153,.13);"><div><strong>[${esc(t.event_type)}]</strong> ${esc(t.summary)} <span class="muted">(设备 ${esc(t.device_hash || '-')})</span></div><span class="muted">${new Date(t.created_at * 1000).toLocaleString()}</span></div>`).join('')
      : '<div class="muted">暂无防篡改异常记录，所有已上报客户端指纹与签名正常 ✅</div>';
  }
  if (data.rules) {
    document.getElementById('r5hShare').value = data.rules.max_member_5h_share_pct || '';
    document.getElementById('r7dShare').value = data.rules.max_member_7d_share_pct || '';
    document.getElementById('rMin5h').value = data.rules.min_group_5h_remaining_pct ?? 20;
    document.getElementById('rMin7d').value = data.rules.min_group_weekly_remaining_pct ?? 20;
    document.getElementById('rWebhook').value = data.rules.webhook_url || '';
  }
  const gid = encodeURIComponent(grpInput.value.trim() || 'my-family');
  const k = encodeURIComponent(keyInput.value.trim());
  document.getElementById('museApiHint').innerHTML =
    `📢 Muse 大群半小时和气战报口子：<code>${esc(location.origin)}/api/muse/brief?group_id=${gid}&amp;key=${k}</code>` +
    `🕵️‍♂️ Muse 组长私聊专属风控口子（平时 QUIET 不打扰，超 30% / 多设备共号 / 未装插件偷跑时触发私信）：<code>${esc(location.origin)}/api/muse/leader-watch?group_id=${gid}&amp;key=${k}</code>`;
  const hist = (data.reconciliation && data.reconciliation.history) || [];
  document.getElementById('quotaHistory').innerHTML = hist.length
    ? hist.map(h => `<div class="manage-row"><span>[${esc(h.pool_type)}] 剩 <strong>${h.remaining_pct}%</strong>${h.delta_drop_pct !== null ? ` · 掉${h.delta_drop_pct}% / 全员+${fmtK(h.delta_tokens)} tokens` : ''}</span><span>${STATUS_MAP[h.conservation_status] || h.conservation_status} · ${new Date(h.checked_at * 1000).toLocaleString()}</span></div>`).join('')
    : '<div class="muted">暂无对账记录</div>';
}

async function saveRules() {
  const group_id = grpInput.value.trim() || 'my-family';
  const res = await fetch('/admin/rules', {
    method: 'POST', headers: headers(),
    body: JSON.stringify({
      group_id,
      max_member_5h_share_pct: Number(document.getElementById('r5hShare').value || 0),
      max_member_7d_share_pct: Number(document.getElementById('r7dShare').value || 0),
      min_group_5h_remaining_pct: Number(document.getElementById('rMin5h').value || 0),
      min_group_weekly_remaining_pct: Number(document.getElementById('rMin7d').value || 0),
      webhook_url: document.getElementById('rWebhook').value.trim()
    })
  });
  if (!res.ok) return alert('保存规则失败');
  alert('Muse 群提醒规则已保存！');
  loadDashboard();
}

function renderInviteOutput(safeTok, safeHash) {
  const repo = 'https://github.com/zc12265793-art/agy-family-monitor.git';
  const winCmd = `git clone ${repo} "$HOME\\.gemini\\config\\plugins\\agy-family-monitor"`;
  const unixCmd = `git clone ${repo} ~/.gemini/config/plugins/agy-family-monitor`;
  document.getElementById('inviteOut').innerHTML =
    `<div class="muted" style="margin-top:6px;color:#4ade80;">✅ 已预录完成！对方只需运行下面任意一行安装通用插件并启用，就会<strong>自动认领归入本家庭组</strong>（全程免填 Token）：</div>` +
    `<div class="muted" style="margin-top:6px;">Windows PowerShell 通用安装命令：</div><code>${esc(winCmd)}</code>` +
    `<div class="muted" style="margin-top:6px;">macOS / Linux 通用安装命令：</div><code>${esc(unixCmd)}</code>`;
}

function onGroupChange() {
  selectedMemberId = null;
  document.getElementById('detailPanel').style.display = 'none';
  loadDashboard();
}

async function createGroupPrompt() {
  const gid = prompt('请输入新家庭组 ID（字母/数字/短横线，如 family-2 或 5x-group1）：');
  if (!gid || !gid.trim()) return;
  const cleanId = gid.trim();
  const gname = prompt('请输入家庭组显示名称（可直接回车使用 ID）：', cleanId);
  const res = await fetch('/admin/groups', {
    method: 'POST', headers: headers(),
    body: JSON.stringify({ group_id: cleanId, name: (gname || cleanId).trim() })
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) return alert(d.error || '新建家庭组失败');
  if (![...grpInput.options].some(o => o.value === d.group_id)) {
    const opt = document.createElement('option');
    opt.value = d.group_id;
    opt.textContent = d.name;
    grpInput.appendChild(opt);
  }
  grpInput.value = d.group_id;
  sessionStorage.setItem('radar_group_id', d.group_id);
  onGroupChange();
}

function renderEnrollDrawer(list) {
  const el = document.getElementById('enrollList');
  if (!el) return;
  if (!list.length) {
    el.innerHTML = '<div class="muted">当前暂无待审批的新成员申请 ✅</div>';
    return;
  }
  const grpOpts = (allGroupsCache || []).map(g => `<option value="${esc(g.group_id)}">${esc(g.name || g.group_id)}</option>`).join('');
  el.innerHTML = list.map(e => `
    <div class="manage-row" style="flex-direction:column;align-items:stretch;gap:8px;padding:10px 0;">
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <span><strong>${esc(e.masked_email || '未知邮箱')}</strong> <span class="badge green">🔒 ${esc(e.account_hash_prefix)}</span></span>
        <span class="muted">设备 ${esc(e.device_hash)} · ${new Date(e.last_seen_at * 1000).toLocaleTimeString()}</span>
      </div>
      <div class="controls">
        <input id="enrName_${e.id}" placeholder="备注名（如：5x-小红）" style="width:150px;" />
        <select id="enrGrp_${e.id}" style="flex:1;">${grpOpts}</select>
        <button class="btn xs primary" onclick="approveEnroll(${e.id})">批准归组</button>
        <button class="btn xs ghost" onclick="rejectEnroll(${e.id})">忽略</button>
      </div>
    </div>
  `).join('');
}

async function approveEnroll(id) {
  const display_name = (document.getElementById(`enrName_${id}`)?.value || '').trim();
  const group_id = document.getElementById(`enrGrp_${id}`)?.value || grpInput.value || 'my-family';
  if (!display_name) return alert('请先填写备注名');
  const res = await fetch('/admin/enrollments/approve', {
    method: 'POST', headers: headers(), body: JSON.stringify({ enrollment_id: id, group_id, display_name })
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) return alert(d.error || '审批失败');
  alert(`已批准「${display_name}」归入 [${group_id}]！对方插件下一轮同步将自动上线。`);
  loadDashboard({ silent: true });
}

async function rejectEnroll(id) {
  await fetch('/admin/enrollments/reject', { method: 'POST', headers: headers(), body: JSON.stringify({ enrollment_id: id }) });
  loadDashboard({ silent: true });
}

function updateWhitelistUi() {
  const btn = document.getElementById('whitelistToggleBtn');
  const hint = document.getElementById('whitelistHint');
  if (btn) btn.textContent = currentStrictWhitelist ? '🔒 严格白名单：开' : '🔓 接收新申请：开';
  if (hint) {
    hint.textContent = currentStrictWhitelist
      ? '当前为严格预录白名单模式：仅认后台已预录邮箱，陌生人发来的入组申请会被直接 403 拒收（彻底防刷假申请）。'
      : '当前已临时开放接收陌生申请：未预录成员装完插件会出现在下方列表等你审批，批完建议重新开启严格白名单。';
  }
}

async function toggleStrictWhitelist() {
  const next = !currentStrictWhitelist;
  const res = await fetch('/admin/settings', {
    method: 'POST', headers: headers(), body: JSON.stringify({ strict_whitelist_mode: next })
  });
  if (!res.ok) return alert('切换白名单模式失败');
  currentStrictWhitelist = next;
  updateWhitelistUi();
  loadDashboard({ silent: true });
}

function renderManageList(members) {
  const curGrp = grpInput.value || 'my-family';
  const otherGroups = (allGroupsCache || []).filter(g => g.group_id !== curGrp);
  document.getElementById('memberManageList').innerHTML = members.map(m => {
    const claimTxt = Number(m.allow_auto_claim) === 1 ? '待自动认领' : '已认领锁定';
    const isTrusted = Number(m.is_trusted_quota_source || 0) === 1;
    const moveSel = otherGroups.length
      ? `<select id="mv_${esc(m.member_id)}" style="padding:4px 6px;font-size:11.5px;"><option value="">调至其他组...</option>${otherGroups.map(g => `<option value="${esc(g.group_id)}">${esc(g.name || g.group_id)}</option>`).join('')}</select><button class="btn xs ghost" onclick="moveMember('${esc(m.member_id)}')">调组</button>`
      : '';
    const regTxt = m.portal_registered ? ' · 🌐已注册网页' : ' · 未注册网页';
    return `<div class="manage-row" style="flex-wrap:wrap;gap:6px;">
      <span><strong>${esc(m.display_name)}</strong> <span class="muted">(${m.active ? '启用' : '停用'} · ${claimTxt}${regTxt}${isTrusted ? ' · 👑余量授信' : ''}${m.account_hash_prefix ? ' · 🔒' + esc(m.account_hash_prefix) : ''})</span></span>
      <div class="controls">
        ${moveSel}
        ${m.portal_registered ? `<button class="btn xs ghost" onclick="resetPortalPassword('${esc(m.member_id)}')" title="清空该成员网页登录密码，便于重新注册">重置网页密码</button>` : ''}
        <button class="btn xs ghost" onclick="toggleQuotaTrust('${esc(m.member_id)}')" title="仅授信设备可更新全组官方 5h/周剩余 %">${isTrusted ? '取消授信' : '设为余量授信'}</button>
        <button class="btn xs ghost" onclick="allowReclaim('${esc(m.member_id)}')" title="换机或重装插件时开放一次自动认领">允许重领</button>
        <button class="btn xs ghost" onclick="toggleMember('${esc(m.member_id)}')">${m.active ? '停用' : '启用'}</button>
        <button class="btn xs" style="background:rgba(239,68,68,.22);border-color:rgba(239,68,68,.45);color:#fca5a5;" onclick="deleteMember('${esc(m.member_id)}')">删除</button>
      </div>
    </div>`;
  }).join('');
}

async function toggleQuotaTrust(member_id) {
  const res = await fetch('/admin/members/toggle', { method: 'POST', headers: headers(), body: JSON.stringify({ member_id, toggle_quota_trust: true }) });
  if (res.ok) loadDashboard({ silent: true });
}

async function allowReclaim(member_id) {
  const res = await fetch('/admin/members/toggle', { method: 'POST', headers: headers(), body: JSON.stringify({ member_id, allow_reclaim: true }) });
  if (res.ok) {
    alert('已重新开放一次性自动认领！成员装好插件后会自动连上。');
    loadDashboard({ silent: true });
  }
}

async function moveMember(member_id) {
  const sel = document.getElementById(`mv_${member_id}`);
  const target_group_id = sel ? sel.value : '';
  if (!target_group_id) return alert('请先在下拉框选择目标家庭组');
  const res = await fetch('/admin/members/move', { method: 'POST', headers: headers(), body: JSON.stringify({ member_id, target_group_id }) });
  if (!res.ok) return alert('调组失败');
  if (selectedMemberId === member_id) closeDetail();
  loadDashboard({ silent: true });
}

async function toggleMember(member_id) {
  const res = await fetch('/admin/members/toggle', { method: 'POST', headers: headers(), body: JSON.stringify({ member_id }) });
  if (res.ok) loadDashboard({ silent: true });
}

async function reissueMember(member_id) {
  const res = await fetch('/admin/members/toggle', { method: 'POST', headers: headers(), body: JSON.stringify({ member_id, rotate_token: true }) });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) return alert(d.error || '重签失败');
  const safeHash = /^[a-f0-9]{64}$/.test(d.allowed_account_hash || '') ? d.allowed_account_hash : '';
  const safeTok = /^rdr_[a-f0-9]{48}$/.test(d.member_token || '') ? d.member_token : '';
  if (!safeHash || !safeTok) return alert('凭证格式异常');
  renderInviteOutput(safeTok, safeHash);
  loadDashboard({ silent: true });
}

async function deleteMember(member_id) {
  const target = (lastDashData?.leaderboard || []).find(x => x.member_id === member_id);
  const name = target ? target.display_name : member_id;
  if (!confirm(`确定永久删除成员「${name}」及其所有上报记录吗？`)) return;
  const res = await fetch('/admin/members/delete', { method: 'POST', headers: headers(), body: JSON.stringify({ member_id }) });
  if (!res.ok) return alert('删除失败');
  if (selectedMemberId === member_id) closeDetail();
  loadDashboard({ silent: true });
}

async function addMember() {
  const display_name = document.getElementById('mName').value.trim();
  const email_or_hash = document.getElementById('mEmail').value.trim().toLowerCase();
  const group_id = grpInput.value.trim() || 'my-family';
  const res = await fetch('/admin/members', { method: 'POST', headers: headers(), body: JSON.stringify({ group_id, display_name, email_or_hash }) });
  const d = await res.json();
  if (!res.ok) return alert(d.error);
  const safeHash = /^[a-f0-9]{64}$/.test(d.allowed_account_hash || '') ? d.allowed_account_hash : '';
  const safeTok = /^rdr_[a-f0-9]{48}$/.test(d.member_token || '') ? d.member_token : '';
  if (!safeHash || !safeTok) return alert('服务端返回凭证格式异常');
  renderInviteOutput(safeTok, safeHash);
  loadDashboard({ silent: true });
}

async function resolveAllAlerts() {
  const group_id = grpInput.value.trim() || 'my-family';
  await fetch('/admin/alerts/resolve', { method: 'POST', headers: headers(), body: JSON.stringify({ group_id }) });
  loadDashboard();
}

async function triggerSelfUpdate() {
  if (!keyInput.value.trim()) return alert('请先输入 ADMIN_KEY');
  if (!confirm('确定通知阿里云服务器从 GitHub 拉取最新代码并自动热重启吗？（全程约 10 秒，数据零丢失）')) return;
  try {
    const res = await fetch('/admin/system/self-update', { method: 'POST', headers: headers(), body: '{}' });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) return alert(d.error || `触发失败 (${res.status})`);
    alert(d.message || '已发送热更新指令，12 秒后自动刷新看板！');
    setTimeout(() => loadDashboard({ silent: true }), 12000);
  } catch (err) {
    alert('网络异常：' + (err?.message || err));
  }
}

if (keyInput.value) loadDashboard({ silent: true });
// 网页看板每 5 分钟自动静默刷新一次（不弹 alert 打断）
setInterval(() => {
  if (keyInput.value.trim() && !document.hidden) loadDashboard({ silent: true });
}, 5 * 60 * 1000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && keyInput.value.trim() && Date.now() - lastDashFetchMs > 30_000) {
    loadDashboard({ silent: true });
  }
});
