const STORAGE_KEY = 'bank-performance-yunduan-webapp-state-v9';
const OLD_STORAGE_KEYS = ['bank-performance-yunduan-webapp-state-v8', 'bank-performance-yunduan-webapp-state-v7', 'bank-performance-yunduan-webapp-state-v6', 'bank-performance-yunduan-webapp-state-v5', 'bank-performance-yunduan-webapp-state-v4', 'bank-performance-yunduan-webapp-state-v3', 'bank-performance-gitee-webapp-state-v3', 'bank-performance-gitee-webapp-state-v2', 'bank-performance-gitee-webapp-state-v1'];
const CONFIG_KEY = 'bank-performance-yunduan-config-v2';
const SESSION_KEY = 'bank-performance-yunduan-session-v1';
const DEVICE_KEY = 'bank-performance-yunduan-device-v1';
const PENDING_SESSION_RELEASE_KEY = 'bank-performance-yunduan-pending-session-release-v1';
const REMOTE_SESSION_TTL_MS = 30 * 60 * 1000;
const REMOTE_SESSION_TOUCH_INTERVAL_MS = 8 * 60 * 1000;
const APP_VERSION = '31.20';
const RECORD_DRAFT_KEY = 'bank-performance-record-draft-v31';
const IN_MINIPROGRAM = (() => { try { return /miniProgram/i.test(navigator.userAgent || '') || window.__wxjs_environment === 'miniprogram'; } catch { return false; } })();
try {
  if (IN_MINIPROGRAM) document.documentElement.classList.add('native-miniprogram');
  if (window.AndroidBridge || window.Android) document.documentElement.classList.add('native-android');
  if (new URLSearchParams(location.search).get('desktop') === 'windows') document.documentElement.classList.add('native-windows');
} catch (err) { console.error(err); }

const REMINDER_SETTINGS_KEY = 'bank-performance-daily-reminder-v1';
const SYNC_META_KEY = 'bank-performance-yunduan-sync-meta-v2';
const API_ROOT = 'https://gitee.com/api/v5';
const PACKAGE_CLOUD_CONFIG = Object.freeze(window.__PERFORMANCE_CLOUD_CONFIG__ || {});
const DEFAULT_ADMIN_PASSWORD_HASH = '240be518fabd2724ddb6f04eeb1da5967448d7e831c08c8fa822809f74c720a9'; // admin123

const COLORS = ['#155EEF', '#079455', '#DC6803', '#7A5AF8', '#0E9384', '#D92D20', '#475467', '#2563eb', '#9333ea', '#0891b2'];

const defaultData = () => {
  const now = new Date().toISOString();
  return {
    version: 10,
    registrationCode: '123456',
    settings: { amountVisibility: 'all' },
    users: [
      {
        id: 'user_admin',
        username: 'admin',
        displayName: '管理员',
        role: 'admin',
        memberId: 'member_admin',
        passwordHash: DEFAULT_ADMIN_PASSWORD_HASH,
        active: true,
        createdAt: now
      }
    ],
    members: [
      { id: 'member_admin', name: '管理员', role: '管理员', active: true, createdAt: now },
      { id: 'member_cuizikun', name: '崔子坤', role: '', active: true, createdAt: now }
    ],
    types: [
      { id: 'type_credit_card', name: '信用卡', unit: '张', price: null, color: '#7A5AF8', active: true, sortOrder: 1, ownerMemberId: 'global', scope: 'global' }
    ],
    records: [],
    deletedRecords: [],
    deletedUsers: [],
    deletedMembers: [],
    coreSummaries: [],
    performanceManager: { staff: [], types: [], updatedAt: '' },
    typePools: {},
    units: [],
    updatedAt: now
  };
};

let state = loadLocal();
let config = loadConfig();
let session = loadSession();
let page = currentUser() ? 'home' : 'auth';
let remoteSha = '';
let syncMeta = loadSyncMeta();
let syncTimer = null;
let syncInFlight = false;
let localRev = 0;            // 本机数据每被用户修改一次加 1：用来发现“同步进行中又有新修改”
let syncQueued = false;      // 同步进行中又有新修改时，结束后立刻补传一次
let syncRetryCount = 0, syncRetryTimer = null, syncSnackTimer = null;
let accountSessionOperation = null;
let managerUnlockedFor = '';
let managerUnlockedHash = '';


function savedRecordDraft() {
  try { return JSON.parse(sessionStorage.getItem(RECORD_DRAFT_KEY) || '{}') || {}; } catch { return {}; }
}
function snapshotRecordDraft() {
  const f = document.getElementById('recordForm');
  if (!f) return;
  const fd = new FormData(f);
  const draft = Object.fromEntries(['memberId','typeId','value','date','remark'].map(k => [k, String(fd.get(k) || '')]));
  sessionStorage.setItem(RECORD_DRAFT_KEY, JSON.stringify(draft));
}
function clearRecordDraft() { sessionStorage.removeItem(RECORD_DRAFT_KEY); }
function restoreRecordDraft() {
  const f = document.getElementById('recordForm'); if (!f) return;
  const d = savedRecordDraft();
  const member = f.elements.namedItem('memberId');
  if (member && d.memberId && [...(member.options || [])].some(o => o.value === d.memberId)) member.value = d.memberId;
  const type = f.elements.namedItem('typeId');
  if (type) {
    type.innerHTML = typeSelectOptions('', member?.value || currentUser()?.memberId || '', true, true);
    if ([...type.options].some(o => o.value === d.typeId)) type.value = d.typeId;
  }
  ['value','date','remark'].forEach(k => { const el=f.elements.namedItem(k); if (el && d[k] !== undefined) el.value=d[k]; });
}
function recordApproved(r) { return r.reviewStatus !== 'pending' && r.reviewStatus !== 'rejected'; }
function validRecords(records) { return (records || []).filter(recordApproved); }
function managerConfig() { return state.performanceManager || { staff: [], types: [], typeOrder: [], updatedAt: '' }; }
function managerTypes() { return (managerConfig().types || []).filter(t => t.active !== false).slice().sort((a,b) => Number(a.sortOrder||0)-Number(b.sortOrder||0)); }
function managerMatchType(text) {
  // Only the explicit keyword list is eligible. Never fuzzy/sub-string match,
  // and never implicitly add the manager category's own name.
  const raw = String(text || '').trim();
  if (!raw) return null;
  return managerTypes().find(t => (t.keywords || []).some(k => String(k || '').trim() === raw)) || null;
}
function managerTypeForRecord(r, apply) {
  const original = typeById(r.typeId);
  return apply ? managerMatchType(original?.name || '') : null;
}
function managerMonthData(month, apply, external = null, source = state) {
  // All remote owners are loaded before this routine; never scope to the logged-in user.
  const records = validRecords(external === null ? source.records : external).filter(r =>
    !month || String(r.date || '').startsWith(month));
  const byName = new Map((source.members || []).map(m => [m.id, String(m.name || '').trim()]));
  const byType = new Map((source.types || []).map(t => [t.id, t]));
  const preferred = apply ? ((source.performanceManager || managerConfig()).staff || []).map(s => String(s).trim()).filter(Boolean) : [];
  const getName = r => String(r.importName || byName.get(r.memberId) || r.memberName || '').trim();
  const getType = r => String(byType.get(r.typeId)?.name || r.originalTypeName || r.typeName || '').trim();
  const unique = items => [...new Set(items.filter(Boolean))];
  // Configured staff are always first, even when they have zero records.
  const names = unique([...preferred, ...records.map(getName)]);
  const members = names.map((name, i) => ({ id: 'manager_staff_' + i, name }));
  const nameIds = new Map(members.map(m => [m.name, m.id]));
  const configuredTypes = apply ? ((source.performanceManager?.types || managerTypes()).filter(t => t.active !== false).slice().sort((a,b)=>Number(a.sortOrder||0)-Number(b.sortOrder||0))) : [];
  const matched = new Map();
  const unmatched = [];
  const originalNames = unique(records.map(getType));
  originalNames.forEach(name => {
    const hit = configuredTypes.find(t => (t.keywords || []).some(k => String(k || '').trim() === name)) || null;
    if (hit) matched.set(name, hit);
    else unmatched.push(name);
  });
  // A rule only absorbs matching records. Unmatched database categories remain visible.
  // Even if a raw category shares the manager display name, it must not merge
  // without an explicitly configured keyword. Keep its ID separate.
  const fallbackTypes = unmatched.map((name, i) => {
    const found = [...byType.values()].find(t => t.name === name);
    const sourceRecord = records.find(r => getType(r) === name);
    return { id: 'manager_raw_type_' + i, name, price: found?.price ?? null, unit: sourceRecord?.unit || found?.unit || '项', sortOrder: configuredTypes.length + i + 1 };
  });
  // Explicit column order is independent of keyword grouping and staff order.
  // Unlisted categories follow their previous order (manager types, then raw types).
  const defaultTypes = [...configuredTypes.map(t => ({ ...t, price: t.price ?? 0 })), ...fallbackTypes];
  const desired = apply ? (source.performanceManager?.typeOrder || []).map(x => String(x).trim()) : [];
  const rank = new Map(desired.map((name, i) => [name, i]));
  const types = defaultTypes.map((t, i) => ({t, i})).sort((a,b) =>
    (rank.has(a.t.name) ? rank.get(a.t.name) : Infinity) - (rank.has(b.t.name) ? rank.get(b.t.name) : Infinity) || a.i - b.i).map(x => x.t);
  const fallbackByName = new Map(fallbackTypes.map(t => [t.name, t]));
  const totals = new Map(), ignored = [];
  records.forEach(r => {
    const name = getName(r), rawType = getType(r);
    const type = matched.get(rawType) || fallbackByName.get(rawType);
    if (!nameIds.has(name) || !type) { ignored.push(r); return; }
    const key = nameIds.get(name) + '@@' + type.id;
    totals.set(key, (totals.get(key) || 0) + Number(r.value || 0));
  });
  return { members, types, totals, ignored };
}

function showManagerGate(hash) {
  return new Promise(resolve => {
    document.querySelector('.gate-overlay')?.remove();
    const overlay = document.createElement('div');
    overlay.className = 'gate-overlay';
    overlay.innerHTML = `<div class="gate-card" role="dialog" aria-modal="true" aria-labelledby="gateTitle">
      <div class="gate-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="10.5" width="16" height="10" rx="3"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/><circle cx="12" cy="15.5" r="1.2" fill="currentColor"/></svg></div>
      <h3 id="gateTitle">业绩管家验证</h3>
      <p class="gate-sub">请输入管理员设置的管家口令<br>验证通过后即可进入</p>
      <div class="gate-input-wrap"><input id="gateInput" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="请输入管家口令"><button type="button" class="gate-eye" id="gateEye" aria-label="显示或隐藏口令">显示</button></div>
      <div class="gate-error" id="gateError" aria-live="polite"></div>
      <div class="gate-actions"><button type="button" class="gate-cancel" id="gateCancel">取消</button><button type="button" class="gate-ok" id="gateOk">验证并进入</button></div>
    </div>`;
    document.body.appendChild(overlay);
    const input = overlay.querySelector('#gateInput');
    const errorEl = overlay.querySelector('#gateError');
    const okBtn = overlay.querySelector('#gateOk');
    const card = overlay.querySelector('.gate-card');
    let done = false;
    const finish = result => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      overlay.classList.add('is-closing');
      setTimeout(() => overlay.remove(), 160);
      resolve(result);
    };
    const submit = async () => {
      if (done || okBtn.disabled) return;
      const value = input.value;
      if (!value) { errorEl.textContent = '请输入管家口令'; input.focus(); return; }
      okBtn.disabled = true; okBtn.textContent = '验证中…';
      let ok = false;
      try { ok = await hashPassword(value) === hash; } catch (err) { console.error(err); }
      okBtn.disabled = false; okBtn.textContent = '验证并进入';
      if (ok) { finish(true); return; }
      errorEl.textContent = '口令不正确，请重新输入';
      card.classList.remove('gate-shake'); void card.offsetWidth; card.classList.add('gate-shake');
      input.value = ''; input.focus();
    };
    function onKey(e) {
      if (e.key === 'Escape') { e.preventDefault(); finish(false); }
      else if (e.key === 'Enter' && document.activeElement === input) { e.preventDefault(); submit(); }
    }
    document.addEventListener('keydown', onKey, true);
    overlay.addEventListener('mousedown', e => { if (e.target === overlay) finish(false); });
    overlay.querySelector('#gateCancel').onclick = () => finish(false);
    overlay.querySelector('#gateEye').onclick = e => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      e.currentTarget.textContent = show ? '隐藏' : '显示';
      input.focus();
    };
    input.addEventListener('input', () => { errorEl.textContent = ''; });
    okBtn.onclick = submit;
    setTimeout(() => input.focus(), 60);
  });
}
async function openManager() {
  if(!requireAuth())return;
  if(cloudReady() && navigator.onLine !== false){
    try {
      const remote=await getRemoteJson(publicFilePath());
      if(remote?.data?.performanceManager){
        state.performanceManager=normalizeManager(remote.data.performanceManager);
        saveLocal(false);
      }
    }catch(err){ console.error(err);showToast('无法取得最新管家配置，请检查网络');return; }
  }
  const hash=managerConfig().accessCodeHash || '';
  if(!isAdmin()){
    if(!hash){showToast('管理员尚未设置管家口令，请联系管理员');return;}
    const key=currentUser()?.id || '';
    if(managerUnlockedFor!==key || managerUnlockedHash!==hash){
      const passed = await showManagerGate(hash);
      if (!passed) return;
      managerUnlockedFor=key;managerUnlockedHash=hash;
    }
  }
  page='manager';render();
}

function normalizeManager(raw) {
  const d = raw && typeof raw === 'object' ? raw : {};
  return {
    staff: Array.isArray(d.staff) ? [...new Set(d.staff.map(x=>String(x).trim()).filter(Boolean))].slice(0,2000) : [],
    typeOrder: Array.isArray(d.typeOrder) ? [...new Set(d.typeOrder.map(x=>String(x).trim()).filter(Boolean))].slice(0,2000) : [],
    types: Array.isArray(d.types) ? d.types.map((x,i)=>({ id:String(x.id||'manager_'+i),name:String(x.name||'').trim(),price:Math.max(0,Number(x.price)||0),unit:String(x.unit||'项').trim()||'项',keywords:Array.isArray(x.keywords)?x.keywords.map(k=>String(k).trim()).filter(Boolean):[],sortOrder:Number(x.sortOrder)||i+1,active:x.active!==false })).filter(t=>t.name).slice(0,1000) : [],
    accessCodeHash: String(d.accessCodeHash || ''),
    updatedAt: String(d.updatedAt || '')
  };
}
function orderedManagerTxtSummary(records) {
  const totals = new Map(), fallback = new Map();
  for (const r of validRecords(records)) {
    const raw = typeById(r.typeId) || {name:r.originalTypeName||r.typeName||'未知类型',unit:r.unit||'项'};
    const t = managerMatchType(raw.name) || raw;
    const id = managerMatchType(raw.name) ? 'manager:' + t.id : 'raw:' + raw.name;
    if (!totals.has(id)) totals.set(id, {type:{...t,unit:t.unit||raw.unit||'项'},value:0});
    totals.get(id).value += Number(r.value || 0);
  }
  return [...totals.values()].sort((a,b)=>(Number(a.type.sortOrder||999999)-Number(b.type.sortOrder||999999)) || String(a.type.name).localeCompare(String(b.type.name),'zh-CN'));
}
function reviewQueueTpl() {
  const pending = (state.records||[]).filter(r=>r.reviewStatus==='pending' && (isSuperAdmin() || inManagedScope(r.memberId)));
  return pending.length ? `<p class="muted">${pending.length} 笔待审核。审核通过后才计入日报、月报和导出。</p><div class="list">${pending.map(r=>{
    const type=typeById(r.typeId), member=memberById(r.memberId);
    return `<div class="item"><div><strong>${safeHtml(member?.name||'未知人员')} · ${safeHtml(type?.name||'未知类型')}</strong><div class="item-sub">${safeHtml(r.date)} · 数量 ${safeHtml(r.value)} · ${safeHtml(r.remark||'')}</div></div><div class="row wrap"><button class="soft small" data-review="${r.id}" data-decision="approved">通过</button><button class="danger small" data-review="${r.id}" data-decision="rejected">驳回</button></div></div>`;
  }).join('')}</div>` : '<div class="empty">暂无待审核业绩</div>';
}
function managerTpl() {
 const d=managerConfig(),list=managerTypes();
 return `<section class="card"><div class="section-title"><h2>业绩管家</h2><button id="backManagerBtn" class="ghost small">返回我的页面</button></div>
 <p class="muted">管理员直接进入，其他账号验证管家口令后进入。点击保存后共享到云端所有客户端。包含列表仅按完整业绩类型名称精确匹配（不模糊、不按子串匹配）；未在包含列表中的类型保持原名。重复配置时按类型排序优先。</p>
 ${isAdmin() ? `<form id="managerCodeForm" class="field"><label>管理员设置管家口令（至少4位，保存后立即生效）</label><div class="row wrap"><input id="managerNewCode" type="password" minlength="4" autocomplete="new-password" placeholder="填写新口令"><button class="soft small" type="submit">更新口令</button></div><small class="muted">普通用户进入时必须验证；请通过安全渠道通知相关人员。</small></form>` : ''}
 <form id="managerForm"><div class="field"><label>业绩人员名单（每行一个姓名）</label><textarea id="managerStaff" rows="5" placeholder="张三&#10;李四">${safeHtml((d.staff||[]).join('\n'))}</textarea></div>
 <div class="field"><label>汇总表业绩类型列顺序（每行一个完整类型名称，从左到右）</label><textarea id="managerTypeOrder" rows="5" placeholder="信用卡&#10;储蓄卡">${safeHtml((d.typeOrder||[]).join('\n'))}</textarea><small class="muted">仅影响启用管家设置后的 Excel 列顺序；未列出的业绩类型保持原有顺序追加在右侧。</small></div>
 <div class="section-title"><h3>业绩类型、单价及包含关键词</h3><button id="managerAddType" type="button" class="ghost small">新增类型</button></div>
 <div id="managerTypeRows">${list.map((t,i)=>managerTypeRow(t,i)).join('')}</div>
 <button class="primary full" type="submit">保存并共享所有用户</button></form></section>
 <section class="card"><div class="section-title"><h2>生成本月汇总 XLSX</h2><span class="pill">单次选择</span></div>
 <div class="field"><label>统计月份</label><input id="managerMonth" type="month" value="${monthStr()}"></div>
 <label class="manager-check"><input id="managerApply" type="checkbox" checked> 本次使用业绩管家设置（不影响下次）</label>
 ${isSuperAdmin() ? `<div class="field"><label>统计单位（一级管理员可选）</label><select id="managerUnit">${unitFilterOptionsHtml(window.__managerUnit || 'all')}</select><small class="muted">选择“全部单位”可调取所有单位数据，也可只调取某一个单位或“未分配单位”。</small></div>` : `<div class="field"><label>统计范围</label><div class="scope-note">仅可调取本单位数据：<strong>${safeHtml(normalizeUnitCode(currentUser()?.unitCode) ? unitLabel(currentUser().unitCode) : '未分配单位')}</strong></div></div>`}
 <button id="managerCloudExport" class="primary full">${managerExportButtonText()}</button>
 <div class="field"><label>导入员工 TXT 文件（可多选）</label><input id="managerTxtFiles" type="file" accept=".txt,text/plain" multiple></div>
 <p class="muted">格式：首行“姓名：张三”；后续每行“业绩类型，数量”或“业绩类型#数量”。自动跳过空行及“业绩：”。不修改任何员工原始记录。</p>
 <button id="managerTxtExport" class="soft full">导入 TXT 并生成 Excel</button><p class="muted" id="managerImportStatus"></p></section>`;
}
function managerTypeRow(t,i) {
 return `<div class="manager-type-row" data-mid="${safeHtml(t.id)}"><div class="field"><label>类型名称</label><input data-field="name" value="${safeHtml(t.name)}" placeholder="例：信用卡"></div><div class="field"><label>单价（元）</label><input data-field="price" type="number" min="0" step="0.01" value="${Number(t.price||0)}"></div><div class="field"><label>合并后单位</label><input data-field="unit" value="${safeHtml(t.unit||'项')}" placeholder="例：张"></div><div class="field"><label>包含业绩类型（完整名称，以逗号/换行分隔，精确匹配）</label><textarea data-field="keywords" rows="2" placeholder="信用卡,办卡">${safeHtml((t.keywords||[]).join('，'))}</textarea></div><div class="row wrap"><button type="button" class="ghost small" data-move="up">上移</button><button type="button" class="ghost small" data-move="down">下移</button><button type="button" class="danger small" data-remove-manager>删除</button></div></div>`;
}
function collectManagerForm() {
 const rows=[...document.querySelectorAll('#managerTypeRows .manager-type-row')];
 const types=rows.map((el,i)=>({id:el.dataset.mid||uid(),name:el.querySelector('[data-field="name"]').value.trim(),price:Number(el.querySelector('[data-field="price"]').value||0),unit:el.querySelector('[data-field="unit"]').value.trim()||'项',keywords:el.querySelector('[data-field="keywords"]').value.split(/[,，#\n;；]+/).map(x=>x.trim()).filter(Boolean),sortOrder:i+1,active:true}));
 if(types.some(t=>!t.name||!Number.isFinite(t.price)||t.price<0)) throw new Error('类型名称不能为空，单价必须为非负数字');
 if(new Set(types.map(t=>t.name)).size!==types.length) throw new Error('业绩类型名称不能重复');
 return normalizeManager({staff:document.getElementById('managerStaff').value.split(/\r?\n/),typeOrder:document.getElementById('managerTypeOrder').value.split(/\r?\n/),types,accessCodeHash:managerConfig().accessCodeHash,updatedAt:new Date().toISOString()});
}
async function shareManager() {
 // Separate public manager update prevents a regular member from rewriting accounts/pricing.
 if (!cloudReady() || navigator.onLine===false) { showToast('配置已保存本地；联网后请再次点击保存并共享'); return; }
 const local = normalizeManager(state.performanceManager);
 try {
  await updateRemoteJsonWithRetry(publicFilePath(),remote=>{
    if(!remote) throw new Error('云端公共数据尚未初始化');
    return {...remote,performanceManager:{...local, accessCodeHash: isAdmin() ? local.accessCodeHash : String(remote.performanceManager?.accessCodeHash || '')},updatedAt:new Date().toISOString()};
  },`update manager configuration ${currentUser()?.id||''}`);
  showToast('业绩管家配置已共享到所有用户端');
 } catch(e) { console.error(e); showToast('配置已保存本机，云端共享失败，请重新保存'); }
}
function parsePerformanceTxt(content, filename='') {
  const lines = String(content || '').replace(/^\ufeff/, '').split(/\r?\n/);
  const first = lines.find(l => l.trim());
  const match = /^姓名\s*[：:]\s*(.+)$/.exec((first || '').trim());
  if (!match) throw new Error(`${filename || 'TXT'}：首行必须为“姓名：xxx”`);
  const name = match[1].trim(), results = [], errors = [];
  let seenName = false;
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    if (!seenName) { seenName = true; return; }
    const fields = line.split(/[，,＃#]/).map(v => v.trim());
    if (fields.length === 3 && fields[0] === '业绩类型' &&
        (fields[1] === '数量或者金额' || fields[1] === '数量或金额') && fields[2] === '单位') return;
    if (fields.length !== 3 || !fields[0] || !fields[1] || !fields[2]) { errors.push(i + 1); return; }
    const value = Number(fields[1]);
    if (!Number.isFinite(value) || value < 0) { errors.push(i + 1); return; }
    results.push({importName:name,originalTypeName:fields[0],value,unit:fields[2],date:monthStr()+'-01'});
  });
  return {name,results,errors};
}
function exportManagerData(month, apply, raw, filename, source = state) {
 const {members,types,totals,ignored}=managerMonthData(month,apply,raw,source);
 if(!members.length||!types.length) {showToast('需要先设置人员和业绩类型，或取消管家设置使用原始人员类型');return;}
 downloadBlob(filename,buildMonthlySummaryXlsx(month,members,types,totals,false,!isManager()));
 showToast(`已生成 Excel：${members.length} 人，${types.length} 类；${ignored.length} 笔未匹配项目未入表`);
}
// Manager reporting deliberately uses the original split documents.  The normal
// application state normalizer is for editing and may discard historical types.
function managerSnapshotFromDocuments(bundle) {
 const pub = bundle.publicRemote.data || {};
 const docs = bundle.userDocs || [];
 const members = (pub.members || []).filter(m => m && m.id);
 const prices = pricingMapFromDocument(bundle.pricingRemote?.data || null);
 const types = [ ...(pub.globalTypes || pub.types || []),
   ...docs.flatMap(d => Array.isArray(d.personalTypes) ? d.personalTypes : []) ].map(t => {
     const entry = prices[t.id];
     const price = entry ? entry.price : t.price;
     return {...t, price: price === null || price === '' || price === undefined || !Number.isFinite(Number(price)) ? null : Number(price)};
   });
 const typeById = new Map(types.map(t => [String(t.id), t]));
 const deleted = new Map(docs.flatMap(d => Array.isArray(d.deletedRecords) ? d.deletedRecords : [])
   .filter(x => x && x.id).map(x => [String(x.id), itemStamp(x)]));
 const records = [];
 const unresolved = new Set();
 for (const doc of docs) {
   if (!Array.isArray(doc.records)) throw new Error(`文件 ${doc.userId || doc.memberId || '未知'} 的 records 不是数组`);
   for (const r of doc.records) {
     if (!r || typeof r !== 'object') continue;
     if (deleted.has(String(r.id)) && deleted.get(String(r.id)) >= itemStamp(r)) continue;
     const rawType = typeById.get(String(r.typeId || ''));
     const name = String(rawType?.name || r.originalTypeName || r.typeName || '').trim();
     if (!name) { unresolved.add(String(r.typeId || '(空)')); continue; }
     records.push({ ...r, memberId: r.memberId || doc.memberId,
       originalTypeName: name, unit: rawType?.unit || r.unit || '项' });
   }
 }
 if (unresolved.size) throw new Error('存在无法识别名称的业绩类型 ID：' + [...unresolved].slice(0,8).join('、'));
 return { records, members, types, users: (pub.users || []).filter(u => u && u.id), performanceManager: normalizeManager(pub.performanceManager),
   fileCount: docs.length, originalCount: docs.reduce((n,d)=>n+d.records.length,0) };
}
function snapshotMemberUnit(snapshot, memberId) {
  const u = (snapshot.users || []).find(x => x.memberId === memberId);
  if (u) return normalizeUnitCode(u.unitCode);
  const m = (snapshot.members || []).find(x => x.id === memberId);
  return normalizeUnitCode(m?.unitCode);
}
// 业绩管家 / 数据工具的取数范围：一级管理员可选单位（或全部）；二级管理员和单位普通人员只能取本单位；工具里的普通员工只能取本人
function managerUnitScope(scope) {
  const user = currentUser();
  if (scope === 'self') return { self: true, unit: null, label: '本人数据' };
  if (isSuperAdmin(user)) {
    const v = document.getElementById('managerUnit')?.value || document.getElementById('toolUnit')?.value || 'all';
    if (v === 'all') return { unit: null, label: '全部单位', tag: '全部单位' };
    return { unit: v, label: v === UNIT_NONE ? '未分配单位' : unitLabel(v), tag: v === UNIT_NONE ? '未分配单位' : v };
  }
  const code = normalizeUnitCode(user?.unitCode);
  return { unit: code || UNIT_NONE, label: code ? unitLabel(code) : '未分配单位', tag: code || '未分配单位' };
}
function managerRecordMonth(value) {
 const s = String(value ?? '').trim();
 const m = /^(\d{4})[-/.年](\d{1,2})(?:[-/.月]|$)/.exec(s);
 if (m) return `${m[1]}-${String(Number(m[2])).padStart(2,'0')}`;
 if (/^\d{13}$/.test(s) || /^\d{10}$/.test(s)) {
   const d = new Date(Number(s) * (s.length === 10 ? 1000 : 1));
   if (!Number.isNaN(d.getTime())) return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}`;
 }
 return '';
}
function managerCloudAudit(records, month) {
 const months = new Map(), statuses = new Map();
 let undated = 0, inMonth = 0, approved = 0;
 for (const r of records) {
   const m = managerRecordMonth(r.date);
   if (!m) undated++; else months.set(m, (months.get(m) || 0) + 1);
   if (m !== month) continue;
   inMonth++;
   const status = String(r.reviewStatus ?? '(未设置)').trim() || '(未设置)';
   statuses.set(status, (statuses.get(status) || 0) + 1);
   if (recordApproved(r)) approved++;
 }
 return {inMonth,approved,undated,months:[...months].sort((a,b)=>b[0].localeCompare(a[0])),statuses:[...statuses]};
}
async function exportManagerCloud(scope = 'all') {
  // Click handlers may supply a MouseEvent; only explicit 'self' / 'unit' may restrict results.
  scope = scope === 'self' ? 'self' : (scope === 'unit' ? 'unit' : 'all');
  if (!requireAuth()) return;
  if (scope === 'all' && !isSuperAdmin() && (page !== 'manager' || managerUnlockedFor !== currentUser()?.id || managerUnlockedHash !== managerConfig().accessCodeHash)) {
    showToast('请先验证管家口令进入业绩管家'); return;
  }
  if (!cloudReady() || navigator.onLine === false) { showToast('汇总需要联网读取云端数据'); return; }
  const apply = !!document.getElementById('useManagerOneTime')?.checked || !!document.getElementById('managerApply')?.checked;
  const month = document.getElementById('managerMonth')?.value || document.getElementById('toolMonth')?.value || window.__selectedMonth || monthStr();
  const sc = managerUnitScope(scope);
  const btn = document.getElementById('managerCloudExport');
  if (btn) { btn.disabled = true; btn.textContent = '正在核对云端员工记录…'; }
  try {
    if (!(await ensureCurrentAccountSession({ touch: true, showMessage: true }))) return;
    const bundle = await fetchRemoteBundle(currentUser(), true);
    if (!bundle) throw new Error('云端分文件目录不存在');
    const snapshot = managerSnapshotFromDocuments(bundle);
    const me = currentUser();
    const inScope = r => sc.self ? r.memberId === me?.memberId
      : (sc.unit === null ? true : (sc.unit === UNIT_NONE ? !snapshotMemberUnit(snapshot, r.memberId) : snapshotMemberUnit(snapshot, r.memberId) === sc.unit));
    const scopedAll = snapshot.records.filter(inScope);
    const audit = managerCloudAudit(scopedAll, month);
    const raw = validRecords(scopedAll).filter(r => managerRecordMonth(r.date) === month);
    // 人员名单只保留本范围内的成员，避免带出其他单位的姓名
    const names = new Set(snapshot.members.filter(m => sc.self ? m.id === me?.memberId : (sc.unit === null ? true : (sc.unit === UNIT_NONE ? !snapshotMemberUnit(snapshot, m.id) : snapshotMemberUnit(snapshot, m.id) === sc.unit))).map(m => String(m.name || '').trim()));
    const scoped = (sc.unit === null && !sc.self) ? snapshot : { ...snapshot, performanceManager: { ...snapshot.performanceManager, staff: (snapshot.performanceManager.staff || []).filter(n => names.has(String(n).trim())) } };
    const months = audit.months.map(([m,n])=>`${m}：${n}笔`).join('，') || '无有效日期';
    const statuses = audit.statuses.map(([k,n])=>`${k}：${n}笔`).join('，') || '无';
    const globalPart = (sc.unit === null && !sc.self) ? `读取 ${snapshot.fileCount} 个文件，原始 ${snapshot.originalCount} 笔，保留 ${snapshot.records.length} 笔；` : '';
    const summary = `统计范围：${sc.label}。${globalPart}${month} 共 ${audit.inMonth} 笔，审核有效 ${raw.length} 笔。云端月份分布：${months}。本月审核状态：${statuses}。无法识别日期 ${audit.undated} 笔。`;
    const status = document.getElementById('managerImportStatus');
    if (status) status.textContent = summary;
    if (!raw.length) {
      showToast(`${sc.label} ${month} 有效记录为 0，已停止导出。请查看页面下方的月份与审核状态诊断。`);
      return;
    }
    const tag = sc.self ? '个人' : (sc.unit === null ? '全员' : sc.tag);
    exportManagerData(month, apply, raw, `${month}_业绩管家${tag}汇总.xlsx`, scoped);
    showToast(`已核对：${sc.label} ${month} 共 ${audit.inMonth} 笔，审核有效 ${raw.length} 笔`);
  } catch (err) { console.error(err); showToast('数据读取失败：' + String(err?.message || err).slice(0,160)); }
  finally { if (btn) { btn.disabled = false; btn.textContent = managerExportButtonText(); } }
}
function managerExportButtonText() { return isSuperAdmin() ? '读取云端数据并生成 Excel' : '读取本单位云端数据并生成 Excel'; }

function bindManagerPage() {
 const managerUnitSelect = document.getElementById('managerUnit');
 if (managerUnitSelect) { managerUnitSelect.onchange = () => { window.__managerUnit = managerUnitSelect.value; }; enhanceSelectControl(managerUnitSelect, { icon: '单', wideMenu: true, menuLabel: '选择统计单位' }); }
 const back=document.getElementById('backManagerBtn'); if(back)back.onclick=()=>{page='settings';render();};
 const codeForm=document.getElementById('managerCodeForm');
 if(codeForm)codeForm.onsubmit=async e=>{
   e.preventDefault();if(!isAdmin())return;
   const code=document.getElementById('managerNewCode')?.value||'';
   if(code.length<4){showToast('管家口令至少4位');return;}
   const hash=await hashPassword(code);
   state.performanceManager={...normalizeManager(managerConfig()),accessCodeHash:hash,updatedAt:new Date().toISOString()};
   saveLocal(false);await shareManager();document.getElementById('managerNewCode').value='';
 };
 const form=document.getElementById('managerForm');
 if(form) {
  const rows=document.getElementById('managerTypeRows');
  document.getElementById('managerAddType').onclick=()=>{rows.insertAdjacentHTML('beforeend',managerTypeRow({id:uid(),name:'',price:0,keywords:[]},rows.children.length));};
  rows.onclick=e=>{
   const btn=e.target.closest('button');if(!btn)return;
   const row=btn.closest('.manager-type-row');if(!row)return;
   if(btn.hasAttribute('data-remove-manager'))row.remove();
   if(btn.dataset.move==='up' && row.previousElementSibling)rows.insertBefore(row,row.previousElementSibling);
   if(btn.dataset.move==='down' && row.nextElementSibling)rows.insertBefore(row.nextElementSibling,row);
  };
  form.onsubmit=async e=>{e.preventDefault();try {state.performanceManager=collectManagerForm();saveLocal(false);await shareManager();}catch(err){showToast(String(err.message||err));}};
 }
 const cloud=document.getElementById('managerCloudExport');if(cloud)cloud.onclick=()=>exportManagerCloud('all');
 const txt=document.getElementById('managerTxtExport');if(txt)txt.onclick=async()=>{
  const files=[...(document.getElementById('managerTxtFiles')?.files||[])];
  if(!files.length){showToast('请选择一个或多个 TXT 文件');return;}
  const all=[];const problems=[];
  for(const file of files){
   try {const parsed=parsePerformanceTxt(await file.text(),file.name);all.push(...parsed.results);if(parsed.errors.length)problems.push(`${file.name} 第${parsed.errors.join('、')}行`);}catch(e){problems.push(String(e.message));}
  }
  document.getElementById('managerImportStatus').textContent=`已识别 ${all.length} 行。${problems.length?'跳过：'+problems.join('；'):''}`;
  if(!all.length){showToast('未识别到有效业绩记录');return;}
  const month=document.getElementById('managerMonth').value||monthStr();
  const apply=!!document.getElementById('managerApply').checked;
  all.forEach(r=>{r.date=month+'-01';});
  // TXT names and categories are self-contained. Never mutate shared application state.
  // The same one-time manager switch applies to both cloud and TXT exports.
  exportManagerData(month,apply,all,`${month}_TXT业绩汇总.xlsx`);
 };
}


// v31.4: client-only quick tools. These never change state.records or cloud data.
let quickToolsReturnPage = 'home';
let quickToolDraft = { text: '', month: monthStr(), rules: [], preview: null };
let quickToolPanelOpen = false;
// ===================== 我的关注 =====================
function favoriteCatalog() {
  const admin = isAdmin();
  const manager = isManager();
  const toolsTitle = admin ? '数据工具（全部数据）' : '数据工具（仅本人数据）';
  const g = (pg, label, items) => ({ page: pg, label, items: items.filter(Boolean).map(i => ({ key: `${pg}:${i.id || ''}`, title: i.title, desc: i.desc || '' })).map(i => ({ ...i, page: pg })) });
  return [
    g('home', '首页', [
      { id: 'overview', title: '今日与本月概览', desc: '查看关键数字并快速记录业绩' },
      { id: 'core', title: '业绩核心汇总', desc: '按日期查看汇总大类' },
      { id: 'today', title: '今日各项业绩', desc: '当天各类型数量与金额' },
      { id: 'month', title: '本月各项业绩', desc: '本月类型汇总与最高项目' }
    ]),
    g('add', '记录', [{ id: '', title: '记录业绩', desc: '选择类型并录入数量' }]),
    g('day', '日报', [
      { id: 'overview', title: '日报概览', desc: '选择日期和成员并查看关键数字' },
      { id: 'types', title: '各项业绩汇总', desc: '各类型当天数量与总价' },
      { id: 'textsummary', title: '日报文本汇总', desc: '生成可直接复制的当日业绩文本' },
      manager && { id: 'members', title: '成员价格明细', desc: '每位成员当天业绩明细' },
      admin && { id: 'units', title: '单位汇总', desc: '按单位对比当天业绩' },
      { id: 'details', title: '当天记录明细', desc: '查看或删除原始记录' }
    ]),
    g('month', '月报', [
      { id: 'overview', title: '月度概览', desc: '选择月份和成员并查看总业绩' },
      { id: 'chart', title: '类型月度对比', desc: '对比不同业绩的月总价或数量' },
      { id: 'distribution', title: '业绩占比分布', desc: '各项业绩占当月总价格的比例' },
      { id: 'trend', title: '单项每日趋势', desc: '某一业绩类型每日变化' },
      { id: 'summary', title: '单项业绩汇总', desc: '每种业绩数量与总价' },
      manager && { id: 'members', title: '成员月度明细', desc: '每位成员月度价格明细' },
      admin && { id: 'units', title: '单位汇总', desc: '按单位对比本月业绩' }
    ]),
    g('settings', '我的', [
      { id: 'account', title: '账号与密码', desc: '查看账号、修改密码或退出' },
      { id: 'sync', title: '自动同步状态', desc: '查看同步状态并手动拉取或上传' },
      { id: 'amount', title: '金额显示权限', desc: '金额可见范围' },
      admin && { id: 'cloud', title: '统一云端配置', desc: '修改全公司数据存储位置' },
      admin && { id: 'registration', title: '注册校验码', desc: '修改新用户注册校验码' },
      admin && { id: 'units', title: '单位管理', desc: '设置单位编号，查看各单位人员' },
      manager && { id: 'users', title: admin ? '用户账号管理' : '本单位人员管理', desc: '分配单位、角色、重置密码和账号状态' },
      manager && { id: 'members', title: '成员管理', desc: '新增或维护成员资料' },
      { id: 'typepool', title: '业绩类型池', desc: '挑选我的常用业绩类型' },
      { id: 'types', title: admin ? '业绩类型与定价' : '我的业绩类型', desc: admin ? '定价并将个人类别转为公共类别' : '新增和查看个人可用类别' },
      admin && { id: 'core', title: '核心汇总管理', desc: '维护首页核心汇总大类' },
      manager && { id: 'reviews', title: '业绩二次审核', desc: '审核待生效的业绩记录' },
      { id: 'reminder', title: '每日录入提醒', desc: '设置每天晚上的提醒时间' },
      { id: 'tools', title: toolsTitle, desc: '导出数据或清理记录' },
      { id: 'about', title: '关于该应用程序', desc: '版本信息和使用说明' }
    ]),
    { page: 'top', label: '顶部功能', items: [
      { key: 'quicktools:', page: 'quicktools', title: '便捷工具', desc: '快速整理文本并生成汇总' },
      { key: 'manager:', page: 'manager', title: '业绩管家', desc: '管理员直接进入，其他用户须验证口令' }
    ] }
  ];
}
function favoritesStorageKey() { return `bank-performance-favorites-v1:${currentUser()?.id || 'guest'}`; }
function favoriteAllItems() { return favoriteCatalog().flatMap(group => group.items.map(i => ({ ...i, groupLabel: group.label }))); }
function loadFavorites() {
  let list = [];
  try { list = JSON.parse(localStorage.getItem(favoritesStorageKey()) || '[]'); } catch {}
  const valid = new Set(favoriteAllItems().map(i => i.key));
  return (Array.isArray(list) ? list : []).filter((k, i, a) => valid.has(k) && a.indexOf(k) === i);
}
function saveFavorites(list) { try { localStorage.setItem(favoritesStorageKey(), JSON.stringify(list)); } catch {} }
function toggleFavorite(key) {
  const list = loadFavorites();
  const next = list.includes(key) ? list.filter(k => k !== key) : [...list, key];
  saveFavorites(next);
  renderFavoritePanel();
}
function openFavorite(key) {
  const item = favoriteAllItems().find(i => i.key === key);
  if (!item) return;
  closeFavoritePanel();
  if (item.page === 'quicktools') { openQuickTools(); return; }
  if (item.page === 'manager') { openManager(); return; }
  const moduleId = key.slice(key.indexOf(':') + 1);
  if (moduleId) window.__moduleViews = { ...(window.__moduleViews || {}), [item.page]: moduleId };
  page = item.page;
  render();
  window.scrollTo(0, 0);
}
function closeFavoritePanel() {
  const layer = document.getElementById('favLayer');
  if (!layer) return;
  layer.classList.remove('is-open');
  document.getElementById('favHeaderBtn')?.setAttribute('aria-expanded', 'false');
  setTimeout(() => { if (!layer.classList.contains('is-open')) layer.remove(); }, 220);
}
function renderFavoritePanel() {
  const layer = document.getElementById('favLayer');
  if (!layer) return;
  const favs = loadFavorites();
  const all = favoriteAllItems();
  const byKey = new Map(all.map(i => [i.key, i]));
  const tiles = favs.map(k => byKey.get(k)).filter(Boolean).map(i => `<div class="fav-tile">
      <button type="button" class="fav-tile-main" data-fav-open="${safeHtml(i.key)}"><strong>${safeHtml(i.title)}</strong><span>${safeHtml(i.groupLabel)}</span></button>
      <button type="button" class="fav-tile-remove" data-fav-toggle="${safeHtml(i.key)}" aria-label="取消关注${safeHtml(i.title)}">✕</button>
    </div>`).join('');
  const groups = favoriteCatalog().map(group => `<div class="fav-group"><h4>${safeHtml(group.label)}</h4>${group.items.map(i => {
      const on = favs.includes(i.key);
      return `<div class="fav-row"><button type="button" class="fav-row-main" data-fav-open="${safeHtml(i.key)}"><strong>${safeHtml(i.title)}</strong><span>${safeHtml(i.desc)}</span></button><button type="button" class="fav-star ${on ? 'on' : ''}" data-fav-toggle="${safeHtml(i.key)}" aria-pressed="${on}" aria-label="${on ? '取消关注' : '加入关注'}${safeHtml(i.title)}">${on ? '已关注' : '+ 关注'}</button></div>`;
    }).join('')}</div>`).join('');
  const bodyEl = layer.querySelector('.fav-body');
  const keepScroll = bodyEl.scrollTop;
  layer.querySelector('.fav-fixed').innerHTML = `<section class="fav-section"><h3>已关注 <em>${favs.length}</em></h3>${tiles ? `<div class="fav-grid">${tiles}</div>` : '<div class="fav-empty">还没有关注的功能，从下方“全部功能”里点“+ 关注”添加，之后可在这里一键直达。</div>'}</section>`;
  bodyEl.innerHTML = `<section class="fav-section"><h3>全部功能</h3><p class="fav-tip">点功能名称直接前往；点右侧“+ 关注”加入我的关注。</p>${groups}</section>`;
  bodyEl.scrollTop = keepScroll;
  layer.querySelectorAll('[data-fav-open]').forEach(b => b.onclick = () => openFavorite(b.dataset.favOpen));
  layer.querySelectorAll('[data-fav-toggle]').forEach(b => b.onclick = () => toggleFavorite(b.dataset.favToggle));
}
function openFavoritePanel() {
  if (!requireAuth('请先登录后再使用')) return;
  const existing = document.getElementById('favLayer');
  if (existing) { closeFavoritePanel(); return; }
  closeSmartSelects?.();
  const layer = document.createElement('div');
  layer.id = 'favLayer';
  layer.className = 'fav-layer';
  layer.innerHTML = `<div class="fav-backdrop" data-fav-close></div><section class="fav-panel" role="dialog" aria-modal="true" aria-label="我的关注">
    <div class="fav-head"><h2>我的关注</h2><button type="button" class="fav-close" data-fav-close aria-label="关闭">✕</button></div>
    <div class="fav-fixed"></div><div class="fav-body"></div></section>`;
  document.body.appendChild(layer);
  layer.querySelectorAll('[data-fav-close]').forEach(b => b.onclick = closeFavoritePanel);
  renderFavoritePanel();
  document.getElementById('favHeaderBtn')?.setAttribute('aria-expanded', 'true');
  requestAnimationFrame(() => layer.classList.add('is-open'));
}
document.addEventListener('keydown', e => { if (e.key === 'Escape' && document.getElementById('favLayer')) closeFavoritePanel(); });

function openQuickTools() {
  if (!requireAuth()) return;
  if (page !== 'quicktools') quickToolsReturnPage = page === 'manager' ? 'settings' : page;
  page = 'quicktools'; render();
}
function closeQuickTools() { page = quickToolsReturnPage || 'home'; render(); }
function parseQuickPerformanceText(content) {
  const lines = String(content || '').replace(/^\ufeff/, '').split(/\r?\n/);
  const records = [], errors = [], names = [];
  let person = '';
  lines.forEach((raw, idx) => {
    const line = raw.trim();
    if (!line) return;
    const match = /^姓名\s*[：:]\s*(.+)$/.exec(line);
    if (match) {
      person = match[1].trim();
      if (!person) errors.push(`第${idx + 1}行：姓名不能为空`);
      else if (!names.includes(person)) names.push(person);
      return;
    }
    if (/^业绩\s*[：:]\s*$/.test(line)) return;
    const fields = line.split(/[，,＃#]/).map(s => s.trim());
    if (fields.length === 3 && fields[0] === '业绩类型' && ['数量或者金额','数量或金额'].includes(fields[1]) && fields[2] === '单位') return;
    if (!person) { errors.push(`第${idx + 1}行：请先填写“姓名：xxx”`); return; }
    if (fields.length !== 3 || fields.some(s => !s)) { errors.push(`第${idx + 1}行：应为“类型，数值，单位”`); return; }
    const val = Number(fields[1]);
    if (!Number.isFinite(val) || val < 0) { errors.push(`第${idx + 1}行：数量或金额无效`); return; }
    records.push({importName: person, originalTypeName:fields[0],value:val,unit:fields[2]});
  });
  return {names,records,errors};
}
function normalizeQuickRules(raw) {
  const rules=[];
  for (const entry of raw || []) {
    const name=String(entry.name||'').trim();
    const keywords=[...new Set((Array.isArray(entry.keywords)?entry.keywords:String(entry.keywords||'').split(/[,，#\n;；]+/)).map(s=>String(s).trim()).filter(Boolean))];
    if (!name && !keywords.length) continue;
    if (!name || !keywords.length) throw new Error('每项包含规则必须填写汇总类型和至少一个完整原始类型名称');
    if (rules.some(r=>r.name===name)) throw new Error('汇总类型名称不能重复');
    rules.push({name,keywords,unit:String(entry.unit||'').trim()});
  }
  return rules;
}
function quickSummary(parsed, rules) {
  const members=parsed.names.map((name,i)=>({id:'quick_member_'+i,name}));
  const memberIds=new Map(members.map(m=>[m.name,m.id]));
  // Only explicit keyword equality merges types; no substring or automatic rule-title matching.
  const allTypes=[], typeMap=new Map(), totals=new Map();
  rules.forEach((r,i)=>{
    const id='quick_group_'+i;
    const type={id,name:r.name,unit:r.unit||'项',price:0};
    allTypes.push(type);typeMap.set(id,type);
  });
  parsed.records.forEach(r=>{
    const ruleIndex=rules.findIndex(x=>x.keywords.includes(r.originalTypeName));
    const key=ruleIndex>=0?'quick_group_'+ruleIndex:'quick_raw_'+r.originalTypeName+'\u0000'+r.unit;
    if(!typeMap.has(key)) {
      const type={id:key,name:r.originalTypeName,unit:r.unit,price:0};
      allTypes.push(type);typeMap.set(key,type);
    }
    if(ruleIndex>=0 && !rules[ruleIndex].unit) typeMap.get(key).unit=r.unit;
    const totalKey=memberIds.get(r.importName)+'@@'+key;
    totals.set(totalKey,(totals.get(totalKey)||0)+r.value);
  });
  return {members,types:allTypes,totals};
}
function quickToolTpl() {
  const d=quickToolDraft;
  return `<section class="card"><div class="section-title"><h2>便捷工具</h2><button id="quickBackBtn" class="ghost small" type="button">返回原页面</button></div>
    <p class="muted">无需管家口令，所有已登录用户均可使用。只处理本次粘贴的文本，不修改原有记录或云端设置。</p>
    <div class="quick-tool-list"><button id="quickTextOpen" class="primary quick-tool-big" type="button">📋 文本业绩汇总统计 <span>粘贴多人业绩 · 精确包含 · 月汇总 Excel</span></button></div></section>
    <section class="card" id="quickTextPanel" style="display:${quickToolPanelOpen ? 'block' : 'none'}"><div class="section-title"><h2>文本业绩汇总统计</h2><span class="pill">仅本次有效</span></div>
    <div class="field"><label for="quickMonth">汇总月份</label><input id="quickMonth" type="month" value="${safeHtml(d.month||monthStr())}"></div>
    <div class="field"><label for="quickInput">粘贴业绩文本（可连续填写多个人）</label><textarea id="quickInput" rows="12" spellcheck="false" placeholder="姓名：张三&#10;业绩：&#10;吸金，10，万&#10;姓名：李四&#10;业绩：&#10;吸金，15，万">${safeHtml(d.text)}</textarea></div>
    <div class="section-title"><h3>自定义包含关系</h3><button id="quickAddRule" type="button" class="soft small">+ 新增规则</button></div>
    <p class="muted">仅当原始业绩类型的完整名称与包含列表中某一项完全相同时才归并。未列出的类型保持文本原名和单位；规则不上传云端。</p>
    <div id="quickRuleRows">${d.rules.map(quickRuleRow).join('')}</div>
    <button id="quickGenerate" type="button" class="primary full">生成月汇总 Excel</button>
    <p class="muted" id="quickStatus" role="status"></p><div id="quickPreview"></div></section>`;
}
function quickRuleRow(r={name:'',unit:'',keywords:[]}) {
  return `<div class="quick-rule-row"><div class="field"><label>归并后的业绩类型</label><input data-quick="name" placeholder="例：吸金合计" value="${safeHtml(r.name||'')}"></div><div class="field"><label>包含的完整原始类型（逗号或换行分隔）</label><textarea rows="2" data-quick="keywords" placeholder="吸金，储蓄">${safeHtml((r.keywords||[]).join('，'))}</textarea></div><div class="field"><label>归并后单位（选填）</label><input data-quick="unit" placeholder="例：万" value="${safeHtml(r.unit||'')}"></div><button type="button" class="danger small" data-quick-remove>删除此规则</button></div>`;
}
function captureQuickDraft() {
  const panel=document.getElementById('quickTextPanel');if(!panel)return;
  quickToolDraft.text=document.getElementById('quickInput')?.value||'';
  quickToolDraft.month=document.getElementById('quickMonth')?.value||monthStr();
  quickToolDraft.rules=[...document.querySelectorAll('.quick-rule-row')].map(row=>({
    name:row.querySelector('[data-quick="name"]').value,
    unit:row.querySelector('[data-quick="unit"]').value,
    keywords:row.querySelector('[data-quick="keywords"]').value.split(/[,，#\n;；]+/).map(x=>x.trim()).filter(Boolean)
  }));
}
function bindQuickToolPage() {
  const back=document.getElementById('quickBackBtn');if(back)back.onclick=()=>{captureQuickDraft();closeQuickTools();};
  const btn=document.getElementById('quickTextOpen');
  const panel=document.getElementById('quickTextPanel');
  if (!btn||!panel) return;
  btn.onclick=()=>{quickToolPanelOpen=!quickToolPanelOpen;panel.style.display=quickToolPanelOpen?'block':'none';};
  const rules=document.getElementById('quickRuleRows');
  document.getElementById('quickAddRule').onclick=()=>rules.insertAdjacentHTML('beforeend',quickRuleRow());
  rules.onclick=e=>{const target=e.target.closest('[data-quick-remove]');if(target)target.closest('.quick-rule-row')?.remove();};
  document.getElementById('quickGenerate').onclick=async()=>{
    // Yield to the mobile WebView before expensive workbook creation.
    captureQuickDraft();
    const generateButton=document.getElementById('quickGenerate');
    if(generateButton.disabled)return;
    generateButton.disabled=true;
    const status=document.getElementById('quickStatus');
    const preview=document.getElementById('quickPreview');
    try {
      status.textContent='正在生成 Excel，请稍候…';
      await new Promise(resolve=>setTimeout(resolve,0));
      if(!quickToolDraft.month)throw new Error('请先选择汇总月份');
      const parsed=parseQuickPerformanceText(quickToolDraft.text);
      if(parsed.errors.length){status.textContent='文本格式有误：'+parsed.errors.slice(0,15).join('；');return;}
      if(!parsed.records.length)throw new Error('没有识别到有效业绩，请按“姓名：张三 / 业绩： / 吸金，10，万”填写');
      const normalized=normalizeQuickRules(quickToolDraft.rules);
      const result=quickSummary(parsed,normalized);
      const file=buildMonthlySummaryXlsx(quickToolDraft.month,result.members,result.types,result.totals,true);
      downloadBlob(`${quickToolDraft.month}_文本业绩月汇总.xlsx`,file);
      status.textContent=`成功汇总 ${result.members.length} 人、${parsed.records.length} 笔业绩、${result.types.length} 类；Excel 已生成。`;
      // Limit the preview DOM, not the exported data, to avoid mobile WebView OOM.
      const previewMembers=result.members.slice(0,30), previewTypes=result.types.slice(0,15);
      preview.innerHTML=`<p class="muted">预览前 ${previewMembers.length} 人、前 ${previewTypes.length} 类；完整数据均已写入 Excel。</p><div class="quick-preview-scroll"><table class="quick-preview-table"><thead><tr><th>人员</th>${previewTypes.map(t=>`<th>${safeHtml(t.name)}（${safeHtml(t.unit)}）</th>`).join('')}</tr></thead><tbody>${previewMembers.map(m=>`<tr><th>${safeHtml(m.name)}</th>${previewTypes.map(t=>`<td>${Number(result.totals.get(m.id+'@@'+t.id)||0)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
    }catch(err){status.textContent=String(err.message||err);preview.innerHTML='';}
    finally{generateButton.disabled=false;}
  };
}

function uid() {
  return 'id_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}
function randomToken() {
  if (window.crypto?.randomUUID) return crypto.randomUUID().replace(/-/g, '');
  const bytes = new Uint8Array(24);
  if (window.crypto?.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes).map(v => v.toString(16).padStart(2, '0')).join('');
}
function getDeviceId() {
  let id = String(localStorage.getItem(DEVICE_KEY) || '').trim();
  if (!id) {
    id = `device_${randomToken().slice(0, 24)}`;
    localStorage.setItem(DEVICE_KEY, id);
  }
  return id;
}
function deviceLabel() {
  const ua = String(navigator.userAgent || '');
  const platform = /Android/i.test(ua) ? 'Android设备' : /iPhone|iPad|iPod/i.test(ua) ? 'iOS设备' : document.documentElement.classList.contains('native-windows') ? 'Windows设备' : '网页设备';
  return `${platform}-${getDeviceId().slice(-6).toUpperCase()}`;
}
function dateMs(value) {
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? ms : 0;
}
function pad2(n) { return String(n).padStart(2, '0'); }
function nativeBridge() { return window.AndroidBridge || window.Android || null; }
function loadReminderSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(REMINDER_SETTINGS_KEY) || '{}');
    const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(saved.time || '')) ? String(saved.time) : '20:00';
    return { enabled: saved.enabled === true, time };
  } catch {
    return { enabled: false, time: '20:00' };
  }
}
let reminderSettings = loadReminderSettings();
let browserReminderTimer = null;
function saveReminderSettings(settings) {
  reminderSettings = { enabled: settings.enabled === true, time: settings.time || '20:00' };
  localStorage.setItem(REMINDER_SETTINGS_KEY, JSON.stringify(reminderSettings));
}
function hasNativeReminder() {
  const bridge = nativeBridge();
  return !!bridge && typeof bridge.setDailyReminder === 'function';
}
function reminderTimeParts(value = reminderSettings.time) {
  const matched = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value || ''));
  return matched ? { hour: Number(matched[1]), minute: Number(matched[2]) } : { hour: 20, minute: 0 };
}
let nativeReminderStatus = null;
function readNativeReminderStatus() {
  const bridge = nativeBridge();
  if (!bridge || typeof bridge.getReminderStatus !== 'function') return null;
  try {
    const value = bridge.getReminderStatus();
    nativeReminderStatus = typeof value === 'string' ? JSON.parse(value) : value;
    return nativeReminderStatus;
  } catch (err) {
    console.error(err);
    return null;
  }
}
function applyNativeReminder(settings = reminderSettings) {
  const bridge = nativeBridge();
  if (!bridge || typeof bridge.setDailyReminder !== 'function') return false;
  const { hour, minute } = reminderTimeParts(settings.time);
  try {
    const value = bridge.setDailyReminder(!!settings.enabled, hour, minute);
    if (typeof value === 'string' && value.trim()) nativeReminderStatus = JSON.parse(value);
    else readNativeReminderStatus();
    return true;
  } catch (err) {
    console.error(err);
    return false;
  }
}
function formatReminderDateTime(value) {
  const ms = Number(value || 0);
  if (!ms) return '尚未安排';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '尚未安排';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function reminderStatusText(value) {
  const map = {
    none: '暂无记录',
    sent_alarm: '系统闹钟已成功发送',
    sent_backup_job: '备用后台任务已成功发送',
    sent_test_alarm: '后台测试已成功发送',
    blocked_alarm: '系统闹钟已触发，但通知权限被阻止',
    blocked_backup_job: '备用任务已触发，但通知权限被阻止',
    blocked_test_alarm: '后台测试已触发，但通知权限被阻止'
  };
  return map[String(value || '')] || String(value || '暂无记录').replaceAll('_', ' ');
}
function nativeReminderStatusTpl() {
  if (!hasNativeReminder()) return '';
  const status = nativeReminderStatus || readNativeReminderStatus() || {};
  const exact = status.exactAlarmAllowed === true;
  const notify = status.notificationAllowed === true;
  const battery = status.batteryExempt === true;
  const mode = String(status.scheduleMode || 'none');
  return `<div class="reminder-status-panel">
    <div class="reminder-status-title"><strong>系统提醒状态</strong><span class="status-pill ${notify && exact ? 'ok' : 'warn'}">${notify && exact ? '可按时提醒' : '需要检查权限'}</span></div>
    <div class="reminder-status-grid">
      <span>通知权限</span><strong class="${notify ? 'status-ok' : 'status-warn'}">${notify ? '已允许' : '未允许'}</strong>
      <span>精确定时</span><strong class="${exact ? 'status-ok' : 'status-warn'}">${exact ? '已允许' : '未允许，可能延迟'}</strong>
      <span>后台电池策略</span><strong class="${battery ? 'status-ok' : 'status-warn'}">${battery ? '已设为不受限制' : '系统优化中，建议允许后台'}</strong>
      <span>下次计划</span><strong>${safeHtml(formatReminderDateTime(status.nextTrigger))}</strong>
      <span>调度方式</span><strong>${safeHtml(mode)}</strong>
      <span>最近一次结果</span><strong>${safeHtml(reminderStatusText(status.lastResult))}</strong>
    </div>
  </div>`;
}
window.refreshReminderStatusFromNative = () => {
  readNativeReminderStatus();
  if (page === 'settings') render();
};
async function showBrowserReminder() {
  if (!('Notification' in window)) return false;
  try {
    let permission = Notification.permission;
    if (permission === 'default') permission = await Notification.requestPermission();
    if (permission !== 'granted') return false;
    const notification = new Notification('业绩录入提醒', {
      body: '请及时录入今天的业绩信息。',
      icon: './icon.svg',
      tag: 'performance-daily-reminder'
    });
    notification.onclick = () => { window.focus(); window.openPerformanceEntryFromNotification?.(); notification.close(); };
    return true;
  } catch (err) {
    console.error(err);
    return false;
  }
}
function scheduleBrowserReminderLoop() {
  clearTimeout(browserReminderTimer);
  browserReminderTimer = null;
  if (hasNativeReminder() || !reminderSettings.enabled) return;
  const { hour, minute } = reminderTimeParts();
  const now = new Date();
  const next = new Date(now);
  next.setHours(hour, minute, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  const delay = Math.min(next.getTime() - now.getTime(), 2147483000);
  browserReminderTimer = setTimeout(async () => {
    await showBrowserReminder();
    scheduleBrowserReminderLoop();
  }, delay);
}
function reminderPlatformHint() {
  if (hasNativeReminder()) {
    return 'Android 系统会在应用关闭后继续按时发送任务栏通知；请允许通知权限，并避免系统管家禁止本应用后台提醒。';
  }
  if (document.documentElement.classList.contains('native-windows')) {
    return 'Windows 桌面版在软件窗口保持运行时发送系统通知；关闭软件后不会继续后台提醒。首次测试时请允许 Microsoft Edge 通知权限。';
  }
  if (IN_MINIPROGRAM) return '微信小程序内无法发送本地定时通知；如需按时提醒，请使用 Android 版，或自行设置微信/手机闹钟提醒。';
  return '网页端仅在页面保持打开时尝试提醒；关闭浏览器后的可靠任务栏通知需要使用 Android APK。';
}
function todayStr(d = new Date()) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
function monthStr(d = new Date()) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`; }
function num(n) { return Number(n || 0).toLocaleString('zh-CN', { maximumFractionDigits: 2 }); }
function money(n) { return `¥${Number(n || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`; }
function amountVisibilityMode() {
  const mode = state?.settings?.amountVisibility;
  return ['all', 'own', 'hidden'].includes(mode) ? mode : 'all';
}
function canViewAnyAmount(user = currentUser()) {
  return !!user && (isManager(user) || amountVisibilityMode() !== 'hidden');
}
function canViewAmountForMember(memberId, user = currentUser()) {
  if (!user) return false;
  if (isSuperAdmin(user) || (isUnitAdmin(user) && inManagedScope(memberId, user))) return true;
  const mode = amountVisibilityMode();
  if (mode === 'all') return true;
  if (mode === 'own') return memberId === user.memberId;
  return false;
}
function canViewAggregateAmounts(records = [], user = currentUser()) {
  if (!user) return false;
  if (isSuperAdmin(user)) return true;
  if (isUnitAdmin(user) && (records || []).every(r => inManagedScope(r.memberId, user))) return true;
  const mode = amountVisibilityMode();
  if (mode === 'all') return true;
  if (mode === 'hidden') return false;
  return (records || []).every(r => r.memberId === user.memberId);
}
function hiddenAmountText() { return '金额已隐藏'; }
function amountVisibilityLabel() {
  return { all: '普通用户可查看全部公开金额', own: '普通用户仅查看本人金额', hidden: '普通用户不显示任何金额' }[amountVisibilityMode()];
}
function canonicalTypeName(name) { return String(name || '').trim().toLowerCase().replace(/[\s_-]+/g, '').replace(/[（(].*?[）)]/g, ''); }
function typeById(id) { return state.types.find(t => t.id === id); }
function typePrice(t) { return Number.isFinite(Number(t?.price)) && t?.price !== null && t?.price !== '' ? Math.max(0, Number(t.price)) : null; }
function recordPrice(r) { const p = typePrice(typeById(r.typeId)); return p === null ? null : Number(r.value || 0) * p; }
function totalRecordPrice(records) { return (records || []).reduce((sum, r) => sum + (recordPrice(r) ?? 0), 0); }
function unpricedRecordCount(records) { return (records || []).filter(r => typePrice(typeById(r.typeId)) === null).length; }
function findGlobalTypeByName(name) { const key = canonicalTypeName(name); return (state.types || []).find(t => t.active !== false && isGlobalType(t) && canonicalTypeName(t.name) === key); }
function coreSummaries() { return (state.coreSummaries || []).filter(x => x.active !== false).slice().sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0)); }
function reconcileTypeCollections(types = [], records = [], groups = []) {
  const globalByName = new Map();
  types.filter(isGlobalType).forEach(t => { const key = canonicalTypeName(t.name); if (key && !globalByName.has(key)) globalByName.set(key, t); });
  const remap = new Map();
  types.forEach(t => {
    if (isGlobalType(t)) return;
    const match = globalByName.get(canonicalTypeName(t.name));
    if (match) remap.set(t.id, match.id);
  });
  if (!remap.size) return { types, records, groups };
  const now = new Date().toISOString();
  const nextTypes = types.map(t => remap.has(t.id) ? { ...t, active: false, mergedIntoTypeId: remap.get(t.id), updatedAt: t.updatedAt || now } : t);
  const nextRecords = records.map(r => remap.has(r.typeId) ? { ...r, typeId: remap.get(r.typeId) } : r);
  const nextGroups = groups.map(g => ({ ...g, typeIds: Array.from(new Set((g.typeIds || []).map(id => remap.get(id) || id))).filter(id => nextTypes.some(t => t.id === id)) }));
  return { types: nextTypes, records: nextRecords, groups: nextGroups };
}
function reconcileStateGlobalTypes() {
  const fixed = reconcileTypeCollections(state.types || [], state.records || [], state.coreSummaries || []);
  state.types = fixed.types;
  state.records = fixed.records;
  state.coreSummaries = fixed.groups;
}
function memberById(id) { return state.members.find(m => m.id === id); }
function typeOwnerId(t) { return t?.ownerMemberId || t?.memberId || ''; }
function isGlobalType(t) { return t?.scope === 'global' || typeOwnerId(t) === 'global'; }
function canMemberUseType(type, memberId) { return !!type && (isGlobalType(type) || typeOwnerId(type) === memberId); }
function typesForMember(memberId, includeInactive = false) {
  return (state.types || [])
    .filter(t => (isGlobalType(t) || (!memberId || typeOwnerId(t) === memberId)) && (includeInactive || t.active !== false))
    .sort((a, b) => (isGlobalType(a) === isGlobalType(b) ? 0 : isGlobalType(a) ? -1 : 1) || Number(a.sortOrder || 0) - Number(b.sortOrder || 0));
}
function visibleTypes(user = currentUser()) {
  if (!user) return [];
  if (isUnitAdmin(user)) { const ids = new Set(managedMembers(user).map(m => m.id)); return (state.types || []).filter(t => t.active !== false && (isGlobalType(t) || ids.has(typeOwnerId(t)))).slice().sort((a, b) => (isGlobalType(a) === isGlobalType(b) ? 0 : isGlobalType(a) ? -1 : 1) || Number(a.sortOrder || 0) - Number(b.sortOrder || 0)); }
  if (isAdmin(user)) return (state.types || []).filter(t => t.active !== false).slice().sort((a, b) => (isGlobalType(a) === isGlobalType(b) ? 0 : isGlobalType(a) ? -1 : 1) || Number(a.sortOrder || 0) - Number(b.sortOrder || 0));
  return typesForMember(user.memberId);
}
function typeOwnerName(t) {
  if (isGlobalType(t)) return '管理员公共类型';
  const m = memberById(typeOwnerId(t));
  return m?.name || '未关联成员';
}
function typesForOwnerCount(types, memberId) {
  return (types || []).filter(t => (memberId === 'global' ? isGlobalType(t) : (t.ownerMemberId || t.memberId || '') === memberId)).length;
}
// ===== v31.14 业绩类型池：每位用户从全部业绩类型中挑选自己的常用类型 =====
function typePoolEntry(memberId, source = state) {
  const e = ((source && source.typePools) || {})[memberId];
  return e && Array.isArray(e.ids) ? e : null;
}
function resolveMergedType(id) {
  let t = typeById(id), guard = 0;
  while (t && t.mergedIntoTypeId && guard++ < 6) t = typeById(t.mergedIntoTypeId) || t;
  return t;
}
function typePoolTypes(memberId) {
  const entry = typePoolEntry(memberId);
  if (!entry) return [];
  const seen = new Set(), out = [];
  entry.ids.forEach(id => {
    const t = resolveMergedType(id);
    if (t && t.active !== false && canMemberUseType(t, memberId) && !seen.has(t.id)) { seen.add(t.id); out.push(t); }
  });
  return out;
}
function applyTypePool(list, memberId) {
  const ids = new Set(typePoolTypes(memberId).map(t => t.id));
  return ids.size ? list.filter(t => ids.has(t.id)) : list;
}
function setTypePool(memberId, ids) {
  if (!memberId) return;
  state.typePools = { ...(state.typePools || {}), [memberId]: { ids: Array.from(new Set((ids || []).filter(Boolean))), updatedAt: new Date().toISOString() } };
}
function addToTypePoolIfConfigured(memberId, typeId) {
  const current = typePoolTypes(memberId).map(t => t.id);
  if (!current.length || current.includes(typeId)) return;
  setTypePool(memberId, [...current, typeId]);
}
function typePoolHintText(memberId) {
  const n = typePoolTypes(memberId).length;
  const own = memberId === currentUser()?.memberId;
  return n ? `已按${own ? '“我的业绩类型池”' : '该成员的业绩类型池'}筛选，共 ${n} 项` : `${own ? '尚未设置“我的业绩类型池”' : '该成员尚未设置业绩类型池'}，当前显示全部可用类型`;
}
function safeHtml(s) { return String(s ?? '').replace(/[&<>'"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c])); }
function normalizeUsername(v) { return String(v || '').trim().toLowerCase(); }
function nowLocalText() { return new Date().toLocaleString('zh-CN', { hour12: false }); }
function formatDateTime(v) {
  if (!v) return '';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  return d.toLocaleString('zh-CN', { hour12: false });
}
function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(() => el.classList.remove('show'), 2300);
}
function loadSyncMeta() {
  try {
    return { pending: false, status: 'idle', lastSyncedAt: '', lastError: '', ...(JSON.parse(localStorage.getItem(SYNC_META_KEY)) || {}) };
  } catch {
    return { pending: false, status: 'idle', lastSyncedAt: '', lastError: '' };
  }
}
function saveSyncMeta(patch = {}) {
  syncMeta = { ...syncMeta, ...patch };
  localStorage.setItem(SYNC_META_KEY, JSON.stringify(syncMeta));
  updateSyncStatusDom();
}
function markSyncPending() {
  saveSyncMeta({ pending: true, status: navigator.onLine === false ? 'offline' : 'pending', lastError: '' });
}
function scheduleAutoSync(delay = 1800) {
  clearTimeout(syncTimer);
  if (!currentUser() || !cloudReady()) return;
  syncTimer = setTimeout(() => pushToYunduan(false), delay);
}
function saveLocal(markDirty = true) {
  if (markDirty) localRev++;
  state.updatedAt = new Date().toISOString();
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  if (markDirty && currentUser()) {
    markSyncPending();
    scheduleAutoSync();
  }
}
function syncStatusText() {
  if (!currentUser()) return '';
  if (syncMeta.status === 'syncing') return '同步中…';
  if (navigator.onLine === false || syncMeta.status === 'offline') return syncMeta.pending ? '离线 · 有待上传数据' : '离线模式';
  if (syncMeta.status === 'error') return `同步失败${syncMeta.lastError ? ' · ' + syncMeta.lastError : ''}`;
  if (syncMeta.pending) return '有数据等待同步';
  if (syncMeta.lastSyncedAt) return `已同步 · ${formatDateTime(syncMeta.lastSyncedAt)}`;
  return '尚未同步';
}
function syncStatusPanelTpl() {
  return `<section class="card sync-status-card"><div class="section-title"><h2>自动同步状态</h2><span id="syncStatusPill" class="pill ${syncMeta.status === 'error' ? 'danger-pill' : syncMeta.pending ? 'warning-pill' : 'success-pill'}">${safeHtml(syncStatusText())}</span></div><p class="muted">新增或删除业绩后会自动安全同步；应用打开、重新联网及每隔 90 秒会检查云端更新。</p><div class="row wrap"><button id="pullBtnStatus" class="ghost">立即拉取</button><button id="pushBtnStatus" class="soft">立即安全同步</button></div></section>`;
}
function updateSyncStatusDom() {
  const el = document.getElementById('syncStatusPill');
  if (!el) return;
  el.textContent = syncStatusText();
  el.className = `pill ${syncMeta.status === 'error' ? 'danger-pill' : syncMeta.pending ? 'warning-pill' : 'success-pill'}`;
  const top = document.getElementById('syncBtn');
  if (top && currentUser()) top.textContent = syncButtonText();
}
function loadLocal() {
  try {
    const v3 = localStorage.getItem(STORAGE_KEY);
    if (v3) return normalizeData(JSON.parse(v3));
    for (const key of OLD_STORAGE_KEYS) {
      const old = localStorage.getItem(key);
      if (old) return normalizeData(JSON.parse(old));
    }
    return defaultData();
  } catch {
    return defaultData();
  }
}
function saveConfig() { localStorage.setItem(CONFIG_KEY, JSON.stringify(config)); }
function normalizeCloudConfig(value = {}) {
  const next = { companyName:'', owner:'', repo:'', branch:'master', path:'data/performance-v14', token:'', locked:false, ...(value || {}) };
  if (/\.json$/i.test(String(next.path || ''))) next.path = String(next.path).replace(/\.json$/i, '') + '-split';
  next.locked = next.locked === true;
  return next;
}
function completeCloudConfig(value = {}) {
  const v = normalizeCloudConfig(value);
  return !!(v.owner && v.repo && v.branch && v.path && v.token);
}
function packageCloudConfigReady() { return completeCloudConfig(PACKAGE_CLOUD_CONFIG); }
function packageCloudConfigLocked() { return packageCloudConfigReady() && PACKAGE_CLOUD_CONFIG.locked === true; }
function loadConfig() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(CONFIG_KEY)) || {}; } catch {}
  const packaged = normalizeCloudConfig(PACKAGE_CLOUD_CONFIG);
  if (packageCloudConfigLocked()) return packaged;
  if (completeCloudConfig(saved)) return normalizeCloudConfig(saved);
  if (packageCloudConfigReady()) return packaged;
  return normalizeCloudConfig(saved);
}
function loadSession() {
  try { return JSON.parse(localStorage.getItem(SESSION_KEY)) || {}; }
  catch { return {}; }
}
function saveSession(user, remoteSession = null) {
  const sameUser = session?.userId === user.id;
  session = {
    userId: user.id,
    username: user.username,
    loginAt: sameUser && session.loginAt ? session.loginAt : new Date().toISOString(),
    deviceId: remoteSession?.deviceId || (sameUser && session.deviceId) || getDeviceId(),
    accountSessionToken: remoteSession?.sessionToken || (sameUser && session.accountSessionToken) || '',
    accountSessionHeartbeatAt: remoteSession?.heartbeatAt || (sameUser && session.accountSessionHeartbeatAt) || '',
    accountSessionExpiresAt: remoteSession?.expiresAt || (sameUser && session.accountSessionExpiresAt) || ''
  };
  localStorage.setItem(SESSION_KEY, JSON.stringify(session));
}
function clearSession() {
  session = {};
  localStorage.removeItem(SESSION_KEY);
}
function currentUser() {
  if (!session.userId) return null;
  const user = (state.users || []).find(u => u.id === session.userId && u.active !== false);
  return user || null;
}
function isAdmin(user = currentUser()) { return !!user && user.role === 'admin'; }
// ===================== v31.17 单位管理 =====================
// 一级管理员(role=admin，总管理员) > 二级管理员(role=unit_admin，单位管理员) > 普通用户(role=user)
const UNIT_NONE = '__none__';
function normalizeUnitCode(v) { return String(v ?? '').trim().replace(/\s+/g, '').toUpperCase(); }
function validUnitCode(code) { return /^[A-Z0-9_-]{1,20}$/.test(String(code || '')); }
function isSuperAdmin(user = currentUser()) { return !!user && user.role === 'admin'; }
function isUnitAdmin(user = currentUser()) { return !!user && user.role === 'unit_admin' && !!normalizeUnitCode(user.unitCode); }
function isManager(user = currentUser()) { return isSuperAdmin(user) || isUnitAdmin(user); }
function roleLabel(role) { return role === 'admin' ? '一级管理员' : role === 'unit_admin' ? '二级管理员' : '普通用户'; }
function activeUnits() { return (state.units || []).filter(u => !u.deletedAt).slice().sort((a, b) => String(a.code).localeCompare(String(b.code), 'zh-CN')); }
function unitByCode(code) { const c = normalizeUnitCode(code); return c ? (state.units || []).find(u => u.code === c && !u.deletedAt) || null : null; }
function unitLabel(code) {
  const c = normalizeUnitCode(code);
  if (!c) return '未分配单位';
  const u = unitByCode(c);
  return u && u.name ? `${c} ${u.name}` : c;
}
function memberUnitCode(memberId) {
  const u = (state.users || []).find(x => x.memberId === memberId);
  if (u) return normalizeUnitCode(u.unitCode);
  const m = (state.members || []).find(x => x.id === memberId);
  return normalizeUnitCode(m?.unitCode);
}
function managedMembers(user = currentUser()) {
  if (!user) return [];
  if (isSuperAdmin(user)) return state.members || [];
  if (isUnitAdmin(user)) { const code = normalizeUnitCode(user.unitCode); return (state.members || []).filter(m => memberUnitCode(m.id) === code); }
  return (state.members || []).filter(m => m.id === user.memberId);
}
function inManagedScope(memberId, user = currentUser()) { return managedMembers(user).some(m => m.id === memberId); }
function currentUnitFilter() {
  const user = currentUser();
  if (isUnitAdmin(user)) return normalizeUnitCode(user.unitCode);
  if (!isSuperAdmin(user)) return 'all';
  const f = window.__unitFilter || 'all';
  return f === 'all' || f === UNIT_NONE || unitByCode(f) ? f : 'all';
}
function reportMembers(user = currentUser()) {
  let list = managedMembers(user);
  if (isSuperAdmin(user)) {
    const f = currentUnitFilter();
    if (f !== 'all') list = list.filter(m => (f === UNIT_NONE ? !memberUnitCode(m.id) : memberUnitCode(m.id) === f));
  }
  return list;
}
function defaultRecordMemberId(user = currentUser()) {
  const list = managedMembers(user);
  return list.some(m => m.id === user?.memberId) ? user.memberId : (list[0]?.id || user?.memberId || '');
}
function canManageUser(target, user = currentUser()) {
  if (!user || !target) return false;
  if (isSuperAdmin(user)) return true;
  return isUnitAdmin(user) && target.id !== user.id && target.role === 'user' && normalizeUnitCode(target.unitCode) === normalizeUnitCode(user.unitCode);
}
function unitFilterOptionsHtml(value) {
  const users = state.users || [];
  const noneCount = users.filter(u => !normalizeUnitCode(u.unitCode) && u.role !== 'admin').length;
  return `<option value="all" ${value === 'all' ? 'selected' : ''}>全部单位</option>${activeUnits().map(u => `<option value="${safeHtml(u.code)}" ${value === u.code ? 'selected' : ''}>${safeHtml(unitLabel(u.code))}</option>`).join('')}${noneCount || value === UNIT_NONE ? `<option value="${UNIT_NONE}" ${value === UNIT_NONE ? 'selected' : ''}>未分配单位</option>` : ''}`;
}
function unitFilterSelectTpl(id) {
  return `<select id="${id}" class="compact-select" data-unit-filter>${unitFilterOptionsHtml(currentUnitFilter())}</select>`;
}
function unitAssignOptionsHtml(value) {
  const cur = normalizeUnitCode(value);
  const list = activeUnits();
  const extra = cur && !list.some(u => u.code === cur) ? `<option value="${safeHtml(cur)}" selected>${safeHtml(cur)}（未登记）</option>` : '';
  return `<option value="" ${cur ? '' : 'selected'}>未分配单位</option>${extra}${list.map(u => `<option value="${safeHtml(u.code)}" ${cur === u.code ? 'selected' : ''}>${safeHtml(unitLabel(u.code))}</option>`).join('')}`;
}
function setUserUnit(u, code) {
  const now = new Date().toISOString();
  u.unitCode = normalizeUnitCode(code); u.updatedAt = now;
  const m = (state.members || []).find(x => x.id === u.memberId);
  if (m) { m.unitCode = u.unitCode; m.updatedAt = now; }
}
function coreScopeRecords() {
  // 核心汇总：一级管理员按单位筛选；二级管理员和已分配单位的用户只看本单位；未分配单位的老用户保持原来的全公司范围
  const user = currentUser();
  const all = validRecords(state.records);
  if (!user) return [];
  if (isSuperAdmin(user)) { const f = currentUnitFilter(); return f === 'all' ? all : all.filter(r => (f === UNIT_NONE ? !memberUnitCode(r.memberId) : memberUnitCode(r.memberId) === f)); }
  const code = normalizeUnitCode(user.unitCode);
  return code ? all.filter(r => memberUnitCode(r.memberId) === code) : all;
}
function requireAuth(message = '请先登录') {
  if (currentUser()) return true;
  page = 'auth';
  render();
  showToast(message);
  return false;
}
function sha256Hex(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  const k = [
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
  ];
  let h = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
  const bitLen = bytes.length * 8;
  const withOne = bytes.length + 1;
  const zeroPad = (64 - ((withOne + 8) % 64)) % 64;
  const msg = new Uint8Array(withOne + zeroPad + 8);
  msg.set(bytes);
  msg[bytes.length] = 0x80;
  const view = new DataView(msg.buffer);
  view.setUint32(msg.length - 8, Math.floor(bitLen / 0x100000000));
  view.setUint32(msg.length - 4, bitLen >>> 0);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  const w = new Uint32Array(64);
  for (let i = 0; i < msg.length; i += 64) {
    for (let j = 0; j < 16; j++) w[j] = view.getUint32(i + j * 4);
    for (let j = 16; j < 64; j++) {
      const s0 = rotr(w[j - 15], 7) ^ rotr(w[j - 15], 18) ^ (w[j - 15] >>> 3);
      const s1 = rotr(w[j - 2], 17) ^ rotr(w[j - 2], 19) ^ (w[j - 2] >>> 10);
      w[j] = (w[j - 16] + s0 + w[j - 7] + s1) >>> 0;
    }
    let [a,b,c,d,e,f,g,hh] = h;
    for (let j = 0; j < 64; j++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + s1 + ch + k[j] + w[j]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + temp1) >>> 0; d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h = h.map((x, j) => (x + [a,b,c,d,e,f,g,hh][j]) >>> 0);
  }
  return h.map(x => x.toString(16).padStart(8, '0')).join('');
}
async function hashPassword(password) {
  const text = String(password || '');
  if (window.crypto?.subtle) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
  }
  return sha256Hex(text);
}
function ensureUserMember(user) {
  if (!user) return '';
  if (!user.memberId) user.memberId = `member_${user.id}`;
  if (!state.members.some(m => m.id === user.memberId)) {
    state.members.push({
      id: user.memberId,
      name: user.displayName || user.username || '未命名用户',
      role: user.role === 'admin' ? '管理员' : user.role === 'unit_admin' ? '单位管理员' : '成员',
      unitCode: normalizeUnitCode(user.unitCode),
      active: true,
      createdAt: new Date().toISOString()
    });
  }
  return user.memberId;
}
function firstMemberId() { return state.members[0]?.id || ensureDefaultMember(); }
function ensureDefaultMember() {
  const id = uid();
  state.members = [{ id, name: '成员', role: '', active: true, createdAt: new Date().toISOString() }, ...(state.members || [])];
  saveLocal();
  return id;
}
function canAccessRecord(r, user = currentUser()) {
  if (!user) return false;
  return isSuperAdmin(user) || r.memberId === user.memberId || (isUnitAdmin(user) && inManagedScope(r.memberId, user));
}
function accessibleRecords(records = state.records, user = currentUser()) {
  records = validRecords(records);
  if (!user) return [];
  if (isSuperAdmin(user)) return records;
  if (isUnitAdmin(user)) { const ids = new Set(managedMembers(user).map(m => m.id)); return records.filter(r => ids.has(r.memberId)); }
  return records.filter(r => r.memberId === user.memberId);
}
function currentMemberFilter() {
  const user = currentUser();
  if (!user) return 'none';
  if (!isManager(user)) return user.memberId;
  const f = window.__memberFilter || 'all';
  if (f !== 'all' && !reportMembers(user).some(m => m.id === f)) return 'all';
  return f;
}
function filterByMember(records, memberId = currentMemberFilter()) {
  const recs = accessibleRecords(records);
  if (isManager() && (!memberId || memberId === 'all')) {
    if (isSuperAdmin() && currentUnitFilter() === 'all') return recs;
    const ids = new Set(reportMembers().map(m => m.id));
    return recs.filter(r => ids.has(r.memberId));
  }
  return recs.filter(r => r.memberId === memberId);
}
function dateRecords(date, memberId = currentMemberFilter()) {
  return filterByMember(state.records.filter(r => r.date === date), memberId);
}
function monthRecords(month, memberId = currentMemberFilter()) {
  return filterByMember(state.records.filter(r => r.date && r.date.startsWith(month)), memberId);
}
function typeSummary(records) {
  const map = new Map();
  records.forEach(r => {
    const t = typeById(r.typeId) || { id: r.typeId, name: '已删除类型', unit: '', price: null, color: '#98A2B3' };
    if (!map.has(t.id)) map.set(t.id, { type: t, value: 0, count: 0, totalPrice: 0, unpricedCount: 0 });
    const item = map.get(t.id);
    const p = typePrice(t);
    item.value += Number(r.value || 0);
    item.count += 1;
    if (p === null) item.unpricedCount += 1;
    else item.totalPrice += Number(r.value || 0) * p;
  });
  return Array.from(map.values()).sort((a, b) => b.totalPrice - a.totalPrice || b.value - a.value || b.count - a.count);
}
function memberSummary(records) {
  const map = new Map();
  records.forEach(r => {
    const m = memberById(r.memberId) || { id: r.memberId, name: '未分配成员', role: '' };
    if (!map.has(m.id)) map.set(m.id, { member: m, count: 0, typeCount: new Set(), totalPrice: 0, unpricedCount: 0 });
    const item = map.get(m.id);
    item.count += 1;
    item.typeCount.add(r.typeId);
    const price = recordPrice(r);
    if (price === null) item.unpricedCount += 1;
    else item.totalPrice += price;
  });
  return Array.from(map.values()).map(x => ({ ...x, typeCount: x.typeCount.size })).sort((a, b) => b.totalPrice - a.totalPrice || b.count - a.count);
}
function memberTypeSummary(records) {
  const map = new Map();
  records.forEach(r => {
    const t = typeById(r.typeId) || { id: r.typeId, name: '已删除类型', unit: '', price: null, color: '#98A2B3' };
    const m = memberById(r.memberId) || { id: r.memberId, name: '未分配成员', role: '' };
    const key = `${m.id || r.memberId || 'unknown'}::${t.id || r.typeId || 'unknown'}`;
    if (!map.has(key)) map.set(key, { member: m, type: t, value: 0, count: 0, totalPrice: 0, unpricedCount: 0 });
    const item = map.get(key);
    const value = Number(r.value || 0);
    const price = typePrice(t);
    item.value += value;
    item.count += 1;
    if (price === null) item.unpricedCount += 1;
    else item.totalPrice += value * price;
  });
  return Array.from(map.values()).sort((a, b) => {
    const memberOrder = String(a.member.name || '').localeCompare(String(b.member.name || ''), 'zh-CN');
    if (memberOrder) return memberOrder;
    return b.totalPrice - a.totalPrice || b.value - a.value || String(a.type.name || '').localeCompare(String(b.type.name || ''), 'zh-CN');
  });
}
function daysInMonth(month) {
  const [y, m] = month.split('-').map(Number);
  return new Date(y, m, 0).getDate();
}
function formatValue(value, unit) {
  return `${num(value)}${unit ? ' ' + safeHtml(unit) : ''}`;
}
function priceLabel(t, user = currentUser()) {
  if (!canViewAnyAmount(user)) return hiddenAmountText();
  const p = typePrice(t);
  return p === null ? '待管理员定价' : `${money(p)} / ${safeHtml(t.unit || '单位')}`;
}
function pricingHint(records) {
  if (!canViewAggregateAmounts(records)) return '<span class="pill">金额信息未公开</span>';
  const count = unpricedRecordCount(records);
  return count ? `<span class="pill warning-pill">${count} 笔待定价</span>` : '<span class="pill success-pill">已全部定价</span>';
}
function memberPricingBreakdown(records, periodText = '合计') {
  const members = memberSummary(records);
  if (!members.length) return '<div class="empty">暂无成员业绩数据</div>';
  const card = x => {
    const own = records.filter(r => r.memberId === x.member.id);
    const types = typeSummary(own);
    const showAmt = canViewAmountForMember(x.member.id);
    return `<article class="pricing-member-card">
      <div class="pricing-member-head"><div><strong>${safeHtml(x.member.name)}</strong>${isSuperAdmin() ? ` <span class="pill mini unit-pill">${safeHtml(unitLabel(memberUnitCode(x.member.id)))}</span>` : ''}<div class="muted">${safeHtml(x.member.role || '未设置岗位')} · ${x.count} 笔 · ${x.typeCount} 类</div></div><div class="price-total"><span>${periodText}总价</span><b>${showAmt ? money(x.totalPrice) : hiddenAmountText()}</b>${showAmt && x.unpricedCount ? `<small>${x.unpricedCount} 笔待定价</small>` : ''}</div></div>
      <div class="pricing-type-grid">${types.map(t => `<div class="pricing-type-row"><div><span class="dot" style="background:${t.type.color}"></span><strong>${safeHtml(t.type.name)}</strong><div class="item-sub">${formatValue(t.value, t.type.unit)}${showAmt ? ` · 单价 ${priceLabel(t.type)}` : ''}</div></div><div class="amount">${showAmt ? (typePrice(t.type) === null ? '待定价' : money(t.totalPrice)) : hiddenAmountText()}</div></div>`).join('')}</div>
    </article>`;
  };
  if (isSuperAdmin() && currentUnitFilter() === 'all' && (activeUnits().length || members.some(x => !memberUnitCode(x.member.id)))) {
    const groups = new Map();
    members.forEach(x => { const c = memberUnitCode(x.member.id); if (!groups.has(c)) groups.set(c, []); groups.get(c).push(x); });
    const order = [...activeUnits().map(u => u.code), ''];
    const keys = [...groups.keys()].sort((a, b) => (order.indexOf(a) < 0 ? 999 : order.indexOf(a)) - (order.indexOf(b) < 0 ? 999 : order.indexOf(b)));
    return `<div class="pricing-member-list">${keys.map(k => {
      const list = groups.get(k);
      const total = list.reduce((a, x) => a + x.totalPrice, 0);
      return `<div class="unit-group-title"><strong>${safeHtml(unitLabel(k))}</strong><span>${list.length} 人 · ${list.reduce((a, x) => a + x.count, 0)} 笔 · 小计 ${money(total)}</span></div>${list.map(card).join('')}`;
    }).join('')}</div>`;
  }
  return `<div class="pricing-member-list">${members.map(card).join('')}</div>`;
}
function unitSummaryTpl(records, periodText = '合计') {
  const memberTotals = new Map();
  managedMembers().filter(m => !(state.users || []).some(u => u.memberId === m.id && u.role === 'admin')).forEach(m => { const c = memberUnitCode(m.id); if (!memberTotals.has(c)) memberTotals.set(c, new Set()); memberTotals.get(c).add(m.id); });
  const codes = new Set([...activeUnits().map(u => u.code), ...memberTotals.keys(), ...records.map(r => memberUnitCode(r.memberId))]);
  const order = [...activeUnits().map(u => u.code), ''];
  const rows = [...codes].sort((a, b) => (order.indexOf(a) < 0 ? 999 : order.indexOf(a)) - (order.indexOf(b) < 0 ? 999 : order.indexOf(b))).map(code => {
    const recs = records.filter(r => memberUnitCode(r.memberId) === code);
    return { code, recs, memberTotal: (memberTotals.get(code) || new Set()).size, memberCount: new Set(recs.map(r => r.memberId)).size, types: typeSummary(recs) };
  }).filter(x => x.recs.length || x.memberTotal || x.code);
  if (!rows.length) return '<div class="empty">暂无单位业绩数据</div>';
  const showAll = canViewAggregateAmounts(records);
  return `<div class="unit-total-bar"><div><span>全部单位合计</span><b>${showAll ? money(totalRecordPrice(records)) : `${records.length} 笔`}</b></div><div><span>参与单位</span><b>${rows.filter(x => x.recs.length).length} / ${rows.length}</b></div><div><span>上报笔数</span><b>${records.length}</b></div></div>
  <div class="unit-summary-list">${rows.map(x => {
    const show = canViewAggregateAmounts(x.recs);
    const unpriced = unpricedRecordCount(x.recs);
    return `<article class="unit-card">
      <div class="unit-card-head"><div><strong>${safeHtml(unitLabel(x.code))}</strong><div class="muted">${x.memberCount} 人上报 / 共 ${x.memberTotal} 人 · ${x.recs.length} 笔 · ${x.types.length} 类</div></div><div class="price-total"><span>${periodText}总价</span><b>${show ? money(totalRecordPrice(x.recs)) : hiddenAmountText()}</b>${show && unpriced ? `<small>${unpriced} 笔待定价</small>` : ''}</div></div>
      ${x.types.length ? `<div class="core-type-chips">${x.types.map(t => `<span class="pill"><span class="dot" style="background:${t.type.color}"></span>${safeHtml(t.type.name)} ${formatValue(t.value, t.type.unit)}</span>`).join('')}</div>` : '<div class="empty compact-empty">暂无业绩</div>'}
      <div class="row wrap"><button type="button" class="ghost small" data-unit-focus="${safeHtml(x.code || UNIT_NONE)}">只看此单位</button></div>
    </article>`;
  }).join('')}</div>`;
}
function coreSummaryTpl(date = todayStr()) {
  const groups = coreSummaries();
  if (!groups.length) return `<div class="empty">管理员尚未配置业绩核心汇总大类</div>`;
  return `<div class="core-summary-list">${groups.map(group => {
    const ids = new Set(group.typeIds || []);
    const records = coreScopeRecords().filter(r => r.date === date && ids.has(r.typeId));
    const mergedItems = memberTypeSummary(records);
    const typeItems = typeSummary(records);
    const showAggregateAmount = canViewAggregateAmounts(records);
    return `<article class="core-summary-card">
      <div class="core-summary-head"><div><h3>${safeHtml(group.name)}</h3><div class="muted">包含 ${(group.typeIds || []).length} 个业绩类型 · ${safeHtml(date)} 共 ${records.length} 笔，合并为 ${mergedItems.length} 项</div></div><div class="price-total"><span>${safeHtml(date)} ${showAggregateAmount ? '总价' : '汇总'}</span><b>${showAggregateAmount ? money(totalRecordPrice(records)) : hiddenAmountText()}</b>${showAggregateAmount && unpricedRecordCount(records) ? `<small>${unpricedRecordCount(records)} 笔待定价</small>` : ''}</div></div>
      ${typeItems.length ? `<div class="core-type-chips">${typeItems.map(x => `<span class="pill"><span class="dot" style="background:${x.type.color}"></span>${safeHtml(x.type.name)} ${formatValue(x.value, x.type.unit)}${showAggregateAmount ? ` · ${typePrice(x.type) === null ? '待定价' : money(x.totalPrice)}` : ''}</span>`).join('')}</div>` : '<div class="empty compact-empty">所选日期暂无符合条件的业绩</div>'}
      ${mergedItems.length ? `<div class="core-record-list">${mergedItems.map(x => { const showRowAmount = canViewAmountForMember(x.member.id); return `<div class="core-record-row core-merged-row"><div><span class="dot" style="background:${x.type.color}"></span><strong>${safeHtml(x.type.name)}</strong><span class="pill mini">${safeHtml(x.member.name)}</span><div class="item-sub">${formatValue(x.value, x.type.unit)}</div></div><div class="amount">${showRowAmount ? (typePrice(x.type) === null ? '待定价' : money(x.totalPrice)) : hiddenAmountText()}</div></div>`; }).join('')}</div>` : ''}
    </article>`;
  }).join('')}</div>`;
}
function syncButtonText() { return syncMeta.status === 'syncing' ? '正在\n同步' : syncMeta.pending ? '有待\n同步' : '立即\n同步'; }
function renderHeader() {
  const user = currentUser();
  const eyebrow = document.querySelector('.eyebrow');
  const title = document.querySelector('.topbar h1');
  const syncBtn = document.getElementById('syncBtn');
  if (!eyebrow || !title || !syncBtn) return;
  const quickBtn=document.getElementById('quickHeaderBtn');
  const quickBack=document.getElementById('quickHeaderBackBtn');
  if(quickBtn)quickBtn.style.display=user && page!=='quicktools'?'':'none';
  if(quickBack)quickBack.style.display=user && page==='quicktools'?'':'none';
  const favBtn=document.getElementById('favHeaderBtn');
  if(favBtn)favBtn.style.display=user?'':'none';
  if(!user)closeFavoritePanel();
  const mgrBtn=document.getElementById('managerHeaderBtn');
  const backBtn=document.getElementById('managerBackBtn');
  if(mgrBtn)mgrBtn.style.display=user && page!=='manager' && page!=='quicktools'?'':'none';
  if(backBtn)backBtn.style.display=user && page==='manager'?'':'none';
  title.textContent = '业绩助手';
  if (!user) {
    eyebrow.textContent = '账号登录 · 权限隔离版';
    syncBtn.style.display = 'none';
    return;
  }
  const roleText = isSuperAdmin(user) ? '一级管理员' : isUnitAdmin(user) ? `二级管理员 · ${normalizeUnitCode(user.unitCode)}` : (normalizeUnitCode(user.unitCode) ? `个人账号 · ${normalizeUnitCode(user.unitCode)}` : '个人账号');
  eyebrow.textContent = `${safeHtml(user.displayName || user.username)} · ${roleText}`;
  syncBtn.textContent = syncButtonText();
  syncBtn.style.display = '';
}
function render() {
  const user = currentUser();
  document.body.classList.toggle('auth-mode', !user);
  const tabbar = document.querySelector('.tabbar');
  if (tabbar) tabbar.style.display = user && !['manager','quicktools'].includes(page) ? 'grid' : 'none';
  renderHeader();
  if(document.getElementById('recordForm')) snapshotRecordDraft();
  const view = document.getElementById('view');
  if (!user) {
    view.innerHTML = authTpl();
    bindAuthPage();
    return;
  }
  if (page === 'auth') page = 'home';
  document.querySelectorAll('.tabbar button').forEach(b => b.classList.toggle('active', b.dataset.page === page));
  if (page === 'home') view.innerHTML = homeTpl();
  if (page === 'add') view.innerHTML = addTpl();
  if (page === 'day') view.innerHTML = dayTpl();
  if (page === 'month') view.innerHTML = monthTpl();
  if (page === 'settings') view.innerHTML = settingsTpl();
  if (page === 'quicktools') view.innerHTML = quickToolTpl();
  if (page === 'manager') {
    if(!isAdmin() && (managerUnlockedFor!==user.id || managerUnlockedHash!==managerConfig().accessCodeHash)) {page='settings';view.innerHTML=settingsTpl();showToast('请先验证管家口令');}
    else view.innerHTML=managerTpl();
  }
  bindPage();
  if(page==='quicktools') bindQuickToolPage();
}
function memberFilterTpl(id = 'memberFilter', includeAll = true, value = currentMemberFilter()) {
  if (!isManager()) return `<span class="pill">我的数据</span>`;
  const unitPart = isSuperAdmin() ? unitFilterSelectTpl(`${id}Unit`) : `<span class="pill unit-pill">${safeHtml(unitLabel(currentUser().unitCode))}</span>`;
  const members = reportMembers();
  return `<span class="filter-pair">${unitPart}<select id="${id}" class="compact-select">
    ${includeAll ? `<option value="all" ${value === 'all' ? 'selected' : ''}>${isSuperAdmin() && currentUnitFilter() !== 'all' ? '本单位全部成员' : '全部成员'}</option>` : ''}
    ${members.map(m => `<option value="${m.id}" ${value === m.id ? 'selected' : ''}>${safeHtml(m.name)}</option>`).join('')}
  </select></span>`;
}
function typeSelectOptions(selected = '', memberId = '', includePlaceholder = false, usePool = false) {
  const user = currentUser();
  let list = isManager(user) && !memberId ? visibleTypes(user) : typesForMember(memberId || user?.memberId || '');
  if (usePool) list = applyTypePool(list, memberId || user?.memberId || '');
  if (!list.length) return '<option value="" disabled selected>请先新增该成员的业绩类型</option>';
  const placeholder = includePlaceholder ? `<option value="" disabled ${selected ? '' : 'selected'}>请选择业绩类型</option>` : '';
  return placeholder + list.map(t => `<option value="${t.id}" ${selected === t.id ? 'selected' : ''}>${safeHtml(t.name)}（${safeHtml(t.unit)}）</option>`).join('');
}
function cloudReady() { return completeCloudConfig(config); }
function cloudStatusTpl() {
  const ready = cloudReady();
  const company = config.companyName || PACKAGE_CLOUD_CONFIG.companyName || '当前单位';
  return `<section class="card cloud-status-card">
    <div class="section-title"><h2>统一云端数据</h2><span class="pill ${ready ? 'success-pill' : 'warning-pill'}">${ready ? '管理员已配置' : '尚未配置'}</span></div>
    <p class="muted">${ready ? `${safeHtml(company)} 已统一使用管理员设置的一个总数据目录。登录后系统会自动按账号读取对应人员数据，无需个人导入或填写存储位置。` : '普通用户无需导入云端配置。请管理员使用初始管理员账号登录后，在“我的”页面一次性设置全公司的总数据目录。'}</p>
  </section>`;
}
function authTpl() {
  const ready = cloudReady();
  return `<section class="card hero auth-hero">
    <div class="auth-logo">业绩助手</div>
    <h2>${ready ? '直接登录使用' : '等待管理员完成统一配置'}</h2>
    <p>${ready ? '软件已使用管理员统一设置的云端数据位置，并启用单账号单设备在线保护；登录后会自动拉取最新数据。' : '登录页已取消云端配置导入。管理员可使用初始账号进入设置；普通用户请联系管理员完成统一配置。'}</p>
  </section>
  ${cloudStatusTpl()}
  <section class="auth-grid ${ready ? '' : 'bootstrap-auth'}">
    <form id="loginForm" class="card">
      <div class="section-title"><h2>账号登录</h2><span class="pill">${ready ? '云端校验' : '管理员初始化'}</span></div>
      <div class="field"><label>账号</label><input name="username" autocomplete="username" placeholder="请输入账号" required></div>
      <div class="field"><label>密码</label><input name="password" type="password" autocomplete="current-password" placeholder="请输入密码" required></div>
      <button class="primary full" type="submit">${ready ? '登录' : '管理员登录并配置'}</button>
      ${ready ? '' : '<div class="field-hint">云端未配置时仅允许初始管理员账号进入设置页面。</div>'}
    </form>
    <form id="registerForm" class="card">
      <div class="section-title"><h2>注册个人账号</h2><span class="pill">最新校验码</span></div>
      <div class="field"><label>姓名</label><input name="displayName" placeholder="例如：张三" required ${ready ? '' : 'disabled'}></div>
      <div class="field"><label>登录账号</label><input name="username" autocomplete="username" placeholder="建议使用姓名拼音或工号" required ${ready ? '' : 'disabled'}></div>
      <div class="field"><label>密码</label><input name="password" type="password" autocomplete="new-password" minlength="4" placeholder="至少 4 位" required ${ready ? '' : 'disabled'}></div>
      <div class="field"><label>确认密码</label><input name="confirmPassword" type="password" autocomplete="new-password" minlength="4" required ${ready ? '' : 'disabled'}></div>
      <div class="field"><label>单位编号</label><input name="unitCode" maxlength="20" autocapitalize="characters" placeholder="请输入所属单位编号（向总管理员索取）" required ${ready ? '' : 'disabled'}></div>
      <div class="field"><label>注册校验码</label><input name="registrationCode" placeholder="请输入管理员提供的最新校验码" required ${ready ? '' : 'disabled'}></div>
      <button class="soft full" type="submit" ${ready ? '' : 'disabled'}>注册并登录</button>
    </form>
  </section>`;
}

function moduleView(pageName) {
  return String((window.__moduleViews || {})[pageName] || (window.__moduleDefaults || {})[pageName] || '');
}
function moduleHubTpl(pageName, title, modules) {
  const available=(Array.isArray(modules)?modules:[]).filter(m=>m&&m.id);
  let active=moduleView(pageName);
  if(!available.some(m=>String(m.id)===active))active=String(available[0]?.id||'');
  window.__moduleDefaults={...(window.__moduleDefaults||{}),[pageName]:active};
  window.__moduleViews={...(window.__moduleViews||{}),[pageName]:active};
  const selected=available.find(m=>String(m.id)===active);
  return `<section class="module-hub module-hub-compact" aria-label="${safeHtml(title)}">
    <div class="module-tabs" role="tablist" aria-label="${safeHtml(title)}">
    ${available.map(m=>`<button type="button" class="module-tab ${String(m.id)===active?'active':''}" data-module-tab="${safeHtml(m.id)}" data-module-page="${safeHtml(pageName)}" role="tab" aria-selected="${String(m.id)===active}" title="${safeHtml(m.desc||m.title)}">${safeHtml(m.title)}</button>`).join('')}
    </div><div class="module-active-label">当前功能：<strong>${safeHtml(selected?.title||'')}</strong></div>
  </section>`;
}
function moduleCardTpl(pageName, moduleId, title, content, badge = '', extraClass = '') {
  if (moduleView(pageName) !== moduleId) return '';
  return `<section class="card module-content ${extraClass}"><div class="section-title"><h2>${safeHtml(title)}</h2>${badge ? `<span class="pill">${safeHtml(badge)}</span>` : ''}</div>${content}</section>`;
}

function homeTpl() {
  const today = todayStr();
  const month = monthStr();
  const memberId = currentMemberFilter();
  const dRecs = dateRecords(today, memberId);
  const mRecs = monthRecords(month, memberId);
  const todayTypes = typeSummary(dRecs);
  const monthTypes = typeSummary(mRecs);
  const showDayAmount = canViewAggregateAmounts(dRecs);
  const showMonthAmount = canViewAggregateAmounts(mRecs);
  const best = (showMonthAmount ? monthTypes : [...monthTypes].sort((a,b) => b.value-a.value))[0];
  const user = currentUser();
  const selectedCoreDate = window.__coreSummaryDate || today;
  const modules = [
    { id: 'overview', icon: '概览', title: '今日与本月概览', desc: '查看关键数字并快速记录业绩' },
    { id: 'core', icon: '核心', title: '业绩核心汇总', desc: '按日期查看管理员定义的汇总大类' },
    { id: 'today', icon: '今日', title: '今日各项业绩', desc: '查看当天各类型数量与金额' },
    { id: 'month', icon: '本月', title: '本月各项业绩', desc: '查看本月类型汇总与最高项目' }
  ];
  const hub = moduleHubTpl('home', '首页功能', modules, '从下拉框选择首页功能，选中后只在下方显示对应板块。');
  const overview = moduleView('home') === 'overview' ? `
    <section class="card hero module-content">
      <div class="row"><div class="muted" style="color:rgba(255,255,255,.78)">${today}</div>${memberFilterTpl('homeMemberFilter')}</div>
      <div class="big">${showDayAmount ? `今日业绩总价 ${money(totalRecordPrice(dRecs))}` : `今日业绩汇总 ${dRecs.length} 笔`}</div>
      <div class="muted" style="color:rgba(255,255,255,.78); margin-top:6px">当前账号：${safeHtml(user.displayName || user.username)}${user.role !== 'user' ? `（${roleLabel(user.role)}）` : ''}${normalizeUnitCode(user.unitCode) ? ` · ${safeHtml(unitLabel(user.unitCode))}` : (isSuperAdmin(user) ? '' : ' · 未分配单位')} · 今日上报 ${dRecs.length} 笔</div>
      <div class="grid" style="margin-top:14px">
        <div class="metric"><div class="label">今日涉及项目</div><div class="value">${todayTypes.length} 项</div></div>
        <div class="metric"><div class="label">${showMonthAmount ? '本月业绩总价' : '本月上报记录'}</div><div class="value" style="font-size:18px">${showMonthAmount ? money(totalRecordPrice(mRecs)) : `${mRecs.length} 笔`}</div></div>
      </div>
      ${showDayAmount && unpricedRecordCount(dRecs) ? `<div class="hero-warning">今日有 ${unpricedRecordCount(dRecs)} 笔业绩尚未定价，管理员定价后会自动回算。</div>` : ''}
    </section>
    <section class="grid quick-action-grid">
      <button class="primary" data-page-jump="add">+ 记录业绩</button>
      <button class="ghost" data-page-jump="month" data-module-open="overview">查看月统计</button>
    </section>` : '';
  const core = moduleCardTpl('home', 'core', '业绩核心汇总', `
    <div class="row wrap module-toolbar"><input id="coreSummaryDatePicker" type="date" value="${selectedCoreDate}" style="max-width:150px">${isSuperAdmin(user) ? unitFilterSelectTpl('coreUnitFilter') : ''}${isAdmin(user) ? '<button class="ghost small" data-page-jump="settings" data-module-open="core">管理汇总大类</button>' : ''}<span class="pill">${isSuperAdmin(user) ? (currentUnitFilter() === 'all' ? '全部单位' : safeHtml(unitLabel(currentUnitFilter() === UNIT_NONE ? '' : currentUnitFilter()))) : (normalizeUnitCode(user.unitCode) ? '本单位成员可见' : '所有成员可见')}</span></div>
    <p class="muted">由管理员定义汇总大类及包含的业绩类型；可选择日期查看全体成员符合条件的业绩及归属人。${amountVisibilityMode() === 'all' || isAdmin(user) ? '' : '金额按管理员设置隐藏。'}</p>
    ${coreSummaryTpl(selectedCoreDate)}`);
  const todayPanel = moduleCardTpl('home', 'today', `今日各项业绩${showDayAmount ? '与价格' : ''}`, `
    <div class="row wrap module-toolbar"><span class="muted">${dRecs.length} 笔</span>${pricingHint(dRecs)}</div>
    ${summaryList(todayTypes)}`, today);
  const monthPanel = moduleCardTpl('home', 'month', `本月各项业绩${showMonthAmount ? '与价格' : ''}`, `
    ${summaryList(monthTypes, true)}
    <div class="grid module-summary-grid" style="margin-top:12px">
      <div class="metric light"><div class="label">${showMonthAmount ? '总价格最高项目' : '数量最高项目'}</div><div class="value" style="font-size:18px">${best ? safeHtml(best.type.name) : '暂无'}</div></div>
      <div class="metric light"><div class="label">参与成员</div><div class="value">${memberSummary(mRecs).length} 人</div></div>
    </div>`, month);
  return `${hub}${overview}${core}${todayPanel}${monthPanel}`;
}
function addTpl() {
  const user = currentUser();
  ensureUserMember(user);
  const manager = isManager(user);
  const defMember = defaultRecordMemberId(user);
  const memberField = manager
    ? `<div class="field"><label>成员${isSuperAdmin(user) ? '（全部单位）' : '（' + safeHtml(unitLabel(user.unitCode)) + '）'}</label><select id="recordMemberSelect" name="memberId" required>${managedMembers(user).map(m => `<option value="${m.id}" ${m.id === defMember ? 'selected' : ''}>${safeHtml(m.name)}${m.role ? ' · ' + safeHtml(m.role) : ''}${isSuperAdmin(user) ? ' · ' + safeHtml(unitLabel(memberUnitCode(m.id))) : ''}</option>`).join('')}</select></div>`
    : `<input type="hidden" name="memberId" value="${safeHtml(user.memberId)}">`;
  const who = memberById(user.memberId)?.name || user.displayName || user.username;
  const draft = savedRecordDraft();
  return `<section class="card record-card">
    <div class="section-title"><h2>新增业绩记录</h2><span class="muted">${manager ? '管理员代录' : safeHtml(who) + ' · 仅记录自己的业绩'}</span></div>
    <form id="recordForm" class="record-form">
      ${memberField}
      <div class="field"><label>业绩类型</label><select id="recordTypeSelect" name="typeId" required>${typeSelectOptions('', defMember, true, true)}</select>
        <div class="field-hint record-hints"><span id="recordPriceHint">请选择业绩类型查看单价</span><span class="pool-hint"><span id="recordPoolHintText">${safeHtml(typePoolHintText(defMember))}</span> <button type="button" class="ghost small link-btn" data-page-jump="settings" data-module-open="typepool">调整类型池</button></span></div></div>
      <div class="record-row2">
        <div class="field"><label>日期</label><input id="recordDatePicker" name="date" type="date" value="${safeHtml(draft.date || todayStr())}" required /></div>
        <div class="field"><label>上报数量 / 数值</label><input name="value" type="number" inputmode="decimal" step="0.01" min="0" placeholder="例如 50、3" required /></div>
      </div>
      <div class="field"><label>备注（可选）</label><textarea name="remark" rows="2" placeholder="选填；勿填身份证、银行卡号"></textarea></div>
      <button class="primary full" type="submit">保存记录</button>
    </form>
    <p class="muted record-note">待审核的业绩暂不计入有效报表，管理员可在“我的 → 业绩二次审核”处理。</p>
  </section>`;
}
function dayTpl() {
  const date = window.__selectedDate || todayStr();
  const memberId = currentMemberFilter();
  const recs = dateRecords(date, memberId).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  const showAmount = canViewAggregateAmounts(recs);
  const modules = [
    { id: 'overview', icon: '概览', title: '日报概览', desc: '选择日期和成员并查看关键数字' },
    { id: 'types', icon: '分类', title: '各项业绩汇总', desc: '查看各类型当天数量与总价' },
    { id: 'textsummary', icon: '文本', title: '日报文本汇总', desc: '生成可直接复制的当日业绩文本' },
    ...(isManager() ? [{ id: 'members', icon: '成员', title: '成员价格明细', desc: '查看每位成员当天业绩明细' }] : []),
    ...(isSuperAdmin() ? [{ id: 'units', icon: '单位', title: '单位汇总', desc: '按单位对比当天业绩，并查看总体情况' }] : []),
    { id: 'details', icon: '明细', title: '当天记录明细', desc: '查看或删除有权限的原始记录' }
  ];
  const hub = moduleHubTpl('day', '日报功能', modules);
  const overview = moduleCardTpl('day', 'overview', '日报概览', `
    <div class="row wrap module-toolbar"><input id="dayPicker" type="date" value="${date}" style="max-width:150px">${memberFilterTpl('dayMemberFilter')}</div>
    <div class="grid">
      <div class="metric light"><div class="label">${showAmount ? '当天业绩总价' : '当天上报数量'}</div><div class="value" style="font-size:19px">${showAmount ? money(totalRecordPrice(recs)) : `${recs.length} 笔`}</div></div>
      <div class="metric light"><div class="label">上报记录 / 项目</div><div class="value" style="font-size:19px">${recs.length} 笔 / ${typeSummary(recs).length} 项</div></div>
    </div><div style="margin-top:10px">${pricingHint(recs)}</div>`, date);
  const types = moduleCardTpl('day', 'types', `各项业绩${showAmount ? '总价' : '汇总'}`, `<p class="muted">${showAmount ? '数量 × 管理员单价' : amountVisibilityLabel()}</p>${summaryList(typeSummary(recs))}`, date);
  const textPrefs = loadTextPrefs();
  const withHeader = textPrefs.header;
  const summaryText = dayTextSummaryText(recs, textPrefs);
  const exampleLine = `${textPrefs.comma ? '吸金，10' : '吸金10'}${textPrefs.unit ? (textPrefs.comma ? '，万' : '万') : ''}`;
  const textSummary = moduleCardTpl('day', 'textsummary', '日报文本汇总', `
    <div class="row wrap module-toolbar"><input id="dayPicker" type="date" value="${date}" style="max-width:150px">${memberFilterTpl('dayMemberFilter')}</div>
    <p class="muted">按“业绩名称，数量或者金额，单位”汇总当天业绩，直接在下方文本框中复制即可，不会生成任何文件。</p>
    <div class="text-opts" role="group" aria-label="文本格式选项">
      <label class="opt-chip"><input id="dayTextHeader" type="checkbox" ${textPrefs.header ? 'checked' : ''}><span>首行标题</span></label>
      <label class="opt-chip"><input id="dayTextComma" type="checkbox" ${textPrefs.comma ? 'checked' : ''}><span>保留逗号“，”</span></label>
      <label class="opt-chip"><input id="dayTextUnit" type="checkbox" ${textPrefs.unit ? 'checked' : ''}><span>显示单位</span></label>
    </div>
    <div class="field-hint">当前格式示例：<strong>${exampleLine}</strong>（勾选项会记住，下次打开仍生效）</div>
    <textarea id="dayTextSummary" class="day-text-summary" rows="8" readonly placeholder="当天暂无业绩记录">${safeHtml(summaryText)}</textarea>
    <div class="row wrap" style="margin-top:10px"><button type="button" id="dayTextCopyBtn" class="primary">复制全部文本</button><button type="button" id="dayTextSelectBtn" class="ghost">全选文本</button></div>
    <div class="field-hint">${summaryText ? `共 ${summaryText.split('\n').length - (withHeader ? 1 : 0)} 项业绩（${recs.length} 笔记录汇总）；同名同单位的业绩已合并。` : '当天暂无可汇总的业绩。'}</div>`, date);
  const members = isManager() ? moduleCardTpl('day', 'members', '每位成员当日业绩价格明细', memberPricingBreakdown(recs, '当日'), isSuperAdmin() ? '一级管理员视图' : '单位管理员视图') : '';
  const unitsCard = isSuperAdmin() ? moduleCardTpl('day', 'units', '各单位当日业绩汇总', unitSummaryTpl(accessibleRecords(state.records.filter(r => r.date === date)), '当日'), '一级管理员视图') : '';
  const details = moduleCardTpl('day', 'details', '明细记录', recs.length ? `<div class="list">${recs.map(recordItem).join('')}</div>` : '<div class="empty">当天还没有记录</div>', date);
  return `${hub}${overview}${types}${textSummary}${unitsCard}${members}${details}`;
}
function monthTpl() {
  const month = window.__selectedMonth || monthStr();
  const memberId = currentMemberFilter();
  const trendBaseTypes = isManager() && memberId === 'all' ? visibleTypes() : typesForMember(memberId);
  const availableTrendTypes = applyTypePool(trendBaseTypes, isManager() && memberId === 'all' ? (currentUser()?.memberId || '') : memberId);
  const selectedType = availableTrendTypes.some(t => t.id === window.__selectedTypeId) ? window.__selectedTypeId : '';
  const recs = monthRecords(month, memberId);
  const typeItems = typeSummary(recs);
  const showAmount = canViewAggregateAmounts(recs);
  const modules = [
    { id: 'overview', icon: '概览', title: '月度概览', desc: '选择月份和成员并查看总业绩' },
    { id: 'chart', icon: '排行', title: '类型月度对比', desc: '对比不同业绩的月总价或数量' },
    { id: 'distribution', icon: '占比', title: '业绩占比分布', desc: '查看各项业绩价格占当月总价格的比例' },
    { id: 'trend', icon: '趋势', title: '单项每日趋势', desc: '查看某一业绩类型每日变化' },
    { id: 'summary', icon: '汇总', title: '单项业绩汇总', desc: '查看每种业绩数量与总价' },
    ...(isManager() ? [{ id: 'members', icon: '成员', title: '成员月度明细', desc: '查看每位成员月度价格明细' }] : []),
    ...(isSuperAdmin() ? [{ id: 'units', icon: '单位', title: '单位汇总', desc: '按单位对比本月业绩，并查看总体情况' }] : [])
  ];
  const hub = moduleHubTpl('month', '月报功能', modules);
  const overview = moduleCardTpl('month', 'overview', '月统计概览', `
    <div class="row wrap module-toolbar"><input id="monthPicker" type="month" value="${month}" style="max-width:135px">${memberFilterTpl('monthMemberFilter')}</div>
    <div class="big">${showAmount ? `本月业绩总价 ${money(totalRecordPrice(recs))}` : `本月共上报 ${recs.length} 笔`}</div>
    <div class="muted" style="margin-top:6px">共 ${recs.length} 笔；${showAmount ? '金额按各业绩类型当前单价实时计算，后补定价会自动回算。' : amountVisibilityLabel() + '。'}</div>
    <div style="margin-top:10px">${pricingHint(recs)}</div>`, month);
  const chart = moduleCardTpl('month', 'chart', `不同业绩月${showAmount ? '总价格' : '总数量'}`, typeBarChart(typeItems), showAmount ? '同时显示数量与总价' : '按业绩数量展示');
  const distribution = moduleCardTpl('month', 'distribution', '业绩占比分布', performanceShareDistribution(typeItems, recs), amountVisibilityMode() === 'hidden' ? '金额已隐藏，仅展示占比' : '按当月业绩价格计算');
  const trend = moduleCardTpl('month', 'trend', '单项业绩每日趋势', `
    <div class="trend-picker-box"><div class="trend-picker-label"><span>选择业绩类型</span><em>仅显示“业绩类型池”中的类型；切换后查看该类型每天的数量变化</em></div><select id="trendTypePicker" class="trend-select">${isManager() && memberId === 'all' ? typeSelectOptions(selectedType, '', true, true) : typeSelectOptions(selectedType, memberId, true, true)}</select></div>
    ${availableTrendTypes.length ? singleTypeDailyTrend(month, selectedType, memberId) : '<div class="empty">请先新增业绩类型</div>'}`, month);
  const summary = moduleCardTpl('month', 'summary', `本月单项业绩数量${showAmount ? '与总价' : ''}`, summaryList(typeItems, true), month);
  const members = isManager() ? moduleCardTpl('month', 'members', '每位成员月度业绩价格明细', memberPricingBreakdown(recs, '本月'), isSuperAdmin() ? '一级管理员视图' : '单位管理员视图') : '';
  const unitsCard = isSuperAdmin() ? moduleCardTpl('month', 'units', '各单位月度业绩汇总', unitSummaryTpl(accessibleRecords(state.records.filter(r => r.date && r.date.startsWith(month))), '本月'), '一级管理员视图') : '';
  return `${hub}${overview}${chart}${distribution}${trend}${summary}${unitsCard}${members}`;
}
function settingsTpl() {
  const user = currentUser();
  const admin = isAdmin(user);
  const toolsTitle = admin ? '数据工具（全部数据）' : isUnitAdmin(user) ? '数据工具（本单位数据）' : '数据工具（仅本人数据）';
  const manager = isManager(user);
  const modules = [
    { id: 'account', icon: '账号', title: '账号与密码', desc: '查看当前账号、修改密码或退出' },
    { id: 'sync', icon: '同步', title: '自动同步状态', desc: '查看同步状态并手动拉取或上传' },
    { id: 'amount', icon: '金额', title: '金额显示权限', desc: admin ? '设置普通用户可见的金额范围' : '查看管理员设置的金额权限' },
    ...(admin ? [{ id: 'cloud', icon: '云端', title: '统一云端配置', desc: '修改全公司唯一数据存储位置' }] : []),
    ...(admin ? [{ id: 'registration', icon: '注册', title: '注册校验码', desc: '修改新用户注册校验码' }] : []),
    ...(admin ? [{ id: 'units', icon: '单位', title: '单位管理', desc: '设置单位编号，查看各单位人员' }] : []),
    ...(manager ? [{ id: 'users', icon: '用户', title: admin ? '用户账号管理' : '本单位人员管理', desc: admin ? '分配单位、设置角色、重置密码和账号状态' : '重置本单位人员密码、停用或强制下线' }] : []),
    ...(manager ? [{ id: 'members', icon: '成员', title: '成员管理', desc: '新增或维护成员资料' }] : []),
    { id: 'typepool', icon: '类型池', title: '业绩类型池', desc: '从全部业绩类型中挑选我的常用类型，记录页只显示这些' },
    { id: 'types', icon: '类别', title: admin ? '业绩类型与定价' : '我的业绩类型', desc: admin ? '定价并将个人类别转为公共类别' : '新增和查看个人可用类别' },
    ...(admin ? [{ id: 'core', icon: '核心', title: '核心汇总管理', desc: '维护首页核心汇总大类' }] : []),
    { id: 'manager', icon: '管家', title: '业绩管家', desc: '管理员直接进入，其他用户须验证管家口令' },
    ...(manager ? [{ id: 'reviews', icon: '审核', title: '业绩二次审核', desc: admin ? '审核待生效的业绩记录' : '审核本单位待生效的业绩记录' }] : []),
    { id: 'reminder', icon: '提醒', title: '每日录入提醒', desc: '设置每天晚上的任务栏通知时间' },
    { id: 'tools', icon: '工具', title: toolsTitle, desc: '导出数据或清理有权限的记录' },
    { id: 'about', icon: '关于', title: '关于该应用程序', desc: '查看开发者、版本信息和使用说明' }
  ];
  const hub = moduleHubTpl('settings', '我的功能', modules, '从下拉框选择设置或管理功能，选中后只在下方显示对应板块。');
  const account = moduleCardTpl('settings', 'account', '当前账号', `
    <div class="profile-box"><div><strong>${safeHtml(user.displayName || user.username)}</strong><div class="muted">账号：${safeHtml(user.username)} · 数据编号：${safeHtml(user.id)} · 单设备登录保护已开启 · ${admin ? '一级管理员：可管理全部单位和数据' : isUnitAdmin(user) ? `二级管理员：可管理 ${safeHtml(unitLabel(user.unitCode))} 的人员和数据` : `只能上传和修改本人数据${normalizeUnitCode(user.unitCode) ? ' · 所属单位：' + safeHtml(unitLabel(user.unitCode)) : ' · 尚未分配单位，请联系总管理员'}`}</div></div><button id="logoutBtn" class="ghost small">退出登录</button></div>
    <form id="changePasswordForm" class="mini-form"><div class="grid"><div class="field"><label>原密码</label><input name="oldPassword" type="password" required></div><div class="field"><label>新密码</label><input name="newPassword" type="password" minlength="4" required></div></div><button class="soft full" type="submit">修改密码</button></form>`, roleLabel(user.role));
  const sync = moduleView('settings') === 'sync' ? `${syncStatusPanelTpl()}<section class="card module-content"><div class="section-title"><h2>手动同步操作</h2><span class="pill">统一云端</span></div><p class="muted">${admin ? '管理员可拉取全员数据或执行初始化 / 安全同步。' : '无需配置云端地址；拉取公共配置与全员汇总，上传时只更新本人数据文件。'}</p><div class="row wrap"><button id="pullBtn" class="ghost">${admin ? '拉取全员数据' : '立即拉取'}</button><button id="pushBtn" class="soft">${admin ? '初始化 / 安全同步' : '安全同步本人数据'}</button></div></section>` : '';
  const amount = admin ? moduleCardTpl('settings', 'amount', '普通用户金额显示权限', `
    <p class="muted">管理员始终可以查看单价和金额。该设置控制普通用户页面、核心汇总和导出文件中的金额显示。</p>
    <form id="amountVisibilityForm"><div class="field"><label>普通用户金额查看范围</label><select name="amountVisibility"><option value="all" ${amountVisibilityMode() === 'all' ? 'selected' : ''}>显示全部公开金额（含核心汇总）</option><option value="own" ${amountVisibilityMode() === 'own' ? 'selected' : ''}>只显示本人金额，其他成员金额隐藏</option><option value="hidden" ${amountVisibilityMode() === 'hidden' ? 'selected' : ''}>所有单价、单项金额和总金额均隐藏</option></select></div><button class="primary full" type="submit">保存金额显示权限</button></form>
    <div class="field-hint">纯前端版本属于界面与应用逻辑限制；真正的强制保密需要后端鉴权。</div>`, '管理员控制') : moduleCardTpl('settings', 'amount', '金额显示权限', `<div class="readonly-box">${safeHtml(amountVisibilityLabel())}</div>`, '管理员设置');
  const cloud = admin ? moduleCardTpl('settings', 'cloud', '全公司统一云端数据位置', `
    <p class="muted">这里只设置一个总数据目录，系统会自动维护 public.json、pricing.json 和 users/用户编号.json；无需为每个人分别设置位置。</p>
    <form id="configForm"><div class="field"><label>单位/公司名称</label><input name="companyName" value="${safeHtml(config.companyName || '')}" placeholder="例如：XX支行"></div><div class="grid"><div class="field"><label>yunduan 用户名/组织</label><input name="owner" value="${safeHtml(config.owner)}" required></div><div class="field"><label>仓库名</label><input name="repo" value="${safeHtml(config.repo)}" required></div></div><div class="grid"><div class="field"><label>分支</label><input name="branch" value="${safeHtml(config.branch || 'master')}" required></div><div class="field"><label>全员总数据目录</label><input name="path" value="${safeHtml(config.path || 'data/performance-v14')}" required><div class="field-hint">只填写一个目录，不填写人员姓名，也不要填写 performance.json 文件名。</div></div></div><div class="field"><label>私人令牌 Access Token</label><input name="token" type="password" value="${safeHtml(config.token)}" required></div><button class="primary full" type="submit">保存全公司统一配置</button></form>
    <div class="field-hint">${packageCloudConfigLocked() ? '当前安装包已锁定内置统一配置。' : packageCloudConfigReady() ? '安装包内含默认统一配置；管理员保存后可在本设备覆盖。' : '当前安装包未预置实际仓库信息。'}</div>`, '一次配置') : '';
  const registration = admin ? moduleCardTpl('settings', 'registration', '注册校验码', `<form id="registrationCodeForm" class="mini-form"><div class="field"><label>当前注册校验码</label><input name="registrationCode" value="${safeHtml(state.registrationCode || '')}" required></div><button class="soft full" type="submit">保存注册校验码</button></form>`, '管理员管理') : '';
  const users = manager ? moduleCardTpl('settings', 'users', admin ? '用户账号管理' : '本单位人员管理', usersAdminTpl(), roleLabel(user.role)) : '';
  const units = admin ? moduleCardTpl('settings', 'units', '单位管理', unitsAdminTpl(), '一级管理员') : '';
  const members = manager ? moduleCardTpl('settings', 'members', '成员管理', `<div class="row wrap module-toolbar"><span class="muted">${admin ? '维护成员姓名、岗位及所属单位' : '维护本单位成员姓名与岗位'}</span><button id="addMemberBtn" class="ghost small">新增成员</button></div><div class="list">${managedMembers(user).map(memberItem).join('')}</div>`) : '';
  const types = moduleCardTpl('settings', 'types', admin ? '业绩类型与定价管理' : '我的业绩类型', `
    <div class="row wrap module-toolbar"><p class="muted">${admin ? '可为公共类型和个人类型定价；个人类型可转为公共类型。管理员删除类型时仅停止后续录入，历史记录、历史月份统计和原定价数据均保留。' : '新增名称时会先匹配公共类型；同名公共类型存在时直接使用。'}</p><button id="addTypeBtn" class="ghost small">${admin ? '新增公共类型' : '新增个人类型'}</button></div>
    <div class="list">${visibleTypes(user).map(typeItem).join('') || `<div class="empty">${admin ? '暂无业绩类型' : '暂无业绩类型，可点击新增类型'}</div>`}</div>`);
  const typepool = moduleCardTpl('settings', 'typepool', '业绩类型池', typePoolTpl(), '仅影响我的记录页');
  const core = admin ? moduleCardTpl('settings', 'core', '业绩核心汇总管理', `<p class="muted">添加首页展示的大类并勾选包含的业绩类型。所有成员可按日期查看。</p>${coreSummaryManagementTpl()}`, '仅管理员维护') : '';
  const managerHub = moduleCardTpl('settings', 'manager', '业绩管家', '<p class="muted">配置人员、类型、关键词包含规则和单价，并生成新的 XLSX 汇总。</p><button id="openManagerBtn" class="primary full">进入业绩管家独立页面</button>');
  const reviews = manager ? moduleCardTpl('settings', 'reviews', '待审核业绩', reviewQueueTpl()) : '';
  const reminder = moduleCardTpl('settings', 'reminder', '每日业绩录入提醒', `
    <p class="muted">开启后，每天到达设置时间时提醒当前设备用户录入当天业绩。本设置只保存在本机，不上传云端。</p>
    <form id="reminderForm" class="reminder-form">
      <label class="reminder-switch-row"><span><strong>启用每日提醒</strong><small>${reminderSettings.enabled ? `当前已启用，每天 ${safeHtml(reminderSettings.time)} 提醒` : '当前未启用'}</small></span><input name="enabled" type="checkbox" ${reminderSettings.enabled ? 'checked' : ''}></label>
      <div class="field"><label>提醒时间</label><input name="time" type="time" value="${safeHtml(reminderSettings.time)}" required></div>
      <button class="primary full" type="submit">保存提醒设置</button>
    </form>
    ${nativeReminderStatusTpl()}
    <div class="row wrap reminder-actions">
      <button id="testReminderBtn" class="ghost small" type="button">立即发送测试通知</button>
      ${hasNativeReminder() ? '<button id="backgroundTestReminderBtn" class="ghost small" type="button">1 分钟后后台测试</button><button id="notificationSettingsBtn" class="ghost small" type="button">通知设置</button><button id="alarmSettingsBtn" class="ghost small" type="button">精确定时设置</button><button id="batterySettingsBtn" class="ghost small" type="button">后台与电池设置</button>' : ''}
    </div>
    <div class="field-hint">${safeHtml(reminderPlatformHint())}</div>`, '本机设置');
  const tools = moduleCardTpl('settings', 'tools', toolsTitle, `<p class="muted">${admin ? '一级管理员：可调取所有单位的数据，也可选择某一单位。' : isUnitAdmin(user) ? `二级管理员：只可调取本单位（${safeHtml(unitLabel(user.unitCode))}）的数据。` : '普通员工：只可调取本人的数据。'} 数据按所选月份调取（以整月为跨度）。</p>
    <div class="tool-filters"><div class="field"><label>调取月份</label><input id="toolMonth" type="month" value="${safeHtml(window.__toolMonth || window.__selectedMonth || monthStr())}"></div>${admin ? `<div class="field"><label>调取单位</label><select id="toolUnit">${unitFilterOptionsHtml(window.__toolUnit || 'all')}</select></div>` : ''}</div>
    <label class="manager-check"><input id="useManagerOneTime" type="checkbox"> 本次导出使用业绩管家设置（仅本次生效）</label><div class="row wrap"><button id="exportMonthlySummaryBtn" class="primary" style="${manager ? '' : 'display:none'}">导出所选月份汇总 XLSX</button><button id="exportExcelBtn" class="ghost">导出所选月份明细 Excel</button><button id="exportCsvBtn" class="ghost">导出所选月份 CSV</button><button id="exportTxtBtn" class="ghost">${manager ? '导出所选月份所有人 TXT' : '导出我的 TXT'}</button><button id="clearBtn" class="danger">${admin ? '清空全部记录' : '清空我的记录'}</button></div>`);
  const about = moduleCardTpl('settings', 'about', '关于该应用程序', `
    <div class="about-app">
      <div class="about-app-row"><span>开发者</span><strong>崔子坤</strong></div>
      <div class="about-app-row"><span>联系方式</span><strong>19836803588</strong></div>
      <div class="about-app-row"><span>当前版本</span><strong>${APP_VERSION}</strong></div>
      <p>该软件仅限内部人员提供便利使用，不作任何商业用途使用，欢迎交流学习。</p>
    </div>`, '内部使用');
  return `${hub}${account}${sync}${amount}${cloud}${registration}${units}${users}${members}${typepool}${types}${core}${managerHub}${reviews}${reminder}${tools}${about}`;
}
function typePoolItemTpl(t, selected) {
  const mine = typeOwnerId(t) === currentUser()?.memberId;
  const tag = isGlobalType(t) ? '公共类型' : (mine ? '我的个人类型' : '个人类型');
  return `<div class="item pool-item" data-pool-name="${safeHtml(String(t.name || '').toLowerCase())}">
    <div style="flex:1"><div class="item-title"><span class="dot" style="background:${safeHtml(t.color)}"></span>${safeHtml(t.name)} <span class="pill mini">${tag}</span></div><div class="item-sub">单位：${safeHtml(t.unit)}</div></div>
    <div class="row wrap"><button type="button" class="${selected ? 'soft' : 'primary'} small" data-pool-toggle="${safeHtml(t.id)}">${selected ? '移出' : '加入'}</button></div>
  </div>`;
}
function typePoolTpl() {
  const user = currentUser();
  const memberId = user.memberId;
  const poolTypes = typePoolTypes(memberId);
  const poolSet = new Set(poolTypes.map(t => t.id));
  const all = (state.types || []).filter(t => t.active !== false);
  const usable = all.filter(t => canMemberUseType(t, memberId)).sort((a, b) => (isGlobalType(a) === isGlobalType(b) ? 0 : isGlobalType(a) ? -1 : 1) || Number(a.sortOrder || 0) - Number(b.sortOrder || 0));
  const usableNames = new Set(usable.map(t => canonicalTypeName(t.name)));
  const othersMap = new Map();
  all.filter(t => !canMemberUseType(t, memberId)).forEach(t => {
    const key = canonicalTypeName(t.name);
    if (!key || usableNames.has(key)) return;
    if (!othersMap.has(key)) othersMap.set(key, { type: t, owners: [] });
    const ownerName = memberById(typeOwnerId(t))?.name || '未关联成员';
    const g = othersMap.get(key);
    if (!g.owners.includes(ownerName)) g.owners.push(ownerName);
  });
  const others = Array.from(othersMap.values());
  const selectedList = poolTypes.map(t => typePoolItemTpl(t, true)).join('');
  const availableList = usable.filter(t => !poolSet.has(t.id)).map(t => typePoolItemTpl(t, false)).join('');
  const othersList = others.map(({ type: t, owners }) => `<div class="item pool-item pool-locked" data-pool-name="${safeHtml(String(t.name || '').toLowerCase())}">
    <div style="flex:1"><div class="item-title"><span class="dot" style="background:${safeHtml(t.color)}"></span>${safeHtml(t.name)} <span class="pill mini">个人类型</span></div><div class="item-sub">单位：${safeHtml(t.unit)} · 归属：${safeHtml(owners.join('、'))} · 转为公共类型后才能加入类型池</div></div>
    <div class="row wrap">${isAdmin(user) ? `<button type="button" class="primary small" data-promote-type="${safeHtml(t.id)}">转为公共</button>` : '<span class="pill mini">暂不可选</span>'}</div>
  </div>`).join('');
  const status = poolTypes.length
    ? `我的业绩类型池共 <strong>${poolTypes.length}</strong> 项，记录业绩时只会显示这些类型。`
    : '你还没有设置业绩类型池：目前记录页显示全部可用类型（公共类型 + 我的个人类型）。从下方“加入”需要的类型后，记录页就只显示它们。';
  return `<p class="muted">汇集全部业绩类型。公共类型可直接加入；其他成员的个人类型需管理员转为公共类型后，才能被他人使用。类型池仅影响“记录”页的类型选择，不影响日报、月报、导出和历史数据；同步到云端后换设备也生效。</p>
    <div class="readonly-box pool-status">${status}</div>
    <div class="field" style="margin-top:10px"><input id="typePoolSearch" type="search" placeholder="搜索业绩类型名称" value="${safeHtml(window.__poolSearch || '')}" autocomplete="off"></div>
    <div class="section-title pool-section-title"><h3>我的业绩类型池（${poolTypes.length}）</h3>${typePoolEntry(memberId) ? '<button type="button" id="poolClearBtn" class="ghost small">清空类型池</button>' : ''}</div>
    <div class="list" id="poolSelectedList">${selectedList || '<div class="empty">暂未选择，请从下方加入</div>'}</div>
    <div class="section-title pool-section-title"><h3>可加入的业绩类型（${usable.length - poolTypes.length}）</h3></div>
    <div class="list" id="poolAvailableList">${availableList || '<div class="empty">没有更多可加入的类型</div>'}</div>
    ${others.length ? `<div class="section-title pool-section-title"><h3>其他成员的个人类型（${others.length}）</h3></div><div class="list" id="poolOthersList">${othersList}</div>` : ''}`;
}
const TEXT_PREFS_KEY = 'bank-performance-text-summary-prefs-v1';
function loadTextPrefs() {
  try {
    const v = JSON.parse(localStorage.getItem(TEXT_PREFS_KEY) || '{}');
    return { header: v.header !== false, comma: v.comma !== false, unit: v.unit !== false };
  } catch { return { header: true, comma: true, unit: true }; }
}
function saveTextPrefs(patch) {
  const next = { ...loadTextPrefs(), ...patch };
  try { localStorage.setItem(TEXT_PREFS_KEY, JSON.stringify(next)); } catch {}
  return next;
}
function dayTextSummaryText(records, opts = true) {
  const o = opts && typeof opts === 'object'
    ? { header: opts.header !== false, comma: opts.comma !== false, unit: opts.unit !== false }
    : { header: opts !== false, comma: true, unit: true };
  const sep = o.comma ? '，' : '';
  const groups = new Map();
  orderedTxtSummary(validRecords(records)).forEach(x => {
    const name = String(x.type.name || '').trim() || '未命名';
    const unit = String(x.type.unit || '').trim() || '项';
    const key = `${name}\u0001${unit}`;
    if (!groups.has(key)) groups.set(key, { name, unit, value: 0 });
    groups.get(key).value += Number(x.value || 0);
  });
  const lines = Array.from(groups.values()).filter(g => g.value !== 0).map(g => `${g.name}${sep}${formatTxtNumber(g.value)}${o.unit ? sep + g.unit : ''}`);
  if (!lines.length) return '';
  const header = ['业绩名称', '数量或者金额', ...(o.unit ? ['单位'] : [])].join(sep);
  return (o.header ? [header, ...lines] : lines).join('\n');
}
async function copyTextBox(el) {
  const text = el?.value || '';
  if (!text) return false;
  try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; } } catch (err) { console.warn(err); }
  try { el.focus(); el.select(); el.setSelectionRange(0, text.length); return !!document.execCommand('copy'); } catch (err) { console.warn(err); return false; }
}
function coreSummaryManagementTpl() {
  const editingId = window.__editingCoreSummaryId || '';
  const editing = (state.coreSummaries || []).find(x => x.id === editingId);
  const selected = new Set(editing?.typeIds || []);
  const types = visibleTypes(currentUser());
  return `<form id="coreSummaryForm" class="core-summary-form">
    <input type="hidden" name="id" value="${safeHtml(editing?.id || '')}">
    <div class="field"><label>汇总大类名称</label><input name="name" value="${safeHtml(editing?.name || '')}" placeholder="例如：重点零售业务、重点存款业务" required></div>
    <div class="field"><label>包含的业绩类型</label>
      ${types.length ? `<div class="type-checkbox-grid">${types.map(t => `<label class="check-card"><input type="checkbox" name="typeIds" value="${t.id}" ${selected.has(t.id) ? 'checked' : ''}><span><strong>${safeHtml(t.name)}</strong><small>${safeHtml(typeOwnerName(t))} · ${priceLabel(t)}</small></span></label>`).join('')}</div>` : '<div class="empty compact-empty">请先添加业绩类型</div>'}
    </div>
    <div class="row wrap"><button class="primary" type="submit">${editing ? '保存汇总大类' : '添加汇总大类'}</button>${editing ? '<button id="cancelCoreSummaryEdit" class="ghost" type="button">取消编辑</button>' : ''}</div>
  </form>
  <div class="list core-admin-list" style="margin-top:14px">${(state.coreSummaries || []).slice().sort((a,b) => Number(a.sortOrder || 0)-Number(b.sortOrder || 0)).map(coreSummaryAdminItem).join('') || '<div class="empty">暂无汇总大类</div>'}</div>`;
}
function coreSummaryAdminItem(group) {
  const types = (group.typeIds || []).map(typeById).filter(Boolean);
  return `<div class="item"><div style="flex:1"><div class="item-title">${safeHtml(group.name)} ${group.active === false ? '<span class="pill mini danger-pill">已停用</span>' : ''}</div><div class="item-sub">${types.length ? types.map(t => safeHtml(t.name)).join('、') : '尚未选择业绩类型'}</div></div><div class="row wrap"><button class="ghost small" data-edit-core-summary="${group.id}">编辑</button><button class="soft small" data-toggle-core-summary="${group.id}">${group.active === false ? '启用' : '停用'}</button><button class="danger small" data-delete-core-summary="${group.id}">删除</button></div></div>`;
}
function percentLabel(value) {
  const fixed = (Math.round(Number(value || 0) * 100) / 100).toFixed(2);
  return `${fixed.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1')}%`;
}
function performanceShareRows(items) {
  const rows = (items || []).map((item, index) => {
    const priced = typePrice(item.type) !== null;
    const amount = priced ? Math.max(0, Number(item.totalPrice || 0)) : 0;
    return { ...item, priced, amount, shareBasisPoints: 0, sourceIndex: index };
  });
  const total = rows.reduce((sum, row) => sum + row.amount, 0);
  if (total <= 0) return { rows, total, calculable: false };
  let assigned = 0;
  const remainders = [];
  rows.forEach((row, index) => {
    const exact = row.amount / total * 10000;
    const floorValue = Math.floor(exact);
    row.shareBasisPoints = floorValue;
    assigned += floorValue;
    remainders.push({ index, remainder: exact - floorValue, amount: row.amount });
  });
  remainders.sort((a, b) => b.remainder - a.remainder || b.amount - a.amount || a.index - b.index);
  for (let i = 0; i < 10000 - assigned; i += 1) rows[remainders[i % remainders.length].index].shareBasisPoints += 1;
  return { rows, total, calculable: true };
}
function performanceShareDistribution(items, records) {
  if (!items.length) return '<div class="empty">本月暂无业绩，暂不能生成占比分布</div>';
  const result = performanceShareRows(items);
  const showMoney = amountVisibilityMode() !== 'hidden' && canViewAggregateAmounts(records);
  const unpricedItems = result.rows.filter(row => !row.priced).length;
  const zeroAmountItems = result.rows.filter(row => row.priced && row.amount <= 0).length;
  const totalHeadline = showMoney
    ? `<span>当月业绩总价格</span><strong>${money(result.total)}</strong>`
    : `<span>当月总占比</span><strong>${result.calculable ? '100%' : '暂未形成'}</strong>`;
  const notice = !result.calculable
    ? '<div class="share-notice warning-pill">当前没有大于 0 元的已定价业绩，暂无法按价格分配占比。</div>'
    : `${unpricedItems ? `<div class="share-notice warning-pill">${unpricedItems} 项业绩尚未定价，暂不计入占比；管理员定价后将自动回算。</div>` : ''}${zeroAmountItems ? `<div class="share-notice">${zeroAmountItems} 项已定价业绩当月价格为 0 元，占比记为 0%。</div>` : ''}`;
  const stacked = result.calculable ? `<div class="share-stack" aria-label="业绩占比总览">${result.rows.filter(row => row.shareBasisPoints > 0).map(row => `<span title="${safeHtml(row.type.name)} ${percentLabel(row.shareBasisPoints / 100)}" style="width:${row.shareBasisPoints / 100}%;background:${row.type.color}"></span>`).join('')}</div>` : '';
  const sortedRows = result.rows.slice().sort((a, b) => b.shareBasisPoints - a.shareBasisPoints || b.amount - a.amount || a.sourceIndex - b.sourceIndex);
  return `<div class="performance-share">
    <div class="share-total-card"><div>${totalHeadline}</div><small>${result.calculable ? '各项占比经尾差校正，合计精确为 100%' : '占比以当月业绩价格为计算基础'}</small></div>
    ${stacked}${notice}
    <div class="share-list">${sortedRows.map(row => {
      const percent = result.calculable ? percentLabel(row.shareBasisPoints / 100) : '—';
      const amountText = !row.priced ? '待定价' : money(row.amount);
      return `<div class="share-row ${row.priced ? '' : 'is-unpriced'}">
        <div class="share-row-head"><div class="share-name"><span class="dot" style="background:${row.type.color}"></span><strong>${safeHtml(row.type.name)}</strong></div><div class="share-values"><b>${percent}</b>${showMoney ? `<span>${amountText}</span>` : ''}</div></div>
        <div class="share-track"><span style="width:${row.shareBasisPoints / 100}%;background:${row.type.color}"></span></div>
        ${showMoney ? `<div class="share-meta">${row.count} 笔 · ${formatValue(row.value, row.type.unit)}${row.priced ? ` · 单价 ${priceLabel(row.type)}` : ' · 未计入占比'}</div>` : ''}
      </div>`;
    }).join('')}</div>
  </div>`;
}
function summaryList(items, withProgress = false) {
  if (!items.length) return `<div class="empty">暂无数据</div>`;
  const showAmount = canViewAnyAmount();
  const max = Math.max(...items.map(x => showAmount ? (x.totalPrice || x.value) : x.value), 1);
  return `<div class="list">${items.map(x => {
    const priced = typePrice(x.type) !== null;
    const progressValue = showAmount && priced ? x.totalPrice : x.value;
    return `<div class="item summary-price-item">
      <div style="flex:1">
        <div class="item-title"><span class="dot" style="background:${x.type.color}"></span>${safeHtml(x.type.name)}</div>
        <div class="item-sub">${x.count} 笔 · ${formatValue(x.value, x.type.unit)}${showAmount ? ` · 单价 ${priceLabel(x.type)}` : ''}</div>
        ${withProgress ? `<div class="progress dark" style="margin-top:8px"><span style="width:${Math.max(4, progressValue / max * 100)}%; background:${x.type.color}"></span></div>` : ''}
      </div>
      <div class="price-stack"><span>${showAmount ? '总价格' : '汇总数量'}</span><b>${showAmount ? (priced ? money(x.totalPrice) : '待定价') : formatValue(x.value, x.type.unit)}</b>${showAmount && x.unpricedCount ? `<small>${x.unpricedCount} 笔未计价</small>` : ''}</div>
    </div>`;
  }).join('')}</div>`;
}
function memberSummaryList(items) {
  if (!items.length) return `<div class="empty">暂无成员上报数据</div>`;
  return `<div class="list">${items.map(x => `
    <div class="item">
      <div>
        <div class="item-title">${safeHtml(x.member.name)}</div>
        <div class="item-sub">${safeHtml(x.member.role || '未设置岗位')} · 涉及 ${x.typeCount} 项业绩 · ${x.count} 笔</div>
      </div>
      <div class="price-stack"><span>总价格</span><b>${money(x.totalPrice)}</b>${x.unpricedCount ? `<small>${x.unpricedCount} 笔待定价</small>` : ''}</div>
    </div>`).join('')}</div>`;
}
function recordItem(r) {
  const t = typeById(r.typeId) || { name:'已删除类型', unit:'', price:null, color:'#98A2B3' };
  const m = memberById(r.memberId) || { name:'未分配成员' };
  const canDelete = canAccessRecord(r);
  const totalPrice = recordPrice(r);
  const showAmount = canViewAmountForMember(r.memberId);
  return `<div class="item">
    <div style="flex:1">
      <div class="item-title"><span class="dot" style="background:${t.color}"></span>${safeHtml(t.name)} <span class="pill mini">${safeHtml(m.name)}</span></div>
      <div class="item-sub">${safeHtml(r.remark || '无备注')} · ${formatDateTime(r.createdAt)}${showAmount ? ` · 单价 ${priceLabel(t)}` : ''}</div>
    </div>
    <div class="row"><div class="record-value-price"><strong>${formatValue(r.value, t.unit)}</strong><span>${showAmount ? (totalPrice === null ? '待定价' : money(totalPrice)) : hiddenAmountText()}</span></div>${canDelete ? `<button class="danger small" data-delete-record="${r.id}">删除</button>` : ''}</div>
  </div>`;
}
function typeItem(t) {
  const mine = typeOwnerId(t) === currentUser()?.memberId;
  const global = isGlobalType(t);
  const canDelete = isAdmin() || mine;
  const showAmount = canViewAnyAmount();
  return `<div class="item">
    <div style="flex:1"><div class="item-title"><span class="dot" style="background:${t.color}"></span>${safeHtml(t.name)} ${isAdmin() ? `<span class="pill mini">${safeHtml(typeOwnerName(t))}</span>` : global ? '<span class="pill mini">公共类型</span>' : '<span class="pill mini">个人类型</span>'}</div><div class="item-sub">单位：${safeHtml(t.unit)}${showAmount ? ` · 单价：${priceLabel(t)}` : ' · 金额信息由管理员隐藏'}${mine && !isAdmin() && showAmount ? ' · 由管理员定价' : ''}</div></div>
    <div class="row wrap">${isAdmin() && !global ? `<button class="primary small" data-promote-type="${t.id}">转为公共</button>` : ''}${isAdmin() ? `<button class="soft small" data-review-type="${t.id}">${t.reviewRequired?'关闭审核':'开启审核'}</button><button class="soft small" data-price-type="${t.id}">${typePrice(t) === null ? '设置单价' : '修改单价'}</button>` : ''}${canDelete ? `<button class="danger small" data-delete-type="${t.id}">删除</button>` : ''}</div>
  </div>`;
}
function typeItemReadonly(t) {
  return typeItem(t);
}
function memberItem(m) {
  const linked = (state.users || []).find(u => u.memberId === m.id);
  const code = memberUnitCode(m.id);
  const superAdmin = isSuperAdmin();
  return `<div class="item member-item">
    <div style="flex:1"><div class="item-title">${safeHtml(m.name)} <span class="pill mini unit-pill">${safeHtml(linked?.role === 'admin' ? '全部单位' : unitLabel(code))}</span>${linked ? '<span class="pill mini">已关联账号</span>' : ''}</div><div class="item-sub">${safeHtml(m.role || '未设置岗位')}</div></div>
    <div class="row wrap user-actions">${superAdmin && !linked ? `<select class="unit-assign" data-member-unit="${m.id}" aria-label="所属单位">${unitAssignOptionsHtml(code)}</select>` : ''}${superAdmin ? `<button class="danger small" data-delete-member="${m.id}">删除</button>` : ''}</div>
  </div>`;
}
function usersAdminTpl() {
  const me = currentUser();
  const superAdmin = isSuperAdmin(me);
  const filter = superAdmin ? (window.__userUnitFilter || 'all') : 'all';
  let list = (state.users || []).filter(u => superAdmin || canManageUser(u, me) || u.id === me.id);
  if (superAdmin && filter !== 'all') list = list.filter(u => (filter === UNIT_NONE ? !normalizeUnitCode(u.unitCode) : normalizeUnitCode(u.unitCode) === filter));
  const order = ['', ...activeUnits().map(u => u.code)];
  list = list.slice().sort((a, b) => {
    const ra = a.role === 'admin' ? 0 : 1, rb = b.role === 'admin' ? 0 : 1;
    const ua = normalizeUnitCode(a.unitCode), ub = normalizeUnitCode(b.unitCode);
    return ra - rb || (order.indexOf(ua) < 0 ? 999 : order.indexOf(ua)) - (order.indexOf(ub) < 0 ? 999 : order.indexOf(ub)) || String(a.displayName || a.username).localeCompare(String(b.displayName || b.username), 'zh-CN');
  });
  const unassigned = (state.users || []).filter(u => u.role !== 'admin' && !normalizeUnitCode(u.unitCode)).length;
  return `<p class="muted">${superAdmin ? '一级管理员可为所有人员分配单位编号、设置二级管理员、重置密码、停用账号或强制下线；永久删除需要二次确认并立即同步云端。已注册的老用户单位编号预留为空，请在此统一分配。' : `可管理 ${safeHtml(unitLabel(me.unitCode))} 的普通用户：重置密码、停用/启用、强制下线。`}</p>
    ${superAdmin ? `<div class="row wrap module-toolbar"><select id="userUnitFilter" class="compact-select" data-user-unit-filter>${unitFilterOptionsHtml(filter)}</select><span class="pill">${list.length} 人</span>${unassigned ? `<button type="button" class="soft small" data-user-filter-none>待分配单位 ${unassigned} 人</button>` : ''}</div>` : ''}
    <div class="list">${list.map(userItem).join('') || '<div class="empty">暂无人员</div>'}</div>`;
}
function unitsAdminTpl() {
  const units = activeUnits();
  const users = state.users || [];
  const none = users.filter(u => u.role !== 'admin' && !normalizeUnitCode(u.unitCode));
  const rows = units.map(u => {
    const us = users.filter(x => normalizeUnitCode(x.unitCode) === u.code);
    const ms = (state.members || []).filter(m => memberUnitCode(m.id) === u.code);
    const admins = us.filter(x => x.role === 'unit_admin').map(x => x.displayName || x.username);
    return `<div class="item"><div style="flex:1"><div class="item-title">${safeHtml(u.code)} ${safeHtml(u.name || '（未命名）')}${u.active === false ? ' <span class="pill mini danger-pill">已停用</span>' : ''}</div><div class="item-sub">${us.length} 个账号 · ${ms.length} 名成员 · 二级管理员：${safeHtml(admins.join('、') || '未设置')}</div></div>
      <div class="row wrap user-actions"><button class="ghost small" data-unit-view="${safeHtml(u.code)}">查看人员</button><button class="ghost small" data-unit-rename="${safeHtml(u.code)}">改名称</button><button class="soft small" data-unit-toggle="${safeHtml(u.code)}">${u.active === false ? '启用' : '停用'}</button><button class="danger small" data-unit-delete="${safeHtml(u.code)}">删除</button></div></div>`;
  }).join('');
  return `<p class="muted">单位编号由一级管理员设置，人员注册时必须填写有效的单位编号；停用后不能再用该编号注册。单位编号设置后不可修改，如需调整请新增编号并重新分配人员。</p>
    <form id="unitForm" class="mini-form"><div class="grid"><div class="field"><label>单位编号</label><input name="code" maxlength="20" placeholder="如 001 或 BJ01" required></div><div class="field"><label>单位名称（可选）</label><input name="name" maxlength="30" placeholder="如 北京分行"></div></div><button class="primary full" type="submit">新增单位</button></form>
    ${none.length ? `<div class="unit-alert">有 <strong>${none.length}</strong> 名已注册人员尚未分配单位编号。<button type="button" class="soft small" data-user-filter-none>去分配</button></div>` : ''}
    <div class="list">${rows || '<div class="empty">尚未设置单位编号，请先新增单位；设置前新用户无法注册。</div>'}</div>`;
}
function userItem(u) {
  const me = currentUser();
  const superAdmin = isSuperAdmin(me);
  const linkedMember = memberById(u.memberId);
  const isSelf = me?.id === u.id;
  const canManage = canManageUser(u, me);
  const code = normalizeUnitCode(u.unitCode);
  const unitText = u.role === 'admin' ? '全部单位' : unitLabel(code);
  return `<div class="item user-item">
    <div style="flex:1">
      <div class="item-title">${safeHtml(u.displayName || u.username)} <span class="pill mini">${roleLabel(u.role)}</span><span class="pill mini unit-pill">${safeHtml(unitText)}</span>${u.active === false ? '<span class="pill mini danger-pill">已停用</span>' : ''}</div>
      <div class="item-sub">账号：${safeHtml(u.username)} · 数据编号：${safeHtml(u.id)} · 成员：${safeHtml(linkedMember?.name || '未关联')}</div>
    </div>
    <div class="row wrap user-actions">
      ${superAdmin && u.role !== 'admin' ? `<select class="unit-assign" data-user-unit="${u.id}" aria-label="所属单位">${unitAssignOptionsHtml(code)}</select>` : ''}
      ${superAdmin && !isSelf ? `<select class="unit-assign" data-user-role="${u.id}" aria-label="账号角色"><option value="user" ${u.role === 'user' ? 'selected' : ''}>普通用户</option><option value="unit_admin" ${u.role === 'unit_admin' ? 'selected' : ''}>二级管理员</option><option value="admin" ${u.role === 'admin' ? 'selected' : ''}>一级管理员</option></select>` : ''}
      ${canManage || isSelf ? `<button class="ghost small" data-reset-password="${u.id}">重置密码</button>` : ''}
      ${canManage && !isSelf ? `<button class="soft small" data-toggle-user="${u.id}">${u.active === false ? '启用' : '停用'}</button><button class="ghost small" data-force-logout-user="${u.id}">强制下线</button>` : ''}
      ${superAdmin && !isSelf ? `<button class="ghost small" data-delete-account-only="${u.id}">仅删除账号</button><button class="danger small" data-delete-account-data="${u.id}">删除账号及数据</button>` : ''}
    </div>
  </div>`;
}
function typeBarChart(items) {
  if (!items.length) return `<div class="empty">本月暂无业绩数据</div>`;
  const showAmount = canViewAnyAmount();
  const max = Math.max(...items.map(x => showAmount ? (typePrice(x.type) === null ? 0 : x.totalPrice) : x.value), 1);
  return `<div class="type-chart">${items.map(x => {
    const priced = typePrice(x.type) !== null;
    const chartValue = showAmount && priced ? x.totalPrice : x.value;
    return `<div class="type-bar-row price-chart-row">
      <div class="type-bar-label" title="${safeHtml(x.type.name)}"><span class="dot" style="background:${x.type.color}"></span><span class="type-bar-name">${safeHtml(x.type.name)}</span></div>
      <div class="type-bar-track" aria-label="${safeHtml(x.type.name)}占比"><span style="width:${Math.max(3, chartValue / max * 100)}%; background:${x.type.color}"></span></div>
      <div class="type-bar-value">${showAmount ? (priced ? money(x.totalPrice) : '待定价') : formatValue(x.value, x.type.unit)}<small>${showAmount ? formatValue(x.value, x.type.unit) : `${x.count} 笔`}</small></div>
    </div>`;
  }).join('')}</div>`;
}
function singleTypeDailyTrend(month, typeId, memberId = currentMemberFilter()) {
  if (!typeId) return `<div class="empty">请选择业绩类型后查看每日趋势</div>`;
  const t = typeById(typeId);
  if (!t) return `<div class="empty">请选择有效的业绩类型</div>`;
  const days = daysInMonth(month);
  const monthRecs = monthRecords(month, memberId);
  const values = Array.from({ length: days }, (_, i) => {
    const day = `${month}-${String(i + 1).padStart(2, '0')}`;
    return monthRecs.filter(r => r.date === day && r.typeId === typeId).reduce((sum, r) => sum + Number(r.value || 0), 0);
  });
  const total = values.reduce((a, b) => a + b, 0);
  const max = Math.max(...values, 1);
  const showAmount = canViewAggregateAmounts(monthRecs.filter(r => r.typeId === typeId));
  return `<div class="trend-head"><div><strong>${safeHtml(t.name)}</strong><div class="muted">本月合计：${formatValue(total, t.unit)}${showAmount ? ` · 总价格：${typePrice(t) === null ? '待定价' : money(total * typePrice(t))}` : ''}</div></div></div>
    <div class="chart scroll-chart">${values.map((v, i) => `<div class="bar" title="${i + 1}日 ${num(v)} ${safeHtml(t.unit)}" style="height:${v ? Math.max(5, v / max * 115) : 3}px; background:${t.color}">${v ? `<em>${num(v)}</em>` : ''}<span>${i + 1}</span></div>`).join('')}</div>`;
}

function parseCloudConfigText(text) {
  const result = {};
  const raw = String(text || '').trim();
  if (!raw) return result;
  try {
    const json = JSON.parse(raw);
    return {
      owner: json.owner || json.username || json.user || json['用户名'] || json['用户名/组织'],
      repo: json.repo || json.repository || json['仓库名'] || json['仓库'],
      branch: json.branch || json['分支'],
      path: json.path || json.filePath || json['同步目录'] || json['数据路径'] || json['路径'],
      token: json.token || json.access_token || json['私人令牌'] || json['令牌']
    };
  } catch {}
  const aliases = {
    owner: ['owner','username','user','用户名','用户名/组织','用户','组织'],
    repo: ['repo','repository','仓库名','仓库'],
    branch: ['branch','分支'],
    path: ['path','filepath','file_path','同步目录','数据路径','路径'],
    token: ['token','access_token','私人令牌','令牌','access token']
  };
  raw.split(/\n|;|；/).forEach(line => {
    const parts = line.split(/[:：=]/);
    if (parts.length < 2) return;
    const key = parts.shift().trim().toLowerCase();
    const value = parts.join('=').trim();
    Object.entries(aliases).forEach(([field, keys]) => {
      if (keys.map(k => k.toLowerCase()).includes(key)) result[field] = value;
    });
  });
  if (!Object.keys(result).length) {
    const parts = raw.split(/[\s,，|]+/).map(x => x.trim()).filter(Boolean);
    if (parts.length >= 5) [result.owner, result.repo, result.branch, result.path, result.token] = parts;
  }
  return result;
}
function fillConfigForm(form, data) {
  ['owner','repo','branch','path','token'].forEach(k => {
    if (data[k] && form?.elements?.[k]) form.elements[k].value = data[k];
  });
}
function readConfigFromForm(form) {
  const fd = new FormData(form);
  return normalizeCloudConfig({
    companyName: String(fd.get('companyName') || '').trim(),
    owner: String(fd.get('owner') || '').trim(),
    repo: String(fd.get('repo') || '').trim(),
    branch: String(fd.get('branch') || 'master').trim(),
    path: String(fd.get('path') || 'data/performance-v14').trim(),
    token: String(fd.get('token') || '').trim()
  });
}
async function pullRemoteForAuth() {
  if (!cloudReady()) { showToast('请先填写并保存云端连接信息'); return false; }
  try {
    showToast('正在校验云端账号数据…');
    const remote = await getRemoteJson(publicFilePath());
    if (!remote) {
      showToast('云端尚未初始化；请使用管理员账号登录后执行初始化');
      return true;
    }
    state = adoptRemoteState(composeStateFromDocuments(remote.data, null, []), state, syncMeta.lastSyncedAt).state;
    saveLocal(false);
    return true;
  } catch (err) {
    console.error(err);
    showToast('云端连接失败，请检查配置、令牌和仓库权限');
    return false;
  }
}
async function saveThenPullPreAuth(form) {
  config = readConfigFromForm(form);
  saveConfig();
  const ok = await pullRemoteForAuth();
  render();
  showToast(ok ? '云端连接成功，可以登录或注册' : '云端连接失败');
}
function bindAuthPage() {
  const preAuthConfigForm = document.getElementById('preAuthConfigForm');
  const importConfigBtn = document.getElementById('importConfigBtn');
  const testCloudBtn = document.getElementById('testCloudBtn');
  if (importConfigBtn) importConfigBtn.onclick = () => {
    const parsed = parseCloudConfigText(document.getElementById('cloudConfigPaste')?.value || '');
    fillConfigForm(preAuthConfigForm, parsed);
    if (Object.keys(parsed).length) showToast('已导入，请检查后保存并拉取');
    else showToast('未识别到配置，请按示例格式粘贴');
  };
  if (preAuthConfigForm) preAuthConfigForm.onsubmit = async e => { e.preventDefault(); await saveThenPullPreAuth(preAuthConfigForm); };
  if (testCloudBtn) testCloudBtn.onclick = async () => { if (preAuthConfigForm) config = readConfigFromForm(preAuthConfigForm); saveConfig(); await pullRemoteForAuth(); render(); };

  const loginForm = document.getElementById('loginForm');
  if (loginForm) loginForm.onsubmit = async e => {
    e.preventDefault();
    const fd = new FormData(loginForm);
    const username = normalizeUsername(fd.get('username'));
    const passwordHash = await hashPassword(fd.get('password'));
    if (!cloudReady()) {
      const bootstrapAdmin = (state.users || []).find(u => u.role === 'admin' && normalizeUsername(u.username) === username && u.active !== false);
      if (!bootstrapAdmin || bootstrapAdmin.passwordHash !== passwordHash) { showToast('统一云端尚未配置，请使用初始管理员账号进入设置'); return; }
      ensureUserMember(bootstrapAdmin);
      saveSession(bootstrapAdmin);
      page = 'settings';
      render();
      showToast('请一次性设置全公司的云端总数据目录');
      return;
    }
    const ok = await pullRemoteForAuth();
    if (!ok) return;
    const user = (state.users || []).find(u => normalizeUsername(u.username) === username && u.active !== false);
    if (!user || user.passwordHash !== passwordHash) { showToast('账号或密码错误'); return; }
    ensureUserMember(user);
    let remoteAccountSession;
    try {
      await flushPendingSessionReleases();
      remoteAccountSession = await claimRemoteAccountSession(user);
    } catch (err) {
      console.error(err);
      showToast(err?.code === 'ACCOUNT_SESSION_CONFLICT' ? err.message : '登录状态写入云端失败，请检查网络后重试');
      return;
    }
    saveLocal(false);
    saveSession(user, remoteAccountSession);
    page = 'home';
    render();
    await pullFromYunduan(false);
    showToast('登录成功，已自动拉取云端最新数据');
  };
  const registerForm = document.getElementById('registerForm');
  if (registerForm) registerForm.onsubmit = async e => {
    e.preventDefault();
    if (!cloudReady()) { showToast('请先连接云端数据'); return; }
    const ok = await pullRemoteForAuth();
    if (!ok) return;
    const fd = new FormData(registerForm);
    const displayName = String(fd.get('displayName') || '').trim();
    const username = normalizeUsername(fd.get('username'));
    const password = String(fd.get('password') || '');
    const confirmPassword = String(fd.get('confirmPassword') || '');
    const inputCode = String(fd.get('registrationCode') || '').trim();
    const unitCode = normalizeUnitCode(fd.get('unitCode'));
    const requiredCode = String(state.registrationCode || '').trim();
    if (!requiredCode) { showToast('管理员尚未设置注册校验码，请联系管理员'); return; }
    if (inputCode !== requiredCode) { showToast('注册校验码不正确，请使用管理员最新设置的校验码'); return; }
    if (!displayName || !username) { showToast('请填写姓名和账号'); return; }
    if (!unitCode) { showToast('请填写单位编号'); return; }
    const liveUnits = activeUnits().filter(u => u.active !== false);
    if (!liveUnits.length) { showToast('总管理员尚未设置单位编号，暂时无法注册，请联系总管理员'); return; }
    if (!liveUnits.some(u => u.code === unitCode)) { showToast('单位编号不存在或已停用，请向总管理员确认'); return; }
    if (password.length < 4) { showToast('密码至少 4 位'); return; }
    if (password !== confirmPassword) { showToast('两次密码不一致'); return; }
    if ((state.users || []).some(u => normalizeUsername(u.username) === username)) { showToast('该账号已存在'); return; }
    const memberId = uid();
    const now = new Date().toISOString();
    const user = {
      id: uid(),
      username,
      displayName,
      role: 'user',
      unitCode,
      memberId,
      passwordHash: await hashPassword(password),
      active: true,
      createdAt: now,
      updatedAt: now
    };
    const member = { id: memberId, name: displayName, role: '成员', unitCode, active: true, createdAt: now, updatedAt: now };
    try {
      await registerUserOnRemote(user, member);
    } catch (err) {
      console.error(err);
      showToast(String(err?.message || '').includes('已存在') ? '该账号已存在' : String(err?.message || '').includes('单位编号') ? String(err.message) : '注册写入云端失败，请稍后重试');
      return;
    }
    let remoteAccountSession;
    try {
      remoteAccountSession = await claimRemoteAccountSession(user);
    } catch (err) {
      console.error(err);
      showToast(err?.code === 'ACCOUNT_SESSION_CONFLICT' ? err.message : '账号已注册，但登录状态写入失败，请返回登录页重试');
      return;
    }
    state.users.push(user);
    state.members.push(member);
    saveLocal(false);
    saveSession(user, remoteAccountSession);
    page = 'home';
    await pullFromYunduan(false);
    render();
    showToast('注册成功，已建立个人独立数据文件');
  };
}

/* v22 记录、日报与月报统一圆角灵动控件 */
function closeSmartSelects(except = null) {
  document.querySelectorAll('.smart-select.is-open').forEach(wrapper => {
    if (wrapper === except) return;
    wrapper.classList.remove('is-open', 'opens-up', 'is-selecting');
    wrapper.querySelector('.smart-select-trigger')?.setAttribute('aria-expanded', 'false');
  });
}
function smartSelectCurrentOption(select) {
  return [...(select?.options || [])].find(option => option.value === select.value) || select?.options?.[select?.selectedIndex] || null;
}
function positionSmartMenu(wrapper, trigger, menu) {
  // 菜单默认靠右对齐，放在屏幕左侧的下拉框上会伸出屏幕；这里按触发按钮和屏幕边界重新计算左边距
  menu.style.left = ''; menu.style.right = '';
  const vw = document.documentElement.clientWidth || window.innerWidth;
  const margin = 12;
  const tr = trigger.getBoundingClientRect();
  const wr = wrapper.getBoundingClientRect();
  const mw = Math.min(menu.getBoundingClientRect().width || menu.offsetWidth || 260, vw - margin * 2);
  const left = Math.max(margin, Math.min(tr.left, vw - mw - margin));
  menu.style.left = `${Math.round(left - wr.left)}px`;
  menu.style.right = 'auto';
}
function enhanceSelectControl(select, { icon = '选', compact = false, wideMenu = false, menuLabel = '请选择' } = {}) {
  if (!select || select.dataset.smartEnhanced === 'true') return;
  select.dataset.smartEnhanced = 'true';
  const wrapper = document.createElement('div');
  wrapper.className = `smart-select${compact || select.classList.contains('compact-select') ? ' smart-select-compact' : ''}${wideMenu ? ' smart-select-wide-menu' : ''}`;
  select.parentNode.insertBefore(wrapper, select);
  wrapper.appendChild(select);
  select.classList.add('smart-select-native');

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'smart-select-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.innerHTML = `<span class="smart-select-leading" aria-hidden="true"></span><span class="smart-select-value"></span><span class="smart-select-arrow" aria-hidden="true"><i></i><i></i></span>`;
  trigger.querySelector('.smart-select-leading').textContent = icon;

  const menu = document.createElement('div');
  menu.className = 'smart-select-menu';
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-label', menuLabel);
  wrapper.append(trigger, menu);

  const sync = () => {
    const selected = smartSelectCurrentOption(select);
    const valueNode = trigger.querySelector('.smart-select-value');
    valueNode.textContent = selected?.textContent?.trim() || menuLabel;
    valueNode.classList.toggle('is-placeholder', !select.value || !!selected?.disabled);
    [...menu.querySelectorAll('.smart-select-option')].forEach(option => {
      const active = option.dataset.value === select.value;
      option.classList.toggle('is-selected', active);
      option.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  };
  const rebuild = () => {
    menu.innerHTML = '';
    [...select.options].forEach((nativeOption, index) => {
      const option = document.createElement('button');
      option.type = 'button';
      option.className = 'smart-select-option';
      option.dataset.value = nativeOption.value;
      option.setAttribute('role', 'option');
      option.disabled = nativeOption.disabled;
      option.innerHTML = `<span class="smart-option-index"></span><span class="smart-option-copy"></span><span class="smart-option-check" aria-hidden="true">✓</span>`;
      option.querySelector('.smart-option-index').textContent = nativeOption.disabled ? '·' : String(index + 1).padStart(2, '0');
      const optionCopy = option.querySelector('.smart-option-copy');
      optionCopy.textContent = nativeOption.textContent.trim();
      optionCopy.title = nativeOption.textContent.trim();
      option.onclick = event => {
        event.stopPropagation();
        if (nativeOption.disabled) return;
        if (select.value === nativeOption.value) {
          closeSmartSelects();
          trigger.focus({ preventScroll: true });
          return;
        }
        option.classList.add('is-choosing');
        wrapper.classList.add('is-selecting');
        select.value = nativeOption.value;
        sync();
        window.setTimeout(() => {
          closeSmartSelects();
          select.dispatchEvent(new Event('change', { bubbles: true }));
          trigger.focus({ preventScroll: true });
        }, 110);
      };
      option.onkeydown = event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const options = [...menu.querySelectorAll('.smart-select-option:not(:disabled)')];
          const position = options.indexOf(option);
          const delta = event.key === 'ArrowDown' ? 1 : -1;
          options[(position + delta + options.length) % options.length]?.focus();
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          closeSmartSelects();
          trigger.focus({ preventScroll: true });
        }
      };
      menu.appendChild(option);
    });
    sync();
  };
  trigger.onclick = event => {
    event.stopPropagation();
    const willOpen = !wrapper.classList.contains('is-open');
    closeSmartSelects(wrapper);
    document.querySelectorAll('[data-module-dropdown].is-open').forEach(dropdown => {
      dropdown.classList.remove('is-open');
      dropdown.closest('.module-hub')?.classList.remove('dropdown-open');
      dropdown.querySelector('[data-module-trigger]')?.setAttribute('aria-expanded', 'false');
    });
    if (!willOpen) {
      wrapper.classList.remove('is-open', 'opens-up');
      trigger.setAttribute('aria-expanded', 'false');
      return;
    }
    wrapper.classList.add('is-open');
    trigger.setAttribute('aria-expanded', 'true');
    positionSmartMenu(wrapper, trigger, menu);
    const rect = trigger.getBoundingClientRect();
    const estimated = Math.min(menu.scrollHeight || 260, 330);
    wrapper.classList.toggle('opens-up', window.innerHeight - rect.bottom < estimated + 18 && rect.top > estimated);
    window.setTimeout(() => menu.querySelector('.smart-select-option.is-selected:not(:disabled)')?.focus({ preventScroll: true }), 35);
  };
  menu.onclick = event => event.stopPropagation();
  select.addEventListener('change', sync);
  select.__refreshSmartSelect = rebuild;
  rebuild();
}
function refreshEnhancedSelect(select) { select?.__refreshSmartSelect?.(); }

function parseTemporalValue(value, mode = 'date') {
  const fallback = new Date();
  const parts = String(value || '').split('-').map(Number);
  const year = parts[0] || fallback.getFullYear();
  const month = Math.min(12, Math.max(1, parts[1] || fallback.getMonth() + 1));
  const day = mode === 'month' ? 1 : Math.min(31, Math.max(1, parts[2] || fallback.getDate()));
  return { year, month, day };
}
function temporalDisplay(value, mode = 'date') {
  if (!value) return mode === 'month' ? '请选择月份' : '请选择日期';
  const { year, month, day } = parseTemporalValue(value, mode);
  return mode === 'month' ? `${year}年${month}月` : `${year}年${month}月${day}日`;
}
function temporalValue(year, month, day = 1, mode = 'date') {
  const y = String(year).padStart(4, '0');
  const m = String(month).padStart(2, '0');
  return mode === 'month' ? `${y}-${m}` : `${y}-${m}-${String(day).padStart(2, '0')}`;
}
function closeTemporalPicker(immediate = false) {
  const overlay = document.querySelector('.temporal-picker-overlay');
  if (!overlay) return;
  overlay.classList.add('is-closing');
  document.body.classList.remove('temporal-picker-open');
  const remove = () => { overlay.remove(); if (window.__activeTemporalPicker === overlay) window.__activeTemporalPicker = null; };
  if (immediate) remove(); else window.setTimeout(remove, 180);
}
function openTemporalPicker(input, mode = 'date', title = '') {
  if (!input) return;
  closeSmartSelects();
  closeTemporalPicker(true);
  const selected = parseTemporalValue(input.value, mode);
  const today = parseTemporalValue(mode === 'month' ? monthStr() : todayStr(), mode);
  let viewYear = selected.year;
  let viewMonth = selected.month;
  const overlay = document.createElement('div');
  overlay.className = `temporal-picker-overlay temporal-${mode}`;
  overlay.innerHTML = `<div class="temporal-picker-backdrop"></div><section class="temporal-picker-sheet" role="dialog" aria-modal="true"><div class="temporal-picker-handle" aria-hidden="true"></div><div class="temporal-picker-title"><div><small>${mode === 'month' ? '月份选择' : '日期选择'}</small><strong></strong></div><button type="button" class="temporal-picker-close" aria-label="关闭">×</button></div><div class="temporal-picker-navigation"><button type="button" data-picker-prev aria-label="上一个">‹</button><strong data-picker-heading></strong><button type="button" data-picker-next aria-label="下一个">›</button></div><div class="temporal-picker-content"></div><div class="temporal-picker-footer"><button type="button" class="ghost small" data-picker-cancel>取消</button><button type="button" class="soft small" data-picker-today>${mode === 'month' ? '本月' : '今天'}</button></div></section>`;
  overlay.querySelector('.temporal-picker-title strong').textContent = title || (mode === 'month' ? '选择统计月份' : '选择日期');
  document.body.appendChild(overlay);
  document.body.classList.add('temporal-picker-open');
  window.__activeTemporalPicker = overlay;
  requestAnimationFrame(() => overlay.classList.add('is-visible'));

  const commit = value => {
    input.value = value;
    input.__refreshTemporal?.();
    const sheet = overlay.querySelector('.temporal-picker-sheet');
    sheet?.classList.add('is-confirming');
    window.setTimeout(() => {
      closeTemporalPicker();
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, 105);
  };
  const renderPicker = () => {
    const heading = overlay.querySelector('[data-picker-heading]');
    const content = overlay.querySelector('.temporal-picker-content');
    if (mode === 'month') {
      heading.textContent = `${viewYear}年`;
      content.innerHTML = `<div class="month-picker-grid">${Array.from({ length: 12 }, (_, index) => {
        const month = index + 1;
        const value = temporalValue(viewYear, month, 1, 'month');
        const selectedClass = value === input.value ? ' is-selected' : '';
        const todayClass = viewYear === today.year && month === today.month ? ' is-today' : '';
        return `<button type="button" class="month-picker-cell${selectedClass}${todayClass}" data-picker-value="${value}"><span>${month}月</span><small>${['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'][index]}</small></button>`;
      }).join('')}</div>`;
    } else {
      heading.textContent = `${viewYear}年${viewMonth}月`;
      const firstWeekday = new Date(viewYear, viewMonth - 1, 1).getDay();
      const days = new Date(viewYear, viewMonth, 0).getDate();
      const cells = [];
      for (let i = 0; i < firstWeekday; i++) cells.push('<span class="date-picker-cell is-empty"></span>');
      for (let day = 1; day <= days; day++) {
        const value = temporalValue(viewYear, viewMonth, day, 'date');
        const selectedClass = value === input.value ? ' is-selected' : '';
        const todayClass = viewYear === today.year && viewMonth === today.month && day === today.day ? ' is-today' : '';
        cells.push(`<button type="button" class="date-picker-cell${selectedClass}${todayClass}" data-picker-value="${value}"><span>${day}</span></button>`);
      }
      content.innerHTML = `<div class="date-picker-weekdays">${['日','一','二','三','四','五','六'].map(day => `<span>${day}</span>`).join('')}</div><div class="date-picker-grid">${cells.join('')}</div>`;
    }
    content.querySelectorAll('[data-picker-value]').forEach(button => button.onclick = () => commit(button.dataset.pickerValue));
  };
  overlay.querySelector('[data-picker-prev]').onclick = () => {
    if (mode === 'month') viewYear -= 1;
    else { viewMonth -= 1; if (viewMonth < 1) { viewMonth = 12; viewYear -= 1; } }
    renderPicker();
  };
  overlay.querySelector('[data-picker-next]').onclick = () => {
    if (mode === 'month') viewYear += 1;
    else { viewMonth += 1; if (viewMonth > 12) { viewMonth = 1; viewYear += 1; } }
    renderPicker();
  };
  overlay.querySelector('[data-picker-today]').onclick = () => commit(mode === 'month' ? monthStr() : todayStr());
  overlay.querySelector('[data-picker-cancel]').onclick = () => closeTemporalPicker();
  overlay.querySelector('.temporal-picker-close').onclick = () => closeTemporalPicker();
  overlay.querySelector('.temporal-picker-backdrop').onclick = () => closeTemporalPicker();
  overlay.querySelector('.temporal-picker-sheet').onclick = event => event.stopPropagation();
  renderPicker();
}
function enhanceTemporalControl(input, { mode = input?.type === 'month' ? 'month' : 'date', title = '', compact = false } = {}) {
  if (!input || input.dataset.temporalEnhanced === 'true') return;
  input.dataset.temporalEnhanced = 'true';
  const wrapper = document.createElement('div');
  wrapper.className = `smart-temporal${compact ? ' smart-temporal-compact' : ''}`;
  input.parentNode.insertBefore(wrapper, input);
  wrapper.appendChild(input);
  input.classList.add('smart-temporal-native');
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'smart-temporal-trigger';
  trigger.innerHTML = `<span class="smart-temporal-icon" aria-hidden="true">${mode === 'month' ? '月' : '日'}</span><span class="smart-temporal-copy"><small>${mode === 'month' ? '统计月份' : '选择日期'}</small><strong></strong></span><span class="smart-temporal-arrow" aria-hidden="true">›</span>`;
  wrapper.appendChild(trigger);
  const sync = () => { trigger.querySelector('strong').textContent = temporalDisplay(input.value, mode); };
  trigger.onclick = event => { event.stopPropagation(); openTemporalPicker(input, mode, title); };
  input.addEventListener('change', sync);
  input.__refreshTemporal = sync;
  sync();
}
function refreshTemporalControl(input) { input?.__refreshTemporal?.(); }
function enhanceReportControls() {
  document.querySelectorAll('[data-unit-filter]').forEach(el => enhanceSelectControl(el, { icon: '单', compact: true, wideMenu: true, menuLabel: '选择单位' }));
  enhanceSelectControl(document.getElementById('recordMemberSelect'), { icon: '人', menuLabel: '选择记录成员' });
  enhanceSelectControl(document.getElementById('recordTypeSelect'), { icon: '类', menuLabel: '选择业绩类型' });
  enhanceSelectControl(document.getElementById('dayMemberFilter'), { icon: '人', compact: true, wideMenu: true, menuLabel: '选择日报成员' });
  enhanceSelectControl(document.getElementById('monthMemberFilter'), { icon: '人', compact: true, wideMenu: true, menuLabel: '选择月报成员' });
  enhanceSelectControl(document.getElementById('trendTypePicker'), { icon: '趋', menuLabel: '选择趋势业绩类型' });
  enhanceTemporalControl(document.getElementById('recordDatePicker'), { mode: 'date', title: '选择业绩记录日期' });
  enhanceTemporalControl(document.getElementById('dayPicker'), { mode: 'date', title: '选择日报日期', compact: true });
  enhanceTemporalControl(document.getElementById('monthPicker'), { mode: 'month', title: '选择月报月份', compact: true });
}

function bindPage() {
  document.querySelectorAll('[data-page-jump]').forEach(b => b.onclick = () => {
    page = b.dataset.pageJump;
    if (b.dataset.moduleOpen) { window.__moduleViews = { ...(window.__moduleViews || {}), [page]: b.dataset.moduleOpen }; }
    render();
  });
  const closeModuleDropdowns = except => {
    document.querySelectorAll('[data-module-dropdown].is-open').forEach(dropdown => {
      if (dropdown === except) return;
      dropdown.classList.remove('is-open');
      dropdown.closest('.module-hub')?.classList.remove('dropdown-open');
      dropdown.querySelector('[data-module-trigger]')?.setAttribute('aria-expanded', 'false');
    });
  };
  document.querySelectorAll('.module-tabs').forEach(t=>{t.scrollLeft=Number((window.__moduleScroll||{})[page]||0);});
  document.querySelectorAll('[data-module-tab]').forEach(btn=>{
    btn.onclick=()=>{
      const target=btn.dataset.modulePage||page;
      const next=btn.dataset.moduleTab;
      if(!next||moduleView(target)===next)return;
      window.__moduleScroll={...(window.__moduleScroll||{}),[target]:btn.closest('.module-tabs')?.scrollLeft||0};
      window.__moduleViews={...(window.__moduleViews||{}),[target]:next};
      render();
    };
  });
  document.querySelectorAll('[data-module-dropdown]').forEach(dropdown => {
    const trigger = dropdown.querySelector('[data-module-trigger]');
    const menu = dropdown.querySelector('[data-module-menu]');
    if (!trigger || !menu) return;
    trigger.onclick = event => {
      event.stopPropagation();
      closeSmartSelects();
      const willOpen = !dropdown.classList.contains('is-open');
      closeModuleDropdowns(dropdown);
      dropdown.classList.toggle('is-open', willOpen);
      dropdown.closest('.module-hub')?.classList.toggle('dropdown-open', willOpen);
      trigger.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
      if (willOpen) {
        const selectedOption = dropdown.querySelector('[data-module-option].is-selected');
        selectedOption?.focus({ preventScroll: true });
      }
    };
    menu.onclick = event => event.stopPropagation();
    dropdown.querySelectorAll('[data-module-option]').forEach(option => {
      option.onclick = event => {
        event.stopPropagation();
        const modulePage = dropdown.dataset.modulePage || page;
        const nextValue = option.dataset.moduleValue || '';
        const currentValue = String((window.__moduleViews || {})[modulePage] || '');
        if (!nextValue || nextValue === currentValue) {
          dropdown.classList.remove('is-open');
          dropdown.closest('.module-hub')?.classList.remove('dropdown-open');
          trigger.setAttribute('aria-expanded', 'false');
          trigger.focus({ preventScroll: true });
          return;
        }
        option.classList.add('is-choosing');
        dropdown.classList.add('is-selecting');
        window.__moduleViews = { ...(window.__moduleViews || {}), [modulePage]: nextValue };
        window.setTimeout(() => {
          render();
          try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch { window.scrollTo(0, 0); }
        }, 105);
      };
      option.onkeydown = event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const options = [...dropdown.querySelectorAll('[data-module-option]')];
          const index = options.indexOf(option);
          const delta = event.key === 'ArrowDown' ? 1 : -1;
          options[(index + delta + options.length) % options.length]?.focus();
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          dropdown.classList.remove('is-open');
          dropdown.closest('.module-hub')?.classList.remove('dropdown-open');
          trigger.setAttribute('aria-expanded', 'false');
          trigger.focus({ preventScroll: true });
        }
      };
    });
  });
  document.onclick = event => {
    if (!event.target.closest('[data-module-dropdown]')) closeModuleDropdowns();
    if (!event.target.closest('.smart-select')) closeSmartSelects();
  };
  document.onkeydown = event => {
    if (event.key === 'Escape') {
      closeModuleDropdowns();
      closeSmartSelects();
      closeTemporalPicker();
    }
  };
  ['homeMemberFilter', 'dayMemberFilter', 'monthMemberFilter'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.onchange = e => { window.__memberFilter = e.target.value; render(); };
  });
  document.querySelectorAll('[data-unit-filter]').forEach(el => el.onchange = e => { window.__unitFilter = e.target.value; window.__memberFilter = 'all'; render(); });
  document.querySelectorAll('[data-user-unit-filter]').forEach(el => el.onchange = e => { window.__userUnitFilter = e.target.value; render(); });
  document.querySelectorAll('[data-user-filter-none]').forEach(b => b.onclick = () => { window.__userUnitFilter = UNIT_NONE; window.__moduleViews = { ...(window.__moduleViews || {}), settings: 'users' }; page = 'settings'; render(); });
  document.querySelectorAll('[data-unit-focus]').forEach(b => b.onclick = () => { window.__unitFilter = b.dataset.unitFocus; window.__memberFilter = 'all'; window.__moduleViews = { ...(window.__moduleViews || {}), [page]: 'members' }; render(); window.scrollTo(0, 0); });
  const coreSummaryDatePicker = document.getElementById('coreSummaryDatePicker');
  if (coreSummaryDatePicker) coreSummaryDatePicker.onchange = e => { window.__coreSummaryDate = e.target.value || todayStr(); render(); };
  restoreRecordDraft();
  const recordMemberSelect = document.getElementById('recordMemberSelect');
  const recordTypeSelect = document.getElementById('recordTypeSelect');
  const updateRecordPriceHint = () => {
    const hint = document.getElementById('recordPriceHint');
    const t = typeById(recordTypeSelect?.value || '');
    if (hint) hint.textContent = !canViewAnyAmount() ? '管理员已隐藏金额信息；业绩数量仍可正常上报' : (t ? `当前单价：${typePrice(t) === null ? '待管理员定价，保存后暂不计入金额' : priceLabel(t)}` : '请选择业绩类型查看单价');
  };
  if (recordMemberSelect && recordTypeSelect) recordMemberSelect.onchange = e => {
    snapshotRecordDraft();
    recordTypeSelect.innerHTML = typeSelectOptions('', e.target.value, true, true);
    refreshEnhancedSelect(recordTypeSelect);
    const poolHintEl = document.getElementById('recordPoolHintText'); if (poolHintEl) poolHintEl.textContent = typePoolHintText(e.target.value);
    updateRecordPriceHint();
    snapshotRecordDraft();
  };
  if (recordTypeSelect) { recordTypeSelect.onchange = () => { updateRecordPriceHint(); snapshotRecordDraft(); }; updateRecordPriceHint(); }
  const recordForm = document.getElementById('recordForm');
  if (recordForm) {
    recordForm.addEventListener('input', snapshotRecordDraft);
    recordForm.addEventListener('change', snapshotRecordDraft);
    recordForm.onsubmit = e => {
    e.preventDefault();
    if (!requireAuth('请先登录后再记录业绩')) return;
    const fd = new FormData(recordForm);
    const user = currentUser();
    const memberId = isManager(user) ? String(fd.get('memberId') || '') : user.memberId;
    if (!inManagedScope(memberId, user)) { showToast('无权为该成员记录业绩'); return; }
    const typeId = String(fd.get('typeId') || '');
    const selectedType = typeById(typeId);
    if (!canMemberUseType(selectedType, memberId)) { showToast('请选择该成员可用的业绩类型'); return; }
    const now = new Date().toISOString();
    state.records.push({
      id: uid(),
      memberId,
      typeId,
      value: Number(fd.get('value')),
      date: fd.get('date') || todayStr(),
      remark: fd.get('remark'),
      createdAt: now,
      updatedAt: now,
      createdBy: user.id,
      reviewStatus: selectedType.reviewRequired ? 'pending' : 'approved',
      reviewedAt: '', reviewedBy: ''
    });
    saveLocal();
    showToast('已保存，正在自动安全同步');
    clearRecordDraft();
    recordForm.reset();
    if (recordForm.memberId) recordForm.memberId.value = defaultRecordMemberId(user);
    if (recordTypeSelect) recordTypeSelect.innerHTML = typeSelectOptions('', defaultRecordMemberId(user), true, true);
    { const poolHintEl = document.getElementById('recordPoolHintText'); if (poolHintEl) poolHintEl.textContent = typePoolHintText(defaultRecordMemberId(user)); }
    refreshEnhancedSelect(recordMemberSelect);
    refreshEnhancedSelect(recordTypeSelect);
    updateRecordPriceHint();
    recordForm.date.value = todayStr();
    refreshTemporalControl(recordForm.date);
  };
  }
  const dayPicker = document.getElementById('dayPicker');
  if (dayPicker) dayPicker.onchange = e => { window.__selectedDate = e.target.value; render(); };
  const monthPicker = document.getElementById('monthPicker');
  if (monthPicker) monthPicker.onchange = e => { window.__selectedMonth = e.target.value; render(); };
  const trendTypePicker = document.getElementById('trendTypePicker');
  if (trendTypePicker) trendTypePicker.onchange = e => { window.__selectedTypeId = e.target.value; render(); };
  enhanceReportControls();
  document.querySelectorAll('[data-delete-record]').forEach(b => b.onclick = () => {
    const rec = state.records.find(r => r.id === b.dataset.deleteRecord);
    if (!rec || !canAccessRecord(rec)) { showToast('无权限删除该记录'); return; }
    if (!confirm('确定删除这条记录？')) return;
    const deletedAt = new Date().toISOString();
    state.records = state.records.filter(r => r.id !== b.dataset.deleteRecord);
    state.deletedRecords = mergeLatestById(state.deletedRecords || [], [{ id: rec.id, memberId: rec.memberId, deletedAt, deletedBy: currentUser()?.id || '' }]);
    saveLocal(); render();
  });
  document.querySelectorAll('[data-promote-type]').forEach(b => b.onclick = () => {
    if (!isAdmin()) { showToast('只有管理员可以转换公共业绩类型'); return; }
    const t = typeById(b.dataset.promoteType);
    if (!t || isGlobalType(t)) return;
    const oldOwnerId = typeOwnerId(t);
    const oldOwner = typeOwnerName(t);
    const existing = findGlobalTypeByName(t.name);
    const mergeText = existing && existing.id !== t.id ? `系统已存在同名公共类型“${existing.name}”，转换时将合并记录并保留公共类型定价。` : '转换后该类别将对所有成员开放，原有记录和定价保持不变。';
    if (!confirm(`确定将“${t.name}”（原归属：${oldOwner}）转为公共业绩类型？\n\n${mergeText}`)) return;
    const now = new Date().toISOString();
    if (existing && existing.id !== t.id) {
      if (typePrice(existing) === null && typePrice(t) !== null) {
        existing.price = typePrice(t);
        existing.pricingUpdatedAt = now;
        existing.pricingUpdatedBy = currentUser()?.id || '';
      }
      state.records = (state.records || []).map(r => r.typeId === t.id ? { ...r, typeId: existing.id, updatedAt: now } : r);
      state.coreSummaries = (state.coreSummaries || []).map(g => ({ ...g, typeIds: Array.from(new Set((g.typeIds || []).map(id => id === t.id ? existing.id : id))), updatedAt: now, updatedBy: currentUser()?.id || '' }));
      t.active = false;
      t.mergedIntoTypeId = existing.id;
      t.promotedFromMemberId = oldOwnerId;
      t.promotedAt = now;
      t.updatedAt = now;
      saveLocal(); render(); showToast(`已合并到公共类型“${existing.name}”`);
      return;
    }
    const publicCount = typesForOwnerCount(state.types, 'global');
    t.ownerMemberId = 'global';
    t.scope = 'global';
    t.sortOrder = publicCount + 1;
    t.promotedFromMemberId = oldOwnerId;
    t.promotedAt = now;
    t.promotedBy = currentUser()?.id || '';
    t.updatedAt = now;
    reconcileStateGlobalTypes();
    saveLocal(); render(); showToast(`“${t.name}”已转为公共业绩类型`);
  });
  document.querySelectorAll('[data-delete-type]').forEach(b => b.onclick = () => {
    const t = typeById(b.dataset.deleteType);
    if (!t) return;
    if (!isAdmin() && typeOwnerId(t) !== currentUser()?.memberId) { showToast('只能删除自己的业绩类型'); return; }
    if (!isAdmin() && (typePrice(t) !== null || (state.coreSummaries || []).some(g => (g.typeIds || []).includes(t.id)))) { showToast('该类型已由管理员定价或纳入核心汇总，不能由用户删除'); return; }
    const existingRecordCount = (state.records || []).filter(r => r.typeId === b.dataset.deleteType).length;
    if (!isAdmin() && existingRecordCount) { showToast('该类型已有记录，不能由普通用户删除'); return; }
    const confirmText = isAdmin()
      ? `确定删除业绩类型“${t.name}”吗？\n\n删除后该类型不再出现在后续录入选项中；已有 ${existingRecordCount} 笔历史记录、历史月报数据、单价及占比计算依据均不会删除。`
      : '确定删除该业绩类型？';
    if (!confirm(confirmText)) return;
    const deletedAt = new Date().toISOString();
    t.active = false;
    t.deletedAt = deletedAt;
    t.deletedBy = currentUser()?.id || '';
    t.updatedAt = deletedAt;
    state.coreSummaries = (state.coreSummaries || []).map(g => ({ ...g, typeIds: (g.typeIds || []).filter(id => id !== b.dataset.deleteType), updatedAt: deletedAt, updatedBy: currentUser()?.id || '' }));
    saveLocal(); render();
    showToast(existingRecordCount ? `类型已删除，${existingRecordCount} 笔历史业绩数据已保留` : '业绩类型已删除');
  });
  document.querySelectorAll('[data-review-type]').forEach(b=>b.onclick=()=>{if(!isAdmin())return;const t=typeById(b.dataset.reviewType);if(!t)return;t.reviewRequired=!t.reviewRequired;t.updatedAt=new Date().toISOString();saveLocal();render();showToast(t.reviewRequired?'该类型的新记录需要管理员二次审核':'已关闭该类型的新记录审核');});
  document.querySelectorAll('[data-price-type]').forEach(b => b.onclick = () => {
    if (!isAdmin()) { showToast('只有管理员可以设置业绩单价'); return; }
    const t = typeById(b.dataset.priceType);
    if (!t) return;
    const current = typePrice(t);
    const input = prompt(`请设置“${t.name}”每 ${t.unit || '单位'} 的单价（元）`, current === null ? '' : String(current));
    if (input === null) return;
    const value = Number(String(input).trim());
    if (!Number.isFinite(value) || value < 0) { showToast('请输入大于或等于 0 的有效单价'); return; }
    t.price = value;
    t.pricingUpdatedAt = new Date().toISOString();
    t.pricingUpdatedBy = currentUser()?.id || '';
    t.updatedAt = t.pricingUpdatedAt;
    saveLocal(); render(); showToast(`已将 ${t.name} 单价设置为 ${money(value)}`);
  });
  document.querySelectorAll('[data-delete-member]').forEach(b => b.onclick = async () => {
    if (!isAdmin()) { showToast('只有管理员可以维护成员'); return; }
    const id = b.dataset.deleteMember;
    const member = state.members.find(m => m.id === id);
    if (!member) return;
    if (state.users.some(u => u.memberId === id)) {
      showToast('该成员关联登录账号：请到「用户账号管理」选择「账号及全部数据永久删除」'); return;
    }
    if (state.members.length <= 1) { showToast('至少保留一名成员'); return; }
    const recordCount = state.records.filter(r => r.memberId === id).length;
    const message = recordCount
      ? `确定永久删除成员「${member.name}」及其 ${recordCount} 条历史业绩记录？此操作会同步到云端且不可恢复，建议先备份。`
      : `确定从本机与云端永久删除成员「${member.name}」？`;
    if (!confirm(message)) return;
    if (recordCount && !confirm('再次确认：该成员历史业绩将不再出现在记录和汇总里。确定继续？')) return;
    const deletedAt = new Date().toISOString(), deletedBy = currentUser()?.id || '';
    const removedRecords = state.records.filter(r => r.memberId === id);
    state.deletedRecords = mergeDeletionTombstones(state.deletedRecords || [],
      removedRecords.map(r => ({ id: r.id, memberId: id, deletedAt, updatedAt: deletedAt, deletedBy })));
    state.records = state.records.filter(r => r.memberId !== id);
    state.deletedMembers = mergeDeletionTombstones(state.deletedMembers || [],
      [{ id, deletedAt, updatedAt: deletedAt, deletedBy }]);
    state.members = state.members.filter(m => m.id !== id);
    const removedTypeIds = state.types.filter(t => !isGlobalType(t) && typeOwnerId(t) === id).map(t => t.id);
    state.types = state.types.filter(t => !removedTypeIds.includes(t.id));
    if (window.__memberFilter === id) window.__memberFilter = 'all';
    saveLocal(); render();
    // Persist deletion tombstones to public.json; otherwise cloud merge resurrects members.
    if (cloudReady() && navigator.onLine !== false) {
      try {
        const synced = await pushToYunduan(false);
        if (!synced) { showToast('本地已删除；云端暂未完成同步，请联网后执行安全同步'); return; }
        // Orphan synthetic user documents are no longer included in reads.
        // Remove their file too to avoid retaining a deleted person's old records.
        await deleteRemoteJson(userFilePath(syntheticOwnerForMember(member)));
        showToast('成员及历史记录已从本机与云端删除');
      } catch (err) { console.error(err); showToast('成员已从列表删除；云端清理未完成，请检查网络后重试'); }
    } else { showToast('本地删除完成；联网后请执行安全同步以更新云端'); }
  });
  const addTypeBtn = document.getElementById('addTypeBtn');
  if (addTypeBtn) addTypeBtn.onclick = () => {
    const user = currentUser();
    const nameInput = prompt(isAdmin(user) ? '请输入公共业绩类型名称，例如：养老金账户' : '请输入业绩类型名称，系统会先核对管理员公共类型');
    const name = String(nameInput || '').trim();
    if (!name) return;
    const globalMatch = findGlobalTypeByName(name);
    if (!isAdmin(user) && globalMatch) {
      addToTypePoolIfConfigured(user.memberId, globalMatch.id);
      saveLocal(); render();
      showToast(`已匹配管理员类型“${globalMatch.name}”，将直接使用公共类型及其定价`);
      return;
    }
    if (isAdmin(user) && globalMatch) { showToast('已存在同名公共业绩类型'); return; }
    const ownerMemberId = isAdmin(user) ? 'global' : user.memberId;
    const ownMatch = (state.types || []).find(t => t.active !== false && typeOwnerId(t) === ownerMemberId && canonicalTypeName(t.name) === canonicalTypeName(name));
    if (ownMatch) { showToast('已存在同名业绩类型'); return; }
    const unit = String(prompt('请输入单位：万元 / 元 / 笔 / 户 / 张 / 次 / 件 / 份', '笔') || '笔').trim() || '笔';
    let price = null;
    if (isAdmin(user)) {
      const priceInput = prompt(`请输入“${name}”每 ${unit} 的单价（元），也可留空稍后设置`, '');
      if (priceInput !== null && String(priceInput).trim() !== '') {
        const parsed = Number(priceInput);
        if (!Number.isFinite(parsed) || parsed < 0) { showToast('单价格式无效，已取消新增'); return; }
        price = parsed;
      }
    }
    const sameOwnerTypes = typesForOwnerCount(state.types, ownerMemberId);
    const createdAt = new Date().toISOString();
    const newType = { id: uid(), name, unit, price, color: COLORS[state.types.length % COLORS.length], active: true, sortOrder: sameOwnerTypes + 1, ownerMemberId, scope: isAdmin(user) ? 'global' : 'private', createdBy: user.id, createdAt, updatedAt: createdAt, pricingUpdatedAt: price === null ? '' : createdAt, pricingUpdatedBy: price === null ? '' : user.id };
    state.types.push(newType);
    if (isAdmin(user)) reconcileStateGlobalTypes();
    addToTypePoolIfConfigured(user.memberId, newType.id);
    saveLocal(); render();
    showToast(isAdmin(user) ? '公共业绩类型已新增' : '个人业绩类型已新增，等待管理员定价');
  };
  const keepScrollRender = () => { const y = window.scrollY; render(); window.scrollTo(0, y); };
  document.querySelectorAll('[data-pool-toggle]').forEach(b => b.onclick = () => {
    const user = currentUser(); if (!user) return;
    const t = typeById(b.dataset.poolToggle);
    if (!t || t.active === false || !canMemberUseType(t, user.memberId)) { showToast('该类型暂不可选，需转为公共类型后才能使用'); return; }
    const ids = typePoolTypes(user.memberId).map(x => x.id);
    const has = ids.includes(t.id);
    setTypePool(user.memberId, has ? ids.filter(id => id !== t.id) : [...ids, t.id]);
    saveLocal(); keepScrollRender();
    showToast(has ? `已将“${t.name}”移出我的业绩类型池` : `已将“${t.name}”加入我的业绩类型池`);
  });
  const poolClearBtn = document.getElementById('poolClearBtn');
  if (poolClearBtn) poolClearBtn.onclick = () => {
    const user = currentUser(); if (!user) return;
    if (!confirm('确定清空我的业绩类型池吗？\n\n清空后记录页将重新显示全部可用类型，历史业绩数据不受影响。')) return;
    setTypePool(user.memberId, []);
    saveLocal(); keepScrollRender(); showToast('已清空我的业绩类型池');
  };
  const typePoolSearch = document.getElementById('typePoolSearch');
  if (typePoolSearch) {
    const applyPoolSearch = () => {
      const q = typePoolSearch.value.trim().toLowerCase();
      window.__poolSearch = typePoolSearch.value;
      document.querySelectorAll('.pool-item').forEach(el => { el.style.display = !q || (el.dataset.poolName || '').includes(q) ? '' : 'none'; });
    };
    typePoolSearch.oninput = applyPoolSearch;
    applyPoolSearch();
  }
  const dayTextSummaryBox = document.getElementById('dayTextSummary');
  [['dayTextHeader', 'header'], ['dayTextComma', 'comma'], ['dayTextUnit', 'unit']].forEach(([id, key]) => {
    const el = document.getElementById(id);
    if (el) el.onchange = () => { saveTextPrefs({ [key]: el.checked }); render(); };
  });
  if (dayTextSummaryBox) {
    dayTextSummaryBox.onfocus = () => { try { dayTextSummaryBox.select(); } catch {} };
    const copyBtn = document.getElementById('dayTextCopyBtn');
    if (copyBtn) copyBtn.onclick = async () => {
      if (!dayTextSummaryBox.value) { showToast('当天暂无可复制的业绩'); return; }
      showToast(await copyTextBox(dayTextSummaryBox) ? '已复制到剪贴板' : '自动复制失败，请在文本框中长按或全选后手动复制');
    };
    const selBtn = document.getElementById('dayTextSelectBtn');
    if (selBtn) selBtn.onclick = () => { dayTextSummaryBox.focus(); dayTextSummaryBox.select(); dayTextSummaryBox.setSelectionRange(0, dayTextSummaryBox.value.length); };
  }
  const addMemberBtn = document.getElementById('addMemberBtn');
  if (addMemberBtn) addMemberBtn.onclick = () => {
    if (!isManager()) { showToast('只有管理员可以新增成员'); return; }
    const name = prompt('请输入成员姓名，例如：崔子坤'); if (!name) return;
    const role = prompt('请输入岗位/备注，例如：客户经理', '客户经理') || '';
    let unitCode = isUnitAdmin() ? normalizeUnitCode(currentUser().unitCode) : '';
    if (isSuperAdmin()) {
      const input = normalizeUnitCode(prompt('请输入所属单位编号（可留空，之后再分配）', '') || '');
      if (input && !unitByCode(input)) { showToast('单位编号不存在，已按“未分配单位”添加'); } else unitCode = input;
    }
    const createdAt = new Date().toISOString();
    state.members.push({ id: uid(), name, role, unitCode, active: true, createdAt, updatedAt: createdAt });
    saveLocal(); render();
  };
  document.querySelectorAll('[data-reset-password]').forEach(b => b.onclick = async () => {
    const u = state.users.find(x => x.id === b.dataset.resetPassword);
    if (!u || !(canManageUser(u) || u.id === currentUser()?.id)) { showToast('无权操作该账号'); return; }
    const pwd = prompt(`请输入 ${u.displayName || u.username} 的新密码（至少 4 位）`);
    if (!pwd) return;
    if (pwd.length < 4) { showToast('密码至少 4 位'); return; }
    u.passwordHash = await hashPassword(pwd);
    u.updatedAt = new Date().toISOString();
    saveLocal(); render(); showToast('密码已重置');
  });
  document.querySelectorAll('[data-toggle-user]').forEach(b => b.onclick = async () => {
    const u = state.users.find(x => x.id === b.dataset.toggleUser);
    if (!u || u.id === currentUser()?.id || !canManageUser(u)) return;
    u.active = u.active === false;
    u.updatedAt = new Date().toISOString();
    saveLocal();
    if (u.active === false) {
      try { await forceReleaseAccountSessionForUser(u.id); }
      catch (err) { console.error(err); }
    }
    render(); showToast(u.active ? '账号已启用' : '账号已停用并强制下线');
  });
  document.querySelectorAll('[data-force-logout-user]').forEach(b => b.onclick = async () => {
    const u = state.users.find(x => x.id === b.dataset.forceLogoutUser);
    if (!u || u.id === currentUser()?.id || !canManageUser(u)) return;
    if (!confirm(`确定强制下线“${u.displayName || u.username}”吗？`)) return;
    try {
      await forceReleaseAccountSessionForUser(u.id);
      showToast('该账号已强制下线，可在其他设备重新登录');
    } catch (err) {
      console.error(err);
      showToast(`强制下线失败：${String(err?.message || '请检查网络').slice(0, 70)}`);
    }
  });
  document.querySelectorAll('[data-user-unit]').forEach(sel => sel.onchange = () => {
    if (!isSuperAdmin()) return;
    const u = state.users.find(x => x.id === sel.dataset.userUnit); if (!u) return;
    const code = normalizeUnitCode(sel.value);
    if (code && !unitByCode(code)) { showToast('单位编号不存在'); render(); return; }
    if (!code && u.role === 'unit_admin') { showToast('二级管理员必须属于一个单位，请先改为普通用户'); render(); return; }
    setUserUnit(u, code); saveLocal(); render();
    showToast(code ? `已将 ${u.displayName || u.username} 分配到 ${unitLabel(code)}` : '已设为未分配单位');
  });
  document.querySelectorAll('[data-user-role]').forEach(sel => sel.onchange = () => {
    if (!isSuperAdmin()) return;
    const u = state.users.find(x => x.id === sel.dataset.userRole);
    if (!u || u.id === currentUser()?.id) { render(); return; }
    const role = ['admin', 'unit_admin', 'user'].includes(sel.value) ? sel.value : 'user';
    if (role === 'unit_admin' && !normalizeUnitCode(u.unitCode)) { showToast('请先为该用户分配单位编号，再设为二级管理员'); render(); return; }
    if (u.role === 'admin' && role !== 'admin' && activeAdminCount() <= 1) { showToast('不能降级最后一个一级管理员'); render(); return; }
    u.role = role; u.updatedAt = new Date().toISOString();
    const m = memberById(u.memberId); if (m) { m.role = role === 'admin' ? '管理员' : role === 'unit_admin' ? '单位管理员' : '成员'; m.updatedAt = u.updatedAt; }
    saveLocal(); render(); showToast(`账号角色已更新为${roleLabel(role)}`);
  });
  document.querySelectorAll('[data-member-unit]').forEach(sel => sel.onchange = () => {
    if (!isSuperAdmin()) return;
    const m = state.members.find(x => x.id === sel.dataset.memberUnit); if (!m) return;
    if (state.users.some(u => u.memberId === m.id)) { showToast('该成员关联登录账号，请在「用户账号管理」中分配单位'); render(); return; }
    const code = normalizeUnitCode(sel.value);
    if (code && !unitByCode(code)) { showToast('单位编号不存在'); render(); return; }
    m.unitCode = code; m.updatedAt = new Date().toISOString();
    saveLocal(); render(); showToast('成员所属单位已更新');
  });
  const unitForm = document.getElementById('unitForm');
  if (unitForm) unitForm.onsubmit = e => {
    e.preventDefault();
    if (!isSuperAdmin()) return;
    const fd = new FormData(unitForm);
    const code = normalizeUnitCode(fd.get('code'));
    const name = String(fd.get('name') || '').trim();
    if (!validUnitCode(code)) { showToast('单位编号只能由字母、数字、- 或 _ 组成，最长 20 位'); return; }
    const now = new Date().toISOString();
    const existing = (state.units || []).find(u => u.code === code);
    if (existing && !existing.deletedAt) { showToast('该单位编号已存在'); return; }
    if (existing) Object.assign(existing, { name, active: true, deletedAt: '', updatedAt: now });
    else state.units.push({ id: code, code, name, active: true, createdAt: now, updatedAt: now, deletedAt: '' });
    saveLocal(); render(); showToast(`单位 ${code} 已添加`);
  };
  document.querySelectorAll('[data-unit-rename]').forEach(b => b.onclick = () => {
    if (!isSuperAdmin()) return;
    const u = unitByCode(b.dataset.unitRename); if (!u) return;
    const name = prompt(`请输入单位 ${u.code} 的名称`, u.name || ''); if (name === null) return;
    u.name = name.trim(); u.updatedAt = new Date().toISOString(); saveLocal(); render();
  });
  document.querySelectorAll('[data-unit-toggle]').forEach(b => b.onclick = () => {
    if (!isSuperAdmin()) return;
    const u = unitByCode(b.dataset.unitToggle); if (!u) return;
    u.active = u.active === false; u.updatedAt = new Date().toISOString(); saveLocal(); render();
    showToast(u.active ? `单位 ${u.code} 已启用` : `单位 ${u.code} 已停用，不能再用于注册`);
  });
  document.querySelectorAll('[data-unit-delete]').forEach(b => b.onclick = () => {
    if (!isSuperAdmin()) return;
    const u = unitByCode(b.dataset.unitDelete); if (!u) return;
    if ((state.users || []).some(x => normalizeUnitCode(x.unitCode) === u.code) || (state.members || []).some(m => memberUnitCode(m.id) === u.code)) { showToast('该单位下仍有人员，请先把人员分配到其他单位'); return; }
    if (!confirm(`确定删除单位 ${u.code}${u.name ? '（' + u.name + '）' : ''} 吗？`)) return;
    u.deletedAt = new Date().toISOString(); u.active = false; u.updatedAt = u.deletedAt;
    saveLocal(); render(); showToast('单位已删除');
  });
  document.querySelectorAll('[data-unit-view]').forEach(b => b.onclick = () => {
    window.__userUnitFilter = b.dataset.unitView; window.__moduleViews = { ...(window.__moduleViews || {}), settings: 'users' }; render(); window.scrollTo(0, 0);
  });
  document.querySelectorAll('[data-delete-account-only]').forEach(b => b.onclick = async () => {
    await requestPermanentUserDeletion(b.dataset.deleteAccountOnly, 'account_only');
  });
  document.querySelectorAll('[data-delete-account-data]').forEach(b => b.onclick = async () => {
    await requestPermanentUserDeletion(b.dataset.deleteAccountData, 'account_and_data');
  });
  const coreSummaryForm = document.getElementById('coreSummaryForm');
  if (coreSummaryForm) coreSummaryForm.onsubmit = e => {
    e.preventDefault();
    if (!isAdmin()) { showToast('只有管理员可以维护核心汇总'); return; }
    const fd = new FormData(coreSummaryForm);
    const id = String(fd.get('id') || '');
    const name = String(fd.get('name') || '').trim();
    const typeIds = fd.getAll('typeIds').map(String).filter(typeId => !!typeById(typeId));
    if (!name) { showToast('请填写汇总大类名称'); return; }
    if (!typeIds.length) { showToast('请至少选择一个业绩类型'); return; }
    const existing = (state.coreSummaries || []).find(x => x.id === id);
    if (existing) {
      existing.name = name;
      existing.typeIds = Array.from(new Set(typeIds));
      existing.updatedAt = new Date().toISOString();
      existing.updatedBy = currentUser()?.id || '';
    } else {
      state.coreSummaries = state.coreSummaries || [];
      { const createdAt = new Date().toISOString(); state.coreSummaries.push({ id: uid(), name, typeIds: Array.from(new Set(typeIds)), active: true, sortOrder: state.coreSummaries.length + 1, createdAt, updatedAt: createdAt, createdBy: currentUser()?.id || '' }); }
    }
    window.__editingCoreSummaryId = '';
    saveLocal(); render(); showToast(existing ? '核心汇总大类已更新' : '核心汇总大类已添加');
  };
  const cancelCoreSummaryEdit = document.getElementById('cancelCoreSummaryEdit');
  if (cancelCoreSummaryEdit) cancelCoreSummaryEdit.onclick = () => { window.__editingCoreSummaryId = ''; render(); };
  document.querySelectorAll('[data-edit-core-summary]').forEach(b => b.onclick = () => { if (!isAdmin()) return; window.__editingCoreSummaryId = b.dataset.editCoreSummary; render(); document.getElementById('coreSummaryManagement')?.scrollIntoView({ behavior:'smooth' }); });
  document.querySelectorAll('[data-toggle-core-summary]').forEach(b => b.onclick = () => {
    if (!isAdmin()) return;
    const group = (state.coreSummaries || []).find(x => x.id === b.dataset.toggleCoreSummary);
    if (!group) return;
    group.active = group.active === false;
    group.updatedAt = new Date().toISOString();
    group.updatedBy = currentUser()?.id || '';
    saveLocal(); render();
  });
  document.querySelectorAll('[data-delete-core-summary]').forEach(b => b.onclick = () => {
    if (!isAdmin()) return;
    if (!confirm('确定删除该核心汇总大类？')) return;
    const group = (state.coreSummaries || []).find(x => x.id === b.dataset.deleteCoreSummary);
    if (group) { group.active = false; group.deletedAt = new Date().toISOString(); group.updatedAt = group.deletedAt; group.updatedBy = currentUser()?.id || ''; }
    if (window.__editingCoreSummaryId === b.dataset.deleteCoreSummary) window.__editingCoreSummaryId = '';
    saveLocal(); render();
  });
  const changePasswordForm = document.getElementById('changePasswordForm');
  if (changePasswordForm) changePasswordForm.onsubmit = async e => {
    e.preventDefault();
    const user = currentUser();
    const fd = new FormData(changePasswordForm);
    const oldHash = await hashPassword(fd.get('oldPassword'));
    if (user.passwordHash !== oldHash) { showToast('原密码不正确'); return; }
    const newPassword = String(fd.get('newPassword') || '');
    if (newPassword.length < 4) { showToast('新密码至少 4 位'); return; }
    user.passwordHash = await hashPassword(newPassword);
    user.updatedAt = new Date().toISOString();
    saveLocal(); changePasswordForm.reset(); showToast('密码已修改');
  };
  const logoutBtn = document.getElementById('logoutBtn');
  if (logoutBtn) logoutBtn.onclick = async () => {
    logoutBtn.disabled = true;
    if (syncMeta.pending && cloudReady()) {
      showToast('正在上传尚未同步的数据…');
      await pushToYunduan(false);
      let guard = 0; while (syncInFlight && guard++ < 40) await new Promise(r => setTimeout(r, 250));
      if (syncMeta.pending && !confirm('仍有数据尚未上传到云端。\n\n现在退出后，这些数据只保存在本机，换设备登录将看不到。确定仍要退出吗？')) { logoutBtn.disabled = false; return; }
    }
    await logoutCurrentAccount();
  };
  const configForm = document.getElementById('configForm');
  if (configForm) configForm.onsubmit = async e => {
    e.preventDefault();
    config = readConfigFromForm(configForm);
    saveConfig();
    const ok = await pullRemoteForAuth();
    render();
    showToast(ok ? '全公司统一云端配置已保存' : '配置已保存，但连接测试失败');
  };
  const reminderForm = document.getElementById('reminderForm');
  if (reminderForm) reminderForm.onsubmit = async e => {
    e.preventDefault();
    const fd = new FormData(reminderForm);
    const enabled = fd.get('enabled') === 'on';
    const time = String(fd.get('time') || '20:00');
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) { showToast('请选择有效的提醒时间'); return; }
    saveReminderSettings({ enabled, time });
    const applied = applyNativeReminder(reminderSettings);
    if (enabled && hasNativeReminder()) {
      try { nativeBridge()?.requestReminderPermissions?.(); } catch (err) { console.error(err); }
      readNativeReminderStatus();
    }
    if (!hasNativeReminder()) {
      if (enabled && 'Notification' in window && Notification.permission === 'default') await Notification.requestPermission();
      scheduleBrowserReminderLoop();
    }
    render();
    showToast(enabled ? (applied ? `已设置每天 ${time} 发送任务栏提醒` : `已保存每天 ${time} 的提醒设置`) : '每日提醒已关闭');
  };
  const testReminderBtn = document.getElementById('testReminderBtn');
  if (testReminderBtn) testReminderBtn.onclick = async () => {
    const bridge = nativeBridge();
    if (bridge && typeof bridge.showTestReminder === 'function') {
      try {
        const result = String(bridge.showTestReminder() || '');
        if (result === 'sent') showToast('测试通知已发送，请查看系统通知栏');
        else if (result === 'permission_required') showToast('请先完成通知和精确定时权限设置');
        else showToast('测试通知发送失败，请检查系统通知设置');
        setTimeout(() => { readNativeReminderStatus(); if (page === 'settings') render(); }, 500);
      } catch (err) { console.error(err); showToast('测试通知发送失败'); }
      return;
    }
    const ok = await showBrowserReminder();
    showToast(ok ? '测试通知已发送' : '通知权限未开启或当前浏览器不支持');
  };
  const backgroundTestReminderBtn = document.getElementById('backgroundTestReminderBtn');
  if (backgroundTestReminderBtn) backgroundTestReminderBtn.onclick = () => {
    const bridge = nativeBridge();
    try {
      const result = String(bridge?.scheduleBackgroundTest?.(60) || '');
      if (result.startsWith('scheduled:')) {
        const exact = result.endsWith(':exact');
        showToast(exact ? '已安排 1 分钟后提醒，请立即退出软件进行测试' : '已安排后台测试，但未开精确定时权限，系统可能延迟');
      } else if (result === 'permission_required') {
        showToast('请先允许通知权限，再进行后台测试');
      } else showToast('后台测试安排失败');
      setTimeout(() => { readNativeReminderStatus(); if (page === 'settings') render(); }, 500);
    } catch (err) { console.error(err); showToast('后台测试安排失败'); }
  };
  const notificationSettingsBtn = document.getElementById('notificationSettingsBtn');
  if (notificationSettingsBtn) notificationSettingsBtn.onclick = () => {
    const bridge = nativeBridge();
    try { bridge?.openNotificationSettings?.(); } catch (err) { console.error(err); }
  };
  const alarmSettingsBtn = document.getElementById('alarmSettingsBtn');
  if (alarmSettingsBtn) alarmSettingsBtn.onclick = () => {
    try { nativeBridge()?.openAlarmSettings?.(); } catch (err) { console.error(err); }
  };
  const batterySettingsBtn = document.getElementById('batterySettingsBtn');
  if (batterySettingsBtn) batterySettingsBtn.onclick = () => {
    try { nativeBridge()?.openBatterySettings?.(); } catch (err) { console.error(err); }
  };
  const amountVisibilityForm = document.getElementById('amountVisibilityForm');
  if (amountVisibilityForm) amountVisibilityForm.onsubmit = async e => {
    e.preventDefault();
    if (!isAdmin()) return;
    const fd = new FormData(amountVisibilityForm);
    state.settings = state.settings || {};
    state.settings.amountVisibility = ['all','own','hidden'].includes(String(fd.get('amountVisibility'))) ? String(fd.get('amountVisibility')) : 'all';
    saveLocal();
    await pushToYunduan(false);
    render();
    showToast('金额显示权限已保存并同步');
  };
  const pullBtnStatus = document.getElementById('pullBtnStatus');
  if (pullBtnStatus) pullBtnStatus.onclick = () => pullFromYunduan(true);
  const pushBtnStatus = document.getElementById('pushBtnStatus');
  if (pushBtnStatus) pushBtnStatus.onclick = () => pushToYunduan(true);
  const registrationCodeForm = document.getElementById('registrationCodeForm');
  if (registrationCodeForm) registrationCodeForm.onsubmit = async e => {
    e.preventDefault();
    const fd = new FormData(registrationCodeForm);
    const nextCode = String(fd.get('registrationCode') || '').trim();
    if (!nextCode) { showToast('注册校验码不能为空'); return; }
    state.registrationCode = nextCode;
    saveLocal();
    await pushToYunduan(false);
    render();
    showToast('注册校验码已保存并同步云端');
  };
  const pullBtn = document.getElementById('pullBtn');
  if (pullBtn) pullBtn.onclick = pullFromYunduan;
  const pushBtn = document.getElementById('pushBtn');
  if (pushBtn) pushBtn.onclick = pushToYunduan;
  const openManagerBtn = document.getElementById('openManagerBtn');
  if (openManagerBtn) openManagerBtn.onclick = openManager;
  bindManagerPage();
  document.querySelectorAll('[data-review]').forEach(b => b.onclick = () => {
    if (!isManager()) return;
    const r=state.records.find(x=>x.id===b.dataset.review);
    if (!r || r.reviewStatus !== 'pending' || !canAccessRecord(r)) return;
    r.reviewStatus=b.dataset.decision==='approved'?'approved':'rejected';
    r.reviewedBy=currentUser().id; r.reviewedAt=new Date().toISOString(); r.updatedAt=r.reviewedAt;
    saveLocal(); render();
  });
  const toolMonthInput = document.getElementById('toolMonth');
  if (toolMonthInput) toolMonthInput.onchange = () => { window.__toolMonth = toolMonthInput.value; };
  const toolUnitSelect = document.getElementById('toolUnit');
  if (toolUnitSelect) { toolUnitSelect.onchange = () => { window.__toolUnit = toolUnitSelect.value; }; enhanceSelectControl(toolUnitSelect, { icon: '单', wideMenu: true, menuLabel: '选择调取单位' }); }
  const exportMonthlySummaryBtn = document.getElementById('exportMonthlySummaryBtn');
  if (exportMonthlySummaryBtn) exportMonthlySummaryBtn.onclick = () => document.getElementById('useManagerOneTime')?.checked ? exportManagerCloud(toolManagerScope()) : exportMonthlyAllSummaryExcel();
  const exportExcelBtn = document.getElementById('exportExcelBtn');
  if (exportExcelBtn) exportExcelBtn.onclick = () => document.getElementById('useManagerOneTime')?.checked ? exportManagerCloud(toolManagerScope()) : exportExcel();
  const exportCsvBtn = document.getElementById('exportCsvBtn');
  if (exportCsvBtn) exportCsvBtn.onclick = () => document.getElementById('useManagerOneTime')?.checked ? exportManagerCloud(toolManagerScope()) : exportCsv();
  const exportTxtBtn = document.getElementById('exportTxtBtn');
  if (exportTxtBtn) exportTxtBtn.onclick = () => { window.__oneTimeManager = !!document.getElementById('useManagerOneTime')?.checked; exportTxt(); };
  const clearBtn = document.getElementById('clearBtn');
  if (clearBtn) clearBtn.onclick = () => {
    if (!requireAuth()) return;
    const user = currentUser();
    const msg = isAdmin(user) ? '确定清空所有业绩记录？成员、账号和业绩类型会保留。' : '确定清空你自己的业绩记录？其他用户数据不受影响。';
    if (!confirm(msg)) return;
    const deletedAt = new Date().toISOString();
    const targets = isAdmin(user) ? [...state.records] : state.records.filter(r => r.memberId === user.memberId);
    state.deletedRecords = mergeLatestById(state.deletedRecords || [], targets.map(r => ({ id: r.id, memberId: r.memberId, deletedAt, deletedBy: user.id })));
    if (isAdmin(user)) state.records = [];
    else state.records = state.records.filter(r => r.memberId !== user.memberId);
    saveLocal(); render();
  };
}
function checkConfig() {
  if (!config.owner || !config.repo || !config.branch || !config.path || !config.token) {
    page = 'settings'; render(); showToast(isAdmin() ? '请先填写 yunduan 同步设置' : '同步设置未完成，请联系管理员配置'); return false;
  }
  return true;
}
function encodeBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}
function decodeBase64(b64) {
  const binary = atob((b64 || '').replace(/\n/g, ''));
  const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
function syncBasePath() {
  let path = String(config.path || 'data/performance-v14').trim().replace(/^\/+|\/+$/g, '');
  if (/\.json$/i.test(path)) path = path.replace(/\.json$/i, '') + '-split';
  return path || 'data/performance-v14';
}
function publicFilePath() { return `${syncBasePath()}/public.json`; }
function pricingFilePath() { return `${syncBasePath()}/pricing.json`; }
function userFilePath(userOrId) {
  const id = typeof userOrId === 'string' ? userOrId : userOrId?.id;
  return `${syncBasePath()}/users/${String(id || '').replace(/[^a-zA-Z0-9_-]/g, '_')}.json`;
}
function accountSessionsFilePath() { return `${syncBasePath()}/account-sessions.json`; }
function remoteContentUrl(path) {
  return `${API_ROOT}/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/contents/${String(path).split('/').map(encodeURIComponent).join('/')}?access_token=${encodeURIComponent(config.token)}&ref=${encodeURIComponent(config.branch)}`;
}
async function getRemoteJson(path) {
  const res = await fetch(remoteContentUrl(path), { method: 'GET', cache: 'no-store' });
  if (res.status === 404) return null;
  if (!res.ok) {
    const error = new Error(await res.text() || `读取失败 ${res.status}`);
    error.status = res.status;
    throw error;
  }
  const json = await res.json();
  let data = {};
  try { data = JSON.parse(decodeBase64(json.content || 'e30=')); }
  catch { throw new Error(`${path} 不是有效 JSON 文件`); }
  return { data, sha: json.sha || '' };
}
async function putRemoteJson(path, data, sha = '', message = '') {
  const body = {
    access_token: config.token,
    content: encodeBase64(JSON.stringify(data, null, 2)),
    message: message || `safe sync ${path} ${nowLocalText()}`,
    branch: config.branch
  };
  if (sha) body.sha = sha;
  const baseUrl = `${API_ROOT}/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/contents/${String(path).split('/').map(encodeURIComponent).join('/')}`;
  const res = await fetch(baseUrl, { method: sha ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) {
    const error = new Error(await res.text() || `写入失败 ${res.status}`);
    error.status = res.status;
    throw error;
  }
  return res.json();
}
async function updateRemoteJsonWithRetry(path, updater, message, maxRetries = 3) {
  let lastError;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const remote = await getRemoteJson(path);
      const next = await updater(remote?.data || null, remote?.sha || '');
      if (next === null || next === undefined) return remote?.data || null;
      await putRemoteJson(path, next, remote?.sha || '', message);
      return next;
    } catch (err) {
      lastError = err;
      if (![409, 422].includes(Number(err.status)) || attempt === maxRetries - 1) throw err;
      await new Promise(resolve => setTimeout(resolve, 350 * (attempt + 1)));
    }
  }
  throw lastError;
}
async function deleteRemoteJson(path, message = '', maxRetries = 3) {
  let lastError;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const remote = await getRemoteJson(path);
      if (!remote) return false;
      const body = { access_token: config.token, message: message || `delete ${path} ${nowLocalText()}`, branch: config.branch, sha: remote.sha };
      const baseUrl = `${API_ROOT}/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/contents/${String(path).split('/').map(encodeURIComponent).join('/')}`;
      const res = await fetch(baseUrl, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!res.ok) {
        const error = new Error(await res.text() || `删除云端文件失败 ${res.status}`);
        error.status = res.status;
        throw error;
      }
      return true;
    } catch (err) {
      lastError = err;
      if (![409, 422].includes(Number(err.status)) || attempt === maxRetries - 1) throw err;
      await new Promise(resolve => setTimeout(resolve, 350 * (attempt + 1)));
    }
  }
  throw lastError;
}

function normalizeAccountSessionsDocument(doc = {}) {
  const raw = doc?.sessions && typeof doc.sessions === 'object' && !Array.isArray(doc.sessions) ? doc.sessions : {};
  const revokedRaw = doc?.revokedSessions && typeof doc.revokedSessions === 'object' && !Array.isArray(doc.revokedSessions) ? doc.revokedSessions : {};
  const sessions = {};
  const revokedSessions = {};
  Object.entries(raw).forEach(([userId, entry]) => {
    if (!userId || !entry || typeof entry !== 'object') return;
    sessions[userId] = { ...entry, userId: entry.userId || userId };
  });
  Object.entries(revokedRaw).forEach(([userId, entry]) => {
    if (!userId || !entry || typeof entry !== 'object' || !entry.sessionToken) return;
    revokedSessions[userId] = { ...entry, userId: entry.userId || userId };
  });
  return { version: 1, sessions, revokedSessions, updatedAt: doc?.updatedAt || new Date().toISOString() };
}
function isRemoteAccountSessionActive(entry, now = Date.now()) {
  return !!entry?.sessionToken && dateMs(entry.expiresAt) > now;
}
function makeAccountSessionError(message = '该账号已在其他设备登录，请先在原设备退出登录') {
  const error = new Error(message);
  error.code = 'ACCOUNT_SESSION_CONFLICT';
  return error;
}
function accountSessionConflictMessage(entry = null) {
  const label = String(entry?.deviceLabel || '').trim();
  return label ? `该账号已在其他设备登录（${label}），请先在原设备退出登录` : '该账号已在其他设备登录，请先在原设备退出登录';
}
function buildAccountSessionEntry(user, previous = null, sessionToken = '') {
  const now = new Date();
  return {
    userId: user.id,
    username: user.username || '',
    displayName: user.displayName || user.username || '',
    deviceId: getDeviceId(),
    deviceLabel: deviceLabel(),
    sessionToken: sessionToken || previous?.sessionToken || randomToken(),
    loginAt: previous?.loginAt || now.toISOString(),
    heartbeatAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + REMOTE_SESSION_TTL_MS).toISOString(),
    appVersion: APP_VERSION
  };
}
async function claimRemoteAccountSession(user) {
  if (!user) throw new Error('未找到登录账号');
  if (!cloudReady()) return null;
  if (navigator.onLine === false) throw new Error('首次登录需要联网校验单设备状态');
  let claimed = null;
  const proposedToken = randomToken();
  await updateRemoteJsonWithRetry(accountSessionsFilePath(), remote => {
    const doc = normalizeAccountSessionsDocument(remote || {});
    const now = Date.now();
    const sessions = { ...doc.sessions };
    Object.entries(sessions).forEach(([id, entry]) => {
      if (!isRemoteAccountSessionActive(entry, now)) delete sessions[id];
    });
    const existing = sessions[user.id];
    if (existing && existing.deviceId !== getDeviceId()) throw makeAccountSessionError(accountSessionConflictMessage(existing));
    claimed = buildAccountSessionEntry(user, existing || null, existing?.sessionToken || proposedToken);
    sessions[user.id] = claimed;
    const revokedSessions = { ...doc.revokedSessions };
    delete revokedSessions[user.id];
    return { version: 1, sessions, revokedSessions, updatedAt: new Date().toISOString() };
  }, `claim account session ${user.id}`, 5);
  return claimed;
}
async function renewRemoteAccountSession(user, expectedEntry) {
  let renewed = null;
  await updateRemoteJsonWithRetry(accountSessionsFilePath(), remote => {
    const doc = normalizeAccountSessionsDocument(remote || {});
    const existing = doc.sessions[user.id];
    if (!existing || !isRemoteAccountSessionActive(existing) || existing.deviceId !== expectedEntry.deviceId || existing.sessionToken !== expectedEntry.sessionToken) {
      throw makeAccountSessionError(accountSessionConflictMessage(existing));
    }
    renewed = buildAccountSessionEntry(user, existing, existing.sessionToken);
    return { ...doc, sessions: { ...doc.sessions, [user.id]: renewed }, updatedAt: new Date().toISOString() };
  }, `heartbeat account session ${user.id}`, 4);
  return renewed;
}
function forceLocalLogoutForSession(message) {
  clearSession();
  page = 'auth';
  render();
  showToast(message || '当前账号已在其他设备登录，本设备已退出');
}
async function ensureCurrentAccountSession({ touch = true, showMessage = false } = {}) {
  const user = currentUser();
  if (!user || !cloudReady() || navigator.onLine === false) return true;
  if (accountSessionOperation) return accountSessionOperation;
  accountSessionOperation = (async () => {
    try {
      const remote = await getRemoteJson(accountSessionsFilePath());
      const doc = normalizeAccountSessionsDocument(remote?.data || {});
      const existing = doc.sessions[user.id];
      const revoked = doc.revokedSessions[user.id];
      const now = Date.now();
      if (session.accountSessionToken && revoked?.sessionToken === session.accountSessionToken) {
        throw makeAccountSessionError('该账号已被管理员强制下线，请重新登录');
      }
      if (isRemoteAccountSessionActive(existing, now)) {
        const sameDevice = existing.deviceId === (session.deviceId || getDeviceId());
        const sameToken = !!session.accountSessionToken && existing.sessionToken === session.accountSessionToken;
        if (!sameDevice || (session.accountSessionToken && !sameToken)) throw makeAccountSessionError(accountSessionConflictMessage(existing));
        if (!session.accountSessionToken) saveSession(user, existing);
        const heartbeatAge = now - dateMs(existing.heartbeatAt);
        if (touch && heartbeatAge >= REMOTE_SESSION_TOUCH_INTERVAL_MS) {
          const renewed = await renewRemoteAccountSession(user, existing);
          saveSession(user, renewed);
        }
        return true;
      }
      const claimed = await claimRemoteAccountSession(user);
      saveSession(user, claimed);
      return true;
    } catch (err) {
      if (err?.code === 'ACCOUNT_SESSION_CONFLICT') {
        forceLocalLogoutForSession(err.message);
        return false;
      }
      console.error(err);
      if (showMessage) showToast('单设备登录状态校验失败，请检查网络后重试');
      return false;
    }
  })();
  try { return await accountSessionOperation; }
  finally { accountSessionOperation = null; }
}
function pendingSessionReleases() {
  try {
    const list = JSON.parse(localStorage.getItem(PENDING_SESSION_RELEASE_KEY) || '[]');
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}
function queuePendingSessionRelease(snapshot) {
  if (!snapshot?.userId || !snapshot?.accountSessionToken) return;
  const list = pendingSessionReleases().filter(x => !(x.userId === snapshot.userId && x.accountSessionToken === snapshot.accountSessionToken));
  list.push({ userId: snapshot.userId, deviceId: snapshot.deviceId || getDeviceId(), accountSessionToken: snapshot.accountSessionToken, queuedAt: new Date().toISOString() });
  localStorage.setItem(PENDING_SESSION_RELEASE_KEY, JSON.stringify(list.slice(-10)));
}
async function releaseRemoteAccountSession(snapshot = session, forceUserId = '') {
  const userId = forceUserId || snapshot?.userId || '';
  if (!userId || !cloudReady()) return true;
  if (navigator.onLine === false) {
    if (!forceUserId) queuePendingSessionRelease(snapshot);
    return false;
  }
  await updateRemoteJsonWithRetry(accountSessionsFilePath(), remote => {
    if (!remote) return null;
    const doc = normalizeAccountSessionsDocument(remote);
    const existing = doc.sessions[userId];
    if (!existing) return null;
    if (!forceUserId) {
      const matches = existing.sessionToken === snapshot.accountSessionToken && existing.deviceId === (snapshot.deviceId || getDeviceId());
      if (!matches) return null;
    }
    const sessions = { ...doc.sessions };
    const revokedSessions = { ...doc.revokedSessions };
    delete sessions[userId];
    if (forceUserId && existing.sessionToken) {
      revokedSessions[userId] = { userId, sessionToken: existing.sessionToken, deviceId: existing.deviceId || '', revokedAt: new Date().toISOString() };
    }
    return { ...doc, sessions, revokedSessions, updatedAt: new Date().toISOString() };
  }, `release account session ${userId}`, 5);
  return true;
}
async function flushPendingSessionReleases() {
  if (!cloudReady() || navigator.onLine === false) return;
  const pending = pendingSessionReleases();
  if (!pending.length) return;
  const remaining = [];
  for (const item of pending) {
    try { await releaseRemoteAccountSession(item); }
    catch { remaining.push(item); }
  }
  if (remaining.length) localStorage.setItem(PENDING_SESSION_RELEASE_KEY, JSON.stringify(remaining));
  else localStorage.removeItem(PENDING_SESSION_RELEASE_KEY);
}
async function logoutCurrentAccount() {
  const snapshot = { ...session };
  let released = true;
  try { released = await releaseRemoteAccountSession(snapshot); }
  catch (err) { console.error(err); queuePendingSessionRelease(snapshot); released = false; }
  clearSession();
  page = 'auth';
  render();
  showToast(released ? '已退出登录，账号可在其他设备登录' : '已退出本机；联网后将自动释放账号登录状态');
}
async function forceReleaseAccountSessionForUser(userId) {
  if (!isManager()) throw new Error('只有管理员可以强制下线账号');
  if (!canManageUser((state.users || []).find(u => u.id === userId))) throw new Error('无权强制下线该账号');
  if (!userId) throw new Error('未找到账号');
  if (navigator.onLine === false) throw new Error('强制下线需要联网');
  await releaseRemoteAccountSession({}, userId);
  return true;
}

async function permanentlyDeleteUser(userId, mode) {
  const admin = currentUser();
  const target = (state.users || []).find(u => u.id === userId);
  validatePermanentDeletionTarget(target);
  if (!['account_only', 'account_and_data'].includes(mode)) throw new Error('删除方式无效');
  const member = memberById(target.memberId);
  const synced = await pushToYunduan(false);
  if (!synced) throw new Error('删除前同步失败，请检查网络和云端权限后重试');
  const freshTarget = (state.users || []).find(u => u.id === userId);
  validatePermanentDeletionTarget(freshTarget);
  const freshMember = memberById(freshTarget.memberId) || member;
  await forceReleaseAccountSessionForUser(freshTarget.id);
  const snapshot = JSON.parse(JSON.stringify(state));
  const oldUserPath = userFilePath(freshTarget);
  const oldRemote = await getRemoteJson(oldUserPath);
  const deletedAt = new Date().toISOString();
  try {
    if (mode === 'account_only' && freshMember) {
      const syntheticOwner = syntheticOwnerForMember(freshMember);
      const localDoc = buildUserDocument(freshTarget, state);
      const preserved = mergeUserDocuments(oldRemote?.data || null, localDoc, state.types);
      const migrated = { ...preserved, userId: syntheticOwner.id, memberId: freshMember.id, updatedAt: deletedAt };
      await updateRemoteJsonWithRetry(userFilePath(syntheticOwner), remote => mergeUserDocuments(remote, migrated, state.types), `preserve member data after deleting account ${freshTarget.id}`);
    }
    applyLocalPermanentUserDeletion(freshTarget.id, mode, deletedAt, admin.id);
    await updateRemoteJsonWithRetry(publicFilePath(), remote => mergeAdminPublicDocument(remote, buildPublicDocument(state)), `permanently delete account ${freshTarget.id}`);
    if (mode === 'account_and_data') {
      await updateRemoteJsonWithRetry(pricingFilePath(), () => buildPricingDocument(state), `remove pricing for deleted member ${freshTarget.memberId}`);
      if (freshMember) await deleteRemoteJson(userFilePath(syntheticOwnerForMember(freshMember)), `delete preserved member data ${freshMember.id}`);
    }
    await deleteRemoteJson(oldUserPath, `delete user data file ${freshTarget.id}`);
    const bundle = await fetchRemoteBundle(admin);
    let keepPending = false;
    if (bundle) { const adopted = adoptRemoteState(bundle.state, state, syncMeta.lastSyncedAt); state = adopted.state; keepPending = adopted.preserved > 0; }
    saveLocal(false);
    saveSyncMeta(keepPending ? { pending: true, status: 'pending', lastError: '' } : { pending: false, status: 'synced', lastSyncedAt: new Date().toISOString(), lastError: '' });
    if (keepPending) syncQueued = true;
    render();
    return true;
  } catch (err) {
    state = normalizeData(snapshot);
    saveLocal(false);
    render();
    throw err;
  }
}

function itemStamp(item = {}) { return String(item.updatedAt || item.deletedAt || item.createdAt || ''); }
function mergeLatestById(remoteItems = [], localItems = [], localWinsOnTie = true) {
  const map = new Map();
  (remoteItems || []).forEach(item => { if (item?.id) map.set(item.id, { ...item }); });
  (localItems || []).forEach(item => {
    if (!item?.id) return;
    const old = map.get(item.id);
    if (!old || itemStamp(item) > itemStamp(old) || (localWinsOnTie && itemStamp(item) === itemStamp(old))) map.set(item.id, { ...old, ...item });
  });
  return Array.from(map.values());
}
function tombstoneMap(items = []) {
  return new Map((items || []).filter(x => x?.id).map(x => [x.id, x]));
}
function survivesTombstone(item, map) {
  const tombstone = map.get(item?.id);
  return !tombstone || itemStamp(item) > itemStamp(tombstone);
}
function mergeDeletionTombstones(remoteItems = [], localItems = []) {
  return mergeLatestById(remoteItems || [], localItems || []);
}
function syntheticOwnerForMember(member = {}) {
  return { id: `memberfile_${member.id}`, memberId: member.id, displayName: member.name || '成员', unitCode: normalizeUnitCode(member.unitCode), role: 'user', synthetic: true };
}
function activeAdminCount() {
  return (state.users || []).filter(u => u.role === 'admin' && u.active !== false).length;
}
function validatePermanentDeletionTarget(user) {
  if (!isAdmin()) throw new Error('只有管理员可以永久删除用户');
  if (!user) throw new Error('未找到需要删除的用户');
  if (user.id === currentUser()?.id) throw new Error('不能删除当前正在登录的管理员账号');
  if (user.role === 'admin' && activeAdminCount() <= 1) throw new Error('不能删除最后一个可用管理员账号');
}
function applyLocalPermanentUserDeletion(userId, mode, deletedAt, deletedBy) {
  const user = (state.users || []).find(u => u.id === userId);
  validatePermanentDeletionTarget(user);
  const member = memberById(user.memberId);
  const memberId = user.memberId || '';
  const tombstone = { id: user.id, memberId, username: user.username || '', mode, deletedAt, updatedAt: deletedAt, deletedBy };
  state.deletedUsers = mergeDeletionTombstones(state.deletedUsers || [], [tombstone]);
  state.users = (state.users || []).filter(u => u.id !== user.id);
  let removedTypeIds = [];
  if (mode === 'account_and_data') {
    if (memberId) {
      state.deletedMembers = mergeDeletionTombstones(state.deletedMembers || [], [{ id: memberId, userId: user.id, deletedAt, updatedAt: deletedAt, deletedBy }]);
      state.members = (state.members || []).filter(m => m.id !== memberId);
      removedTypeIds = (state.types || []).filter(t => !isGlobalType(t) && typeOwnerId(t) === memberId).map(t => t.id);
      const removedTypeSet = new Set(removedTypeIds);
      state.types = (state.types || []).filter(t => !removedTypeSet.has(t.id));
      state.records = (state.records || []).filter(r => r.memberId !== memberId);
      state.deletedRecords = (state.deletedRecords || []).filter(r => r.memberId !== memberId);
      if (state.typePools) { const { [memberId]: _removedPool, ...restPools } = state.typePools; state.typePools = restPools; }
      state.coreSummaries = (state.coreSummaries || []).map(g => ({ ...g, typeIds: (g.typeIds || []).filter(id => !removedTypeSet.has(id)), updatedAt: deletedAt, updatedBy: deletedBy }));
    }
  }
  if (window.__memberFilter === memberId) window.__memberFilter = 'all';
  return { user, member, memberId, removedTypeIds };
}
async function requestPermanentUserDeletion(userId, mode) {
  if (!isAdmin()) { showToast('只有管理员可以永久删除用户'); return; }
  const user = (state.users || []).find(u => u.id === userId);
  try { validatePermanentDeletionTarget(user); }
  catch (err) { showToast(err.message); return; }
  const member = memberById(user.memberId);
  const accountName = user.displayName || user.username;
  const fullDelete = mode === 'account_and_data';
  const firstMessage = fullDelete
    ? `确定永久删除“${accountName}”的账号、成员资料、个人业绩类别和全部历史业绩吗？此操作不可恢复。`
    : `确定永久删除“${accountName}”的登录账号吗？成员资料、个人类别和历史业绩会保留，但该账号将无法登录。`;
  if (!confirm(firstMessage)) return;
  const typed = prompt(`二次确认：请输入需要删除的账号名“${user.username}”`);
  if (normalizeUsername(typed) !== normalizeUsername(user.username)) { showToast('二次确认账号名不一致，已取消删除'); return; }
  if (!cloudReady() || !checkConfig()) return;
  if (navigator.onLine === false) { showToast('永久删除需要联网同步云端，请联网后重试'); return; }
  const originalText = fullDelete ? '删除账号及数据' : '仅删除账号';
  showToast(`正在执行${originalText}…`);
  try {
    await permanentlyDeleteUser(user.id, mode);
    showToast(fullDelete ? '账号、成员及全部人员数据已永久删除' : '账号已永久删除，成员及历史业绩已保留');
  } catch (err) {
    console.error(err);
    showToast(`删除失败：${String(err?.message || '请检查网络和云端权限').slice(0, 90)}`);
  }
}

function typeWithoutPrice(t) {
  const { price, pricingUpdatedAt, pricingUpdatedBy, ...rest } = t || {};
  return { ...rest };
}
function buildPublicDocument(source = state) {
  return {
    version: 10,
    syncMode: 'split-user-files-v1',
    registrationCode: source.registrationCode || '123456',
    settings: { amountVisibility: ['all','own','hidden'].includes(source.settings?.amountVisibility) ? source.settings.amountVisibility : 'all' },
    users: (source.users || []).map(u => ({ ...u })),
    members: (source.members || []).map(m => ({ ...m })),
    units: (source.units || []).map(x => ({ ...x })),
    deletedUsers: (source.deletedUsers || []).map(x => ({ ...x })),
    deletedMembers: (source.deletedMembers || []).map(x => ({ ...x })),
    globalTypes: (source.types || []).filter(isGlobalType).map(typeWithoutPrice),
    coreSummaries: (source.coreSummaries || []).map(g => ({ ...g, typeIds: [...(g.typeIds || [])] })),
    performanceManager: normalizeManager(source.performanceManager),
    updatedAt: new Date().toISOString()
  };
}
function mergePricingDocuments(remoteDoc, localDoc) {
  // 单价按类型合并：时间更新者优先；本机没有价格时绝不覆盖云端已有价格，避免“定价丢失”
  const prices = { ...((remoteDoc && remoteDoc.prices) || {}) };
  const has = x => x && x.price !== null && x.price !== undefined && x.price !== '' && Number.isFinite(Number(x.price));
  Object.entries((localDoc && localDoc.prices) || {}).forEach(([id, lp]) => {
    const rp = prices[id];
    if (!rp) { prices[id] = lp; return; }
    const lt = String(lp.pricingUpdatedAt || ''), rt = String(rp.pricingUpdatedAt || '');
    if (has(lp) && (!has(rp) || lt >= rt)) prices[id] = { ...rp, ...lp };
    else if (!has(lp) && has(rp)) prices[id] = { ...lp, price: rp.price, pricingUpdatedAt: rp.pricingUpdatedAt || '', pricingUpdatedBy: rp.pricingUpdatedBy || '' };
    else prices[id] = { ...rp, reviewRequired: lp.reviewRequired };
  });
  return { ...(remoteDoc || {}), ...(localDoc || {}), version: 10, prices, updatedAt: new Date().toISOString() };
}
function buildPricingDocument(source = state) {
  const prices = {};
  (source.types || []).forEach(t => {
    prices[t.id] = {
      price: typePrice(t),
      pricingUpdatedAt: t.pricingUpdatedAt || '',
      pricingUpdatedBy: t.pricingUpdatedBy || '',
      reviewRequired: !!t.reviewRequired
    };
  });
  return { version: 10, prices, updatedAt: new Date().toISOString(), updatedBy: currentUser()?.id || '' };
}
function emptyUserDocument(user) {
  return { version: 10, userId: user?.id || '', memberId: user?.memberId || '', personalTypes: [], records: [], deletedRecords: [], updatedAt: new Date().toISOString() };
}
function mergeUnitAdminPublicDocument(remoteDoc, localState, user) {
  if (!remoteDoc) return null;
  const unit = normalizeUnitCode(user.unitCode);
  const localUsers = new Map((localState.users || []).map(u => [u.id, u]));
  const users = (remoteDoc.users || []).map(u => {
    const lu = localUsers.get(u.id);
    if (!lu) return u;
    if (u.id === user.id) return { ...u, passwordHash: lu.passwordHash, updatedAt: lu.updatedAt || new Date().toISOString() };
    if (u.role === 'user' && normalizeUnitCode(u.unitCode) === unit && itemStamp(lu) > itemStamp(u)) return { ...u, passwordHash: lu.passwordHash, active: lu.active !== false, updatedAt: lu.updatedAt };
    return u;
  });
  const deletedMemberMap = tombstoneMap(remoteDoc.deletedMembers || []);
  const remoteMembers = remoteDoc.members || [];
  const remoteIds = new Set(remoteMembers.map(m => m.id));
  const localMembers = new Map((localState.members || []).map(m => [m.id, m]));
  const members = remoteMembers.map(m => {
    const lm = localMembers.get(m.id);
    return lm && normalizeUnitCode(m.unitCode) === unit && itemStamp(lm) > itemStamp(m) ? { ...m, name: lm.name, role: lm.role, active: lm.active !== false, updatedAt: lm.updatedAt } : m;
  }).concat((localState.members || []).filter(m => !remoteIds.has(m.id) && normalizeUnitCode(m.unitCode) === unit && !deletedMemberMap.has(m.id)).map(m => ({ ...m })));
  return { ...remoteDoc, users, members, updatedAt: new Date().toISOString() };
}

function dataOwnersFromPublic(publicDoc = {}) {
  const deletedUsers = tombstoneMap(publicDoc.deletedUsers || []);
  const deletedMembers = tombstoneMap(publicDoc.deletedMembers || []);
  const users = (publicDoc.users || []).filter(u => survivesTombstone(u, deletedUsers) && !deletedMembers.has(u.memberId)).map(u => ({ ...u }));
  const linked = new Set(users.map(u => u.memberId).filter(Boolean));
  const synthetic = (publicDoc.members || []).filter(m => survivesTombstone(m, deletedMembers) && !linked.has(m.id)).map(m => syntheticOwnerForMember(m));
  return [...users, ...synthetic];
}
function buildUserDocument(user, source = state) {
  const memberId = user?.memberId || '';
  return {
    version: 10,
    userId: user?.id || '',
    memberId,
    personalTypes: (source.types || []).filter(t => !isGlobalType(t) && typeOwnerId(t) === memberId).map(typeWithoutPrice),
    records: (source.records || []).filter(r => r.memberId === memberId).map(r => ({ ...r })),
    deletedRecords: (source.deletedRecords || []).filter(x => x.memberId === memberId).map(x => ({ ...x })),
    ...(typePoolEntry(memberId, source) ? { typePoolIds: [...typePoolEntry(memberId, source).ids], typePoolUpdatedAt: typePoolEntry(memberId, source).updatedAt || '' } : {}),
    updatedAt: new Date().toISOString()
  };
}
function mergeUserDocuments(remoteDoc, localDoc, globalTypes = []) {
  const remote = remoteDoc || emptyUserDocument({ id: localDoc?.userId, memberId: localDoc?.memberId });
  const local = localDoc || emptyUserDocument({ id: remote?.userId, memberId: remote?.memberId });
  const deletedRecords = mergeLatestById(remote.deletedRecords || [], local.deletedRecords || []);
  const tombstones = new Map(deletedRecords.map(x => [x.id, itemStamp(x)]));
  const records = mergeLatestById(remote.records || [], local.records || []).filter(r => !tombstones.has(r.id) || tombstones.get(r.id) < itemStamp(r));
  const publicTypes = (globalTypes || []).filter(isGlobalType);
  const publicIds = new Set(publicTypes.map(t => t.id));
  const publicNames = new Set(publicTypes.map(t => canonicalTypeName(t.name)).filter(Boolean));
  const personalTypes = mergeLatestById(remote.personalTypes || [], local.personalTypes || []).filter(t => !publicIds.has(t.id) && !publicNames.has(canonicalTypeName(t.name)));
  const remoteHasPool = Array.isArray(remote.typePoolIds), localHasPool = Array.isArray(local.typePoolIds);
  const poolDoc = localHasPool && (!remoteHasPool || String(local.typePoolUpdatedAt || '') >= String(remote.typePoolUpdatedAt || '')) ? local : (remoteHasPool ? remote : null);
  return {
    version: 10,
    userId: local.userId || remote.userId || '',
    memberId: local.memberId || remote.memberId || '',
    personalTypes,
    records,
    deletedRecords,
    ...(poolDoc ? { typePoolIds: [...poolDoc.typePoolIds], typePoolUpdatedAt: poolDoc.typePoolUpdatedAt || '' } : {}),
    updatedAt: new Date().toISOString()
  };
}
function mergeAdminPublicDocument(remoteDoc, localDoc) {
  if (!remoteDoc) return localDoc;
  const deletedUsers = mergeDeletionTombstones(remoteDoc.deletedUsers || [], localDoc.deletedUsers || []);
  const deletedMembers = mergeDeletionTombstones(remoteDoc.deletedMembers || [], localDoc.deletedMembers || []);
  const deletedUserMap = tombstoneMap(deletedUsers);
  const deletedMemberMap = tombstoneMap(deletedMembers);
  const users = mergeLatestById(remoteDoc.users || [], localDoc.users || []).filter(u => survivesTombstone(u, deletedUserMap) && !deletedMemberMap.has(u.memberId));
  const members = mergeLatestById(remoteDoc.members || [], localDoc.members || []).filter(m => survivesTombstone(m, deletedMemberMap));
  const globalTypes = mergeLatestById(remoteDoc.globalTypes || remoteDoc.types || [], localDoc.globalTypes || []);
  const coreSummaries = mergeLatestById(remoteDoc.coreSummaries || [], localDoc.coreSummaries || []);
  const units = mergeLatestById(remoteDoc.units || [], localDoc.units || []);
  const performanceManager = String(localDoc.performanceManager?.updatedAt || '') > String(remoteDoc.performanceManager?.updatedAt || '') ? normalizeManager(localDoc.performanceManager) : normalizeManager(remoteDoc.performanceManager);
  return { ...remoteDoc, ...localDoc, users, members, units, deletedUsers, deletedMembers, globalTypes, coreSummaries, performanceManager, updatedAt: new Date().toISOString() };
}
function mergeUserPublicDocument(remoteDoc, localState, user) {
  if (!remoteDoc) return null;
  const localUser = (localState.users || []).find(u => u.id === user.id);
  const users = (remoteDoc.users || []).map(u => u.id === user.id && localUser ? { ...u, passwordHash: localUser.passwordHash, updatedAt: localUser.updatedAt || new Date().toISOString() } : u);
  return { ...remoteDoc, users, updatedAt: new Date().toISOString() };
}
function pricingMapFromDocument(doc) {
  if (!doc) return {};
  if (Array.isArray(doc.prices)) return Object.fromEntries(doc.prices.filter(x => x?.typeId).map(x => [x.typeId, x]));
  return doc.prices && typeof doc.prices === 'object' ? doc.prices : {};
}
function composeStateFromDocuments(publicDoc, pricingDoc, userDocs = []) {
  const pub = publicDoc || {};
  const prices = pricingMapFromDocument(pricingDoc);
  const globalTypes = (pub.globalTypes || pub.types || []).map(t => ({ ...t, ownerMemberId: 'global', scope: 'global' }));
  const globalIds = new Set(globalTypes.map(t => t.id));
  const globalNames = new Set(globalTypes.map(t => canonicalTypeName(t.name)).filter(Boolean));
  const personalTypes = userDocs.flatMap(doc => (doc?.personalTypes || []).map(t => ({ ...t, ownerMemberId: t.ownerMemberId || doc.memberId, scope: 'private' }))).filter(t => !globalIds.has(t.id) && !globalNames.has(canonicalTypeName(t.name)));
  const types = [...globalTypes, ...personalTypes].map(t => {
    const pricing = prices[t.id] || {};
    return { ...t, price: pricing.price === null || pricing.price === '' || !Number.isFinite(Number(pricing.price)) ? null : Number(pricing.price), pricingUpdatedAt: pricing.pricingUpdatedAt || '', pricingUpdatedBy: pricing.pricingUpdatedBy || '' };
  });
  const deletedRecords = userDocs.flatMap(doc => doc?.deletedRecords || []);
  const tombstones = new Map(deletedRecords.map(x => [x.id, itemStamp(x)]));
  const records = userDocs.flatMap(doc => doc?.records || []).filter(r => !tombstones.has(r.id) || tombstones.get(r.id) < itemStamp(r));
  const typePools = {};
  userDocs.forEach(doc => { if (doc?.memberId && Array.isArray(doc.typePoolIds)) typePools[doc.memberId] = { ids: [...doc.typePoolIds], updatedAt: doc.typePoolUpdatedAt || '' }; });
  return normalizeData({
    version: 10,
    registrationCode: pub.registrationCode || '123456',
    settings: pub.settings || { amountVisibility: 'all' },
    users: pub.users || [],
    members: pub.members || [],
    units: pub.units || [],
    deletedUsers: pub.deletedUsers || [],
    deletedMembers: pub.deletedMembers || [],
    types,
    records,
    deletedRecords,
    coreSummaries: pub.coreSummaries || [],
    performanceManager: pub.performanceManager,
    typePools,
    updatedAt: pub.updatedAt || new Date().toISOString()
  });
}
async function fetchRemoteBundle(user = currentUser(), requireAllFiles = false) {
  const publicRemote = await getRemoteJson(publicFilePath());
  if (!publicRemote) return null;
  const pub = publicRemote.data || {};
  const mode = ['all','own','hidden'].includes(pub.settings?.amountVisibility) ? pub.settings.amountVisibility : 'all';
  // 即使金额权限为“全部隐藏”，仍在应用内部加载定价，仅用于计算个人业绩占比；界面继续隐藏所有金额。
  const shouldLoadPricing = !!user;
  const pricingRemote = shouldLoadPricing ? await getRemoteJson(pricingFilePath()) : null;
  const users = dataOwnersFromPublic(pub);
  const userRemotes = await Promise.all(users.map(async u => {
    const remote = await getRemoteJson(userFilePath(u));
    if(requireAllFiles && !remote)throw new Error(`员工 ${u.displayName || u.name || u.id} 的云端数据文件不存在`);
    const doc = remote?.data || emptyUserDocument(u);
    if (!Array.isArray(doc.records)) throw new Error(`员工 ${u.displayName || u.name || u.id} 的文件缺少 records 数组`);
    return doc;
  }));
  // Audit raw documents before normalization. The ordinary normalizer deliberately
  // drops records whose typeId is absent from its type catalog; reports must not
  // silently lose these records.
  const rawRecords = userRemotes.flatMap(d => d.records);
  const typeIds = new Set([...(pub.globalTypes || pub.types || []), ...userRemotes.flatMap(d => d.personalTypes || [])].map(t => t.id));
  const unresolvedTypes = [...new Set(rawRecords.filter(r => !typeIds.has(r.typeId) && !r.originalTypeName && !r.typeName).map(r => String(r.typeId || '(空类型ID)')))];
  const snapshot = composeStateFromDocuments(pub, pricingRemote?.data || null, userRemotes);
  // For reports, preserve raw records carrying a historical type ID if their
  // original category name is available, without modifying stored documents.
  if(requireAllFiles) {
    const deleted = new Map(userRemotes.flatMap(d => d.deletedRecords || []).map(x => [x.id, itemStamp(x)]));
    snapshot.records = rawRecords.filter(r => !deleted.has(r.id) || deleted.get(r.id) < itemStamp(r));
  }
  return { publicRemote, pricingRemote, userDocs: userRemotes, state: snapshot, audit: {totalRecords: rawRecords.length, unresolvedTypes} };
}
async function initializeSplitCloud() {
  const user = currentUser();
  if (!isAdmin(user)) throw new Error('云端尚未初始化，请由管理员先执行初始化');
  const publicDoc = buildPublicDocument(state);
  await updateRemoteJsonWithRetry(publicFilePath(), () => publicDoc, 'initialize split public data');
  await updateRemoteJsonWithRetry(pricingFilePath(), () => buildPricingDocument(state), 'initialize pricing data');
  for (const u of dataOwnersFromPublic(publicDoc)) {
    await updateRemoteJsonWithRetry(userFilePath(u), remote => mergeUserDocuments(remote, buildUserDocument(u, state), state.types), `initialize user data ${u.id}`);
  }
}
async function pullFromYunduan(showMessages = true) {
  if (!requireAuth('请先登录后再拉取数据')) return false;
  if (!checkConfig()) return false;
  if (syncInFlight) return false;
  if (syncMeta.pending) return pushToYunduan(showMessages);   // 本机有尚未上传的修改：先上传（上传完成后会取回云端最新数据），避免拉取覆盖本机修改
  if (!(await ensureCurrentAccountSession({ touch: true, showMessage: showMessages }))) return false;
  syncInFlight = true;
  const startRev = localRev;
  saveSyncMeta({ status: 'syncing', lastError: '' });
  try {
    if (showMessages) showToast('正在拉取分文件云端数据…');
    const userBefore = currentUser();
    const bundle = await fetchRemoteBundle(userBefore);
    if (!bundle) {
      saveSyncMeta({ status: 'idle' });
      if (showMessages) showToast(isAdmin(userBefore) ? '云端尚未初始化，可点击“初始化 / 安全同步”' : '云端尚未初始化，请联系管理员');
      return false;
    }
    const adopted = adoptRemoteState(bundle.state, state, syncMeta.lastSyncedAt);
    state = adopted.state;
    saveLocal(false);
    if (localRev !== startRev || adopted.preserved > 0) {
      // 拉取期间用户又修改了数据：云端数据已合并进来，本机新修改保留并立即上传
      saveSyncMeta({ pending: true, status: 'pending', lastError: '' });
      syncQueued = true;
      return true;
    }
    const stillUser = (state.users || []).find(u => u.id === userBefore?.id && u.active !== false);
    if (!stillUser) { clearSession(); page = 'auth'; }
    saveSyncMeta({ pending: false, status: 'synced', lastSyncedAt: new Date().toISOString(), lastError: '' });
    render();
    if (showMessages) showToast('已拉取云端最新数据');
    return true;
  } catch (err) {
    console.error(err);
    saveSyncMeta({ status: navigator.onLine === false ? 'offline' : 'error', lastError: '请检查网络、Token 和仓库权限' });
    if (showMessages) showToast('拉取失败：请检查网络、Token、仓库或分支');
    return false;
  } finally {
    syncInFlight = false;
    if (syncQueued && currentUser()) { syncQueued = false; setTimeout(() => pushToYunduan(false), 250); }
  }
}
function syncFeedback(kind, msg = '', opts = {}) {
  let el = document.getElementById('syncSnack');
  if (!el) {
    el = document.createElement('div'); el.id = 'syncSnack'; el.className = 'sync-snack';
    el.setAttribute('role', 'status'); el.setAttribute('aria-live', 'polite');
    document.body.appendChild(el);
  }
  clearTimeout(syncSnackTimer);
  if (kind === 'hide') { el.classList.remove('show'); return; }
  const icon = { syncing: '<i class="snack-spin"></i>', ok: '<b class="snack-ico ok">✓</b>', error: '<b class="snack-ico err">!</b>', info: '<b class="snack-ico info">i</b>' }[kind] || '';
  el.className = `sync-snack show ${kind}`;
  el.innerHTML = `${icon}<span class="snack-text">${safeHtml(msg)}</span>${opts.retry ? '<button type="button" class="snack-btn" id="syncSnackRetry">立即重试</button>' : ''}${kind === 'error' ? '<button type="button" class="snack-close" id="syncSnackClose" aria-label="关闭">✕</button>' : ''}`;
  const retry = el.querySelector('#syncSnackRetry');
  if (retry) retry.onclick = () => { syncFeedback('syncing', '正在重试上传…'); pushToYunduan(false); };
  const close = el.querySelector('#syncSnackClose');
  if (close) close.onclick = () => el.classList.remove('show');
  if (kind === 'ok' || kind === 'info') syncSnackTimer = setTimeout(() => el.classList.remove('show'), opts.duration || 2800);
}
function scheduleSyncRetry() {
  clearTimeout(syncRetryTimer);
  syncRetryCount += 1;
  const delay = [5000, 15000, 45000, 120000][Math.min(syncRetryCount - 1, 3)];
  if (currentUser() && cloudReady()) syncRetryTimer = setTimeout(() => { if (syncMeta.pending && !syncInFlight) pushToYunduan(false); }, delay);
  return delay;
}
function adoptRemoteState(remoteState, localState, since) {
  // 返回 { state, preserved }：以云端快照为基础，把“上次成功同步之后本机新增/修改、但云端尚未包含”的内容合并回来。
  // 任何会用云端数据替换本机数据的地方都必须经过这里，才能保证连续多次修改不会被覆盖丢失。
  const cutoff = String(since || '');
  const stamp = x => String(x?.updatedAt || x?.deletedAt || x?.createdAt || '');
  const changed = x => stamp(x) >= cutoff;
  const out = { ...remoteState };
  let preserved = 0;
  const mergeBy = key => {
    const map = new Map((remoteState[key] || []).map(i => [i.id, i]));
    (localState[key] || []).forEach(li => {
      if (!li?.id || !changed(li)) return;
      const ri = map.get(li.id);
      if (!ri) { map.set(li.id, li); preserved++; }
      else if (stamp(li) > stamp(ri)) { map.set(li.id, { ...ri, ...li }); preserved++; }
    });
    out[key] = Array.from(map.values());
  };
  ['records', 'members', 'units', 'coreSummaries'].forEach(mergeBy);
  // 用户账号：只合并本机较新的改动（如本人改密码）；角色/单位等管理员改动同样按时间戳较新者保留
  mergeBy('users');
  // 类型与单价：单价按 pricingUpdatedAt 判断，其余字段按 updatedAt 判断
  const typeMap = new Map((remoteState.types || []).map(t => [t.id, t]));
  (localState.types || []).forEach(lt => {
    const rt = typeMap.get(lt.id);
    if (!rt) { if (changed(lt)) { typeMap.set(lt.id, lt); preserved++; } return; }
    let merged = rt, used = false;
    if (changed(lt) && stamp(lt) > stamp(rt)) { merged = { ...rt, ...lt, price: rt.price, pricingUpdatedAt: rt.pricingUpdatedAt, pricingUpdatedBy: rt.pricingUpdatedBy }; used = true; }
    const lp = String(lt.pricingUpdatedAt || ''), rp = String(rt.pricingUpdatedAt || '');
    if (lt.price !== null && lt.price !== undefined && lp >= cutoff && (lp > rp || rt.price === null || rt.price === undefined)) {
      merged = { ...merged, price: lt.price, pricingUpdatedAt: lt.pricingUpdatedAt, pricingUpdatedBy: lt.pricingUpdatedBy }; used = true;
    }
    if (used) { typeMap.set(lt.id, merged); preserved++; }
  });
  out.types = Array.from(typeMap.values());
  // 删除记录：本机新产生的删除标记要保留，并同步从记录中移除
  const tombs = new Map((remoteState.deletedRecords || []).map(t => [t.id, t]));
  (localState.deletedRecords || []).forEach(t => { if (t?.id && changed(t) && !tombs.has(t.id)) { tombs.set(t.id, t); preserved++; } });
  out.deletedRecords = Array.from(tombs.values());
  out.records = (out.records || []).filter(r => !tombs.has(r.id) || stamp(tombs.get(r.id)) < stamp(r));
  // 业绩类型池
  const pools = { ...(remoteState.typePools || {}) };
  Object.entries(localState.typePools || {}).forEach(([mid, e]) => {
    if (e && String(e.updatedAt || '') >= cutoff && String(e.updatedAt || '') > String(pools[mid]?.updatedAt || '')) { pools[mid] = e; preserved++; }
  });
  out.typePools = pools;
  return { state: out, preserved };
}
function collectPendingChanges(user, since) {
  // 本次需要上传的内容：上次完整同步之后，本机新增或修改的记录、删除、单价及其他设置。首次同步（没有同步时间）不统计条数。
  const cutoff = String(since || '');
  if (!cutoff) return null;
  const stamp = x => String(x?.updatedAt || x?.deletedAt || x?.createdAt || '');
  const items = [];
  const scopeIds = new Set(managedMembers(user).map(m => m.id));
  accessibleRecords(state.records || [], user).forEach(r => { if (stamp(r) >= cutoff) items.push({ kind: 'record', id: r.id, stamp: stamp(r) }); });
  (state.deletedRecords || []).forEach(t => { if (stamp(t) >= cutoff && (isSuperAdmin(user) || scopeIds.has(t.memberId))) items.push({ kind: 'delete', id: t.id }); });
  if (isSuperAdmin(user)) (state.types || []).filter(isGlobalType).forEach(t => { if (typePrice(t) !== null && String(t.pricingUpdatedAt || '') >= cutoff) items.push({ kind: 'price', id: t.id, stamp: String(t.pricingUpdatedAt), price: typePrice(t) }); });
  (state.types || []).forEach(t => {
    const own = !isGlobalType(t) && typeOwnerId(t) === user.memberId;
    const adminGlobal = isSuperAdmin(user) && isGlobalType(t) && stamp(t) !== String(t.pricingUpdatedAt || '');
    if ((own || adminGlobal) && stamp(t) >= cutoff) items.push({ kind: 'setting', coll: 'types', id: t.id, stamp: stamp(t) });
  });
  const pool = typePoolEntry(user.memberId);
  if (pool && String(pool.updatedAt || '') >= cutoff) items.push({ kind: 'setting', coll: 'typePools', id: user.memberId, stamp: String(pool.updatedAt) });
  (state.users || []).forEach(u => { if ((u.id === user.id || (isManager(user) && canManageUser(u, user))) && stamp(u) >= cutoff) items.push({ kind: 'setting', coll: 'users', id: u.id, stamp: stamp(u) }); });
  if (isManager(user)) {
    (state.members || []).forEach(m => { if (scopeIds.has(m.id) && stamp(m) >= cutoff) items.push({ kind: 'setting', coll: 'members', id: m.id, stamp: stamp(m) }); });
    if (isSuperAdmin(user)) { ['units', 'coreSummaries'].forEach(coll => (state[coll] || []).forEach(x => { if (stamp(x) >= cutoff) items.push({ kind: 'setting', coll, id: x.id, stamp: stamp(x) }); })); }
  }
  return items;
}
function summarizeChanges(items, bundle) {
  if (!items || !items.length) return null;
  const parts = { record: 0, delete: 0, price: 0, setting: 0 };
  items.forEach(it => { parts[it.kind] += 1; });
  let failed = 0;
  if (bundle) {
    const docs = bundle.userDocs || [];
    const remoteRec = new Map();
    docs.forEach(d => (d.records || []).forEach(r => remoteRec.set(r.id, String(r.updatedAt || r.createdAt || ''))));
    const tombs = new Map(docs.flatMap(d => d.deletedRecords || []).map(x => [x.id, String(x.deletedAt || x.updatedAt || '')]));
    const remoteTypes = new Map((bundle.state.types || []).map(t => [t.id, t]));
    items.forEach(it => {
      if (it.kind === 'record') {
        const rs = remoteRec.get(it.id);
        if (rs === undefined && !(tombs.has(it.id) && tombs.get(it.id) >= it.stamp)) failed += 1;
      } else if (it.kind === 'price') {
        const rt = remoteTypes.get(it.id);
        if (!rt || typePrice(rt) === null || (typePrice(rt) !== it.price && String(rt.pricingUpdatedAt || '') < it.stamp)) failed += 1;
      }
    });
  } else failed = items.length;
  return { total: items.length, failed, success: items.length - failed, parts };
}
function describeChanges(summary) {
  const names = { record: n => `${n} 条记录`, delete: n => `${n} 条删除`, price: n => `${n} 项单价`, setting: n => `${n} 项设置` };
  const used = Object.keys(names).filter(k => summary.parts[k] > 0).map(k => names[k](summary.parts[k]));
  return used.length === 1 ? used[0] : `${summary.total} 项（${used.join('、')}）`;
}
function formatSyncResult(summary, failedOverride) {
  // 只反馈本次上传/修改的数量及成功、失败数，不显示总记录数
  if (!summary) return { full: '', short: '' };
  const failed = Math.min(summary.total, Math.max(summary.failed, failedOverride || 0));
  const success = summary.total - failed;
  return { full: `本次上传 ${describeChanges(summary)}，成功 ${success}，失败 ${failed}`, short: `上传 ${summary.total} 项，成功 ${success}，失败 ${failed}`, success, failed };
}
function verifyUploaded(user, bundle) {
  // 上传后回读云端核对：本人（或管理范围内）的每条记录、管理员的每项单价都必须在云端可读到
  const docs = bundle.userDocs || [];
  const remoteIds = new Set(docs.flatMap(d => (d.records || []).map(r => r.id)));
  const tomb = new Map(docs.flatMap(d => d.deletedRecords || []).map(x => [x.id, itemStamp(x)]));
  const mine = accessibleRecords(state.records || [], user);
  const missing = mine.filter(r => !remoteIds.has(r.id) && !(tomb.has(r.id) && tomb.get(r.id) >= itemStamp(r)));
  let priceIssues = [], priceCount = 0;
  if (isSuperAdmin(user)) {
    const remoteTypes = new Map((bundle.state.types || []).map(t => [t.id, t]));
    (state.types || []).filter(t => isGlobalType(t) && typePrice(t) !== null).forEach(t => {
      priceCount += 1;
      const rt = remoteTypes.get(t.id);
      if (!rt || typePrice(rt) === null || (typePrice(rt) !== typePrice(t) && String(rt.pricingUpdatedAt || '') < String(t.pricingUpdatedAt || ''))) priceIssues.push(t.name);
    });
  }
  if (missing.length || priceIssues.length) {
    const parts = [];
    if (missing.length) parts.push(`${missing.length} 条业绩记录`);
    if (priceIssues.length) parts.push(`${priceIssues.length} 项单价（${priceIssues.slice(0, 3).join('、')}${priceIssues.length > 3 ? '等' : ''}）`);
    const verifyError = new Error(`云端核对未通过：${parts.join('、')}尚未写入`);
    verifyError.failCount = missing.length + priceIssues.length;
    throw verifyError;
  }
  return { records: mine.length, prices: priceCount };
}
async function pushToYunduan(showMessages = true) {
  if (!requireAuth('请先登录后再同步数据')) return false;
  if (!checkConfig()) return false;
  if (syncInFlight) { syncQueued = true; return false; }   // 正在同步：记下来，结束后立刻补传，修改不会丢
  if (navigator.onLine === false) {
    saveSyncMeta({ pending: true, status: 'offline' });
    if (showMessages) showToast('当前离线，数据已保存在本机，联网后会自动同步');
    else syncFeedback('info', '当前离线：数据已保存在本机，联网后会自动上传', { duration: 3800 });
    return false;
  }
  if (!(await ensureCurrentAccountSession({ touch: true, showMessage: showMessages }))) {
    // 被强制下线 / 其他设备登录时 currentUser() 已为空；否则就是网络或云端暂时不可用，必须提示并安排自动重试
    if (currentUser() && syncMeta.pending) {
      const delay = scheduleSyncRetry();
      saveSyncMeta({ status: 'error', lastError: '等待重试' });
      const items = collectPendingChanges(currentUser(), syncMeta.lastSyncedAt);
      const res = items && items.length ? formatSyncResult({ total: items.length, failed: items.length, success: 0, parts: items.reduce((a, it) => { a[it.kind] += 1; return a; }, { record: 0, delete: 0, price: 0, setting: 0 }) }) : { full: '', short: '' };
      syncFeedback('error', `上传未成功（第 ${syncRetryCount} 次）：${res.full ? res.full + '。' : ''}网络不稳定，数据已保存在本机，${Math.round(delay / 1000)} 秒后自动重试`, { retry: true, short: res.short });
    }
    return false;
  }
  syncInFlight = true;
  const uploading = !!syncMeta.pending;
  const pendingItems = uploading ? collectPendingChanges(currentUser(), syncMeta.lastSyncedAt) : null;
  let changeSummary = null;
  const startRev = localRev;
  let snackWait = null;
  if (uploading && !showMessages) snackWait = setTimeout(() => syncFeedback('syncing', '正在上传到云端…'), 450);
  saveSyncMeta({ status: 'syncing', lastError: '' });
  try {
    if (showMessages) showToast('正在执行安全同步…');
    const user = currentUser();
    let publicRemote = await getRemoteJson(publicFilePath());
    if (!publicRemote) {
      await initializeSplitCloud();
    } else if (isAdmin(user)) {
      await updateRemoteJsonWithRetry(publicFilePath(), remote => mergeAdminPublicDocument(remote, buildPublicDocument(state)), 'update public configuration');
      await updateRemoteJsonWithRetry(pricingFilePath(), remote => mergePricingDocuments(remote, buildPricingDocument(state)), 'update administrator pricing');
      const latestPublic = await getRemoteJson(publicFilePath());
      const allUsers = dataOwnersFromPublic(latestPublic?.data || buildPublicDocument(state));
      for (const u of allUsers) {
        await updateRemoteJsonWithRetry(userFilePath(u), remote => mergeUserDocuments(remote, buildUserDocument(u, state), state.types), `merge user data ${u.id}`);
      }
    } else if (isUnitAdmin(user)) {
      const mergedUnit = mergeUnitAdminPublicDocument(publicRemote.data, state, user);
      const remoteSelf = (publicRemote.data.users || []).find(u => u.id === user.id && u.active !== false);
      if (!remoteSelf) throw new Error('账号已停用或不存在');
      if (JSON.stringify(mergedUnit.users) !== JSON.stringify(publicRemote.data.users) || JSON.stringify(mergedUnit.members) !== JSON.stringify(publicRemote.data.members)) {
        await updateRemoteJsonWithRetry(publicFilePath(), remote => mergeUnitAdminPublicDocument(remote, state, user), `update unit data ${user.id}`);
      }
      const latestPublic = await getRemoteJson(publicFilePath());
      const unitCode = normalizeUnitCode(user.unitCode);
      const owners = dataOwnersFromPublic(latestPublic?.data || {}).filter(u => u.id === user.id || (u.role !== 'admin' && u.role !== 'unit_admin' && normalizeUnitCode(u.unitCode) === unitCode));
      for (const u of owners) {
        await updateRemoteJsonWithRetry(userFilePath(u), remote => mergeUserDocuments(remote, buildUserDocument(u, state), state.types), `merge unit user data ${u.id}`);
      }
    } else {
      const mergedPublic = mergeUserPublicDocument(publicRemote.data, state, user);
      const remoteUser = (publicRemote.data.users || []).find(u => u.id === user.id && u.active !== false);
      if (!remoteUser) throw new Error('账号已停用或不存在');
      if (JSON.stringify(mergedPublic.users) !== JSON.stringify(publicRemote.data.users)) {
        await updateRemoteJsonWithRetry(publicFilePath(), remote => mergeUserPublicDocument(remote, state, user), `update own password ${user.id}`);
      }
      await updateRemoteJsonWithRetry(userFilePath(user), remote => mergeUserDocuments(remote, buildUserDocument(user, state), state.types), `merge own data ${user.id}`);
    }
    const bundle = await fetchRemoteBundle(user);
    const concurrentEdit = localRev !== startRev;     // 同步进行中用户又修改了数据
    if (bundle) {
      changeSummary = summarizeChanges(pendingItems, bundle);
      if (!concurrentEdit) verifyUploaded(user, bundle);   // 回读核对（逻辑不变），未通过会抛错并自动重试
      const adopted = adoptRemoteState(bundle.state, state, syncMeta.lastSyncedAt);
      state = adopted.state;
      saveLocal(false);
      if (concurrentEdit || adopted.preserved > 0) {
        // 仍有本机修改尚未写入云端：保留待同步状态，立刻再上传一次（不会丢，也不打断正在进行的录入）
        clearTimeout(snackWait);
        saveSyncMeta({ pending: true, status: 'pending', lastError: '' });
        syncQueued = true;
        if (uploading && !showMessages) syncFeedback('syncing', '检测到新的修改，继续上传…');
        return true;
      }
    }
    syncRetryCount = 0; clearTimeout(syncRetryTimer);
    clearTimeout(snackWait);
    saveSyncMeta({ pending: false, status: 'synced', lastSyncedAt: new Date().toISOString(), lastError: '' });
    render();
    if (showMessages) showToast(isAdmin(user) ? '全部数据已安全同步' : isUnitAdmin(user) ? '本单位数据已安全同步' : '本人数据已安全同步');
    else if (uploading) {
      const res = formatSyncResult(changeSummary);
      syncFeedback('ok', res.full ? `已同步到云端：${res.full}` : '已同步到云端', { short: res.short || '已同步到云端' });
    }
    return true;
  } catch (err) {
    console.error(err);
    clearTimeout(snackWait);
    const message = String(err?.message || '同步失败').slice(0, 90);
    const offline = navigator.onLine === false;
    saveSyncMeta({ pending: true, status: offline ? 'offline' : 'error', lastError: message.includes('账号') || message.includes('核对') ? message : '等待重试' });
    const delay = scheduleSyncRetry();
    if (showMessages) showToast(`同步失败：${message.includes('账号') || message.includes('核对') ? message : '已保留本机数据，稍后可重试'}`);
    // 失败反馈：本次需上传的项数、成功多少、失败多少（核对未通过时按实际失败数；网络不通时视为全部未成功）
    const failSummary = changeSummary || (pendingItems && pendingItems.length ? { total: pendingItems.length, failed: pendingItems.length, success: 0, parts: pendingItems.reduce((a, it) => { a[it.kind] += 1; return a; }, { record: 0, delete: 0, price: 0, setting: 0 }) } : null);
    const res = formatSyncResult(failSummary, err?.failCount || 0);
    if (uploading || showMessages) syncFeedback('error', `上传未成功（第 ${syncRetryCount} 次）：${res.full ? res.full + '。' : ''}数据已保存在本机，${Math.round(delay / 1000)} 秒后自动重试。${message.includes('核对') ? message : ''}`, { retry: true, short: res.short });
    return false;
  } finally {
    syncInFlight = false;
    if (syncQueued && currentUser()) { syncQueued = false; setTimeout(() => pushToYunduan(false), 250); }
  }
}
async function registerUserOnRemote(user, member) {
  let createdPublic;
  await updateRemoteJsonWithRetry(publicFilePath(), remote => {
    if (!remote) throw new Error('云端尚未初始化，请联系管理员');
    if ((remote.users || []).some(u => normalizeUsername(u.username) === normalizeUsername(user.username))) throw new Error('该账号已存在');
    const liveUnits = (remote.units || []).filter(x => !x.deletedAt && x.active !== false);
    if (!liveUnits.length) throw new Error('总管理员尚未设置单位编号，暂时无法注册');
    if (!liveUnits.some(x => normalizeUnitCode(x.code || x.id) === normalizeUnitCode(user.unitCode))) throw new Error('单位编号不存在或已停用，请向总管理员确认');
    createdPublic = { ...remote, users: [...(remote.users || []), user], members: [...(remote.members || []), member], updatedAt: new Date().toISOString() };
    return createdPublic;
  }, `register user ${user.id}`);
  await updateRemoteJsonWithRetry(userFilePath(user), remote => remote || emptyUserDocument(user), `create user file ${user.id}`);
  return createdPublic;
}
function normalizeData(d = {}) {
  const base = defaultData();
  const now = new Date().toISOString();
  const settings = {
    amountVisibility: ['all','own','hidden'].includes(d.settings?.amountVisibility || d.amountVisibility) ? (d.settings?.amountVisibility || d.amountVisibility) : 'all'
  };
  const deletedUsers = Array.isArray(d.deletedUsers) ? d.deletedUsers.map(x => ({ id: x.id || '', memberId: x.memberId || '', username: x.username || '', mode: x.mode || 'account_only', deletedAt: x.deletedAt || x.updatedAt || now, updatedAt: x.updatedAt || x.deletedAt || now, deletedBy: x.deletedBy || '' })).filter(x => x.id) : [];
  const deletedMembers = Array.isArray(d.deletedMembers) ? d.deletedMembers.map(x => ({ id: x.id || '', userId: x.userId || '', deletedAt: x.deletedAt || x.updatedAt || now, updatedAt: x.updatedAt || x.deletedAt || now, deletedBy: x.deletedBy || '' })).filter(x => x.id) : [];
  const deletedUserMap = tombstoneMap(deletedUsers);
  const deletedMemberMap = tombstoneMap(deletedMembers);
  let members = Array.isArray(d.members) ? d.members.map((m, idx) => ({
    id: m.id || uid(),
    name: m.name || `成员${idx + 1}`,
    role: m.role || '',
    unitCode: normalizeUnitCode(m.unitCode),
    active: m.active !== false,
    createdAt: m.createdAt || now,
    updatedAt: m.updatedAt || m.createdAt || now,
    deletedAt: m.deletedAt || ''
  })) : base.members.map(m => ({ ...m, updatedAt: m.createdAt || now, deletedAt: '' }));
  members = members.filter(m => survivesTombstone(m, deletedMemberMap));
  let types = Array.isArray(d.types) && d.types.length ? d.types.map((t, idx) => {
    const rawOwner = t.ownerMemberId || t.memberId || members[0]?.id || base.members[0].id;
    const global = t.scope === 'global' || rawOwner === 'global' || rawOwner === 'member_admin';
    return {
      id: t.id || uid(),
      name: t.name || `业绩类型${idx + 1}`,
      unit: t.unit || '笔',
      price: t.price === null || t.price === '' || !Number.isFinite(Number(t.price)) ? null : Math.max(0, Number(t.price)),
      color: t.color || COLORS[idx % COLORS.length],
      active: t.active !== false,
      sortOrder: Number(t.sortOrder || idx + 1),
      ownerMemberId: global ? 'global' : rawOwner,
      scope: global ? 'global' : (t.scope || 'private'),
      createdBy: t.createdBy || '',
      createdAt: t.createdAt || now,
      updatedAt: t.updatedAt || t.createdAt || now,
      deletedAt: t.deletedAt || '',
      mergedIntoTypeId: t.mergedIntoTypeId || '',
      pricingUpdatedAt: t.pricingUpdatedAt || '',
      pricingUpdatedBy: t.pricingUpdatedBy || '',
      reviewRequired: !!t.reviewRequired
    };
  }) : base.types.map(t => ({ ...t, ownerMemberId: 'global', scope: 'global', createdAt: now, updatedAt: now, deletedAt: '' }));
  let users = Array.isArray(d.users) && d.users.length ? d.users.map((u, idx) => ({
    id: u.id || uid(),
    username: normalizeUsername(u.username || `user${idx + 1}`),
    displayName: u.displayName || u.name || u.username || `用户${idx + 1}`,
    role: u.role === 'admin' ? 'admin' : (u.role === 'unit_admin' ? 'unit_admin' : 'user'),
    unitCode: normalizeUnitCode(u.unitCode),
    memberId: u.memberId || '',
    passwordHash: u.passwordHash || DEFAULT_ADMIN_PASSWORD_HASH,
    active: u.active !== false,
    createdAt: u.createdAt || now,
    updatedAt: u.updatedAt || u.createdAt || now
  })) : base.users.map(u => ({ ...u, updatedAt: u.createdAt || now }));
  users = users.filter(u => survivesTombstone(u, deletedUserMap) && !deletedMemberMap.has(u.memberId));
  if (!users.some(u => u.role === 'admin')) users.unshift({ ...base.users[0], updatedAt: base.users[0].createdAt || now });
  users = users.map(u => {
    const memberId = u.memberId || (u.id === 'user_admin' ? 'member_admin' : `member_${u.id}`);
    return { ...u, memberId };
  });
  users.forEach(u => {
    if (!members.some(m => m.id === u.memberId)) {
      members.push({ id: u.memberId, name: u.displayName || u.username, role: u.role === 'admin' ? '管理员' : u.role === 'unit_admin' ? '单位管理员' : '成员', unitCode: normalizeUnitCode(u.unitCode), active: true, createdAt: u.createdAt || now, updatedAt: u.updatedAt || u.createdAt || now, deletedAt: '' });
    }
  });
  const units = Array.isArray(d.units) ? d.units.map(x => {
    const code = normalizeUnitCode(x.code || x.id);
    return { id: code, code, name: String(x.name || '').trim(), active: x.active !== false, createdAt: x.createdAt || now, updatedAt: x.updatedAt || x.createdAt || now, deletedAt: x.deletedAt || '' };
  }).filter(x => validUnitCode(x.code)) : [];
  const defaultMemberId = members[0]?.id || base.members[0].id;
  const typeIds = new Set(types.map(t => t.id));
  let records = Array.isArray(d.records) ? d.records.map(r => ({
    id: r.id || uid(),
    memberId: r.memberId || defaultMemberId,
    typeId: r.typeId || types[0]?.id || '',
    value: Number(r.value || 0),
    date: r.date || todayStr(),
    remark: r.remark || '',
    createdAt: r.createdAt || now,
    updatedAt: r.updatedAt || r.createdAt || now,
    createdBy: r.createdBy || '',
    reviewStatus: ['pending','approved','rejected'].includes(r.reviewStatus) ? r.reviewStatus : 'approved',
    reviewedAt: r.reviewedAt || '', reviewedBy: r.reviewedBy || ''
  })).filter(r => r.typeId && typeIds.has(r.typeId)) : [];
  let deletedRecords = Array.isArray(d.deletedRecords) ? d.deletedRecords.map(x => ({
    id: x.id || '',
    memberId: x.memberId || '',
    deletedAt: x.deletedAt || x.updatedAt || now,
    deletedBy: x.deletedBy || ''
  })).filter(x => x.id) : [];
  const tombstones = new Map(deletedRecords.map(x => [x.id, itemStamp(x)]));
  records = records.filter(r => !tombstones.has(r.id) || tombstones.get(r.id) < itemStamp(r));
  // 旧版中误挂到其他成员的个人类型会自动复制到正确成员，避免历史记录丢失。
  const typeMap = new Map(types.map(t => [t.id, t]));
  const clonedMap = new Map();
  records = records.map(r => {
    const t = typeMap.get(r.typeId);
    if (!t || isGlobalType(t) || typeOwnerId(t) === r.memberId) return r;
    const cloneKey = `${t.id}__${r.memberId}`;
    if (!clonedMap.has(cloneKey)) {
      const clone = { ...t, id: cloneKey, ownerMemberId: r.memberId, scope: 'private', sortOrder: typesForOwnerCount(types, r.memberId) + clonedMap.size + 1, createdAt: t.createdAt || now, updatedAt: t.updatedAt || now };
      clonedMap.set(cloneKey, clone);
      typeMap.set(cloneKey, clone);
    }
    return { ...r, typeId: cloneKey, updatedAt: r.updatedAt || now };
  });
  if (clonedMap.size) types = [...types, ...Array.from(clonedMap.values())];
  let groups = Array.isArray(d.coreSummaries || d.coreGroups) ? (d.coreSummaries || d.coreGroups).map((g, idx) => ({
    id: g.id || uid(),
    name: g.name || `核心汇总${idx + 1}`,
    typeIds: Array.from(new Set(Array.isArray(g.typeIds) ? g.typeIds.filter(Boolean) : [])),
    active: g.active !== false,
    sortOrder: Number(g.sortOrder || idx + 1),
    createdAt: g.createdAt || now,
    createdBy: g.createdBy || '',
    updatedAt: g.updatedAt || g.createdAt || now,
    updatedBy: g.updatedBy || '',
    deletedAt: g.deletedAt || ''
  })) : [];
  const reconciled = reconcileTypeCollections(types, records, groups);
  types = reconciled.types;
  records = reconciled.records;
  const finalTypeIds = new Set(types.map(t => t.id));
  groups = reconciled.groups.map(g => ({ ...g, typeIds: (g.typeIds || []).filter(id => finalTypeIds.has(id)) }));
  const typePools = {};
  if (d.typePools && typeof d.typePools === 'object') Object.entries(d.typePools).forEach(([mid, e]) => {
    if (mid && e && Array.isArray(e.ids)) typePools[mid] = { ids: Array.from(new Set(e.ids.filter(x => typeof x === 'string' && x))), updatedAt: String(e.updatedAt || '') };
  });
  return { version: 10, typePools, units, performanceManager: normalizeManager(d.performanceManager), registrationCode: d.registrationCode || base.registrationCode || '123456', settings, users, members, types, records, deletedRecords, deletedUsers, deletedMembers, coreSummaries: groups, updatedAt: d.updatedAt || now };
}
function downloadBlob(filename, blob) {
  if (IN_MINIPROGRAM) { showToast('微信小程序内无法直接下载文件，请使用电脑浏览器或 Android 版导出；日报文本汇总可直接复制'); return; }
  const bridge = window.AndroidBridge || window.Android;
  if (bridge && typeof bridge.saveBase64 === 'function') {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const base64 = String(reader.result || '').split(',')[1] || '';
        bridge.saveBase64(filename, blob.type || 'application/octet-stream', base64);
      } catch (err) {
        console.error(err);
        showToast('文件保存失败，请检查存储权限');
      }
    };
    reader.readAsDataURL(blob);
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function downloadFile(filename, content, type) {
  downloadBlob(filename, new Blob([content], { type }));
}
function excelCell(v) {
  return safeHtml(v ?? '');
}
function txtUnitSuffix(unit) {
  const u = String(unit || '').trim();
  const map = {
    '万': 'w', '万元': 'w', 'w': 'w', 'W': 'w',
    '克': 'g', 'g': 'g', 'G': 'g',
    '张': '', '个': '', '户': '', '笔': '', '人': '', '次': '', '条': '', '份': ''
  };
  return Object.prototype.hasOwnProperty.call(map, u) ? map[u] : u;
}
function formatTxtNumber(value) {
  const n = Number(value || 0);
  if (Number.isInteger(n)) return String(n);
  return String(Math.round(n * 100) / 100).replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1');
}
function orderedTxtSummary(records) {
  const map = new Map();
  records.forEach(r => {
    const t = typeById(r.typeId) || { id: r.typeId, name: '已删除类型', unit: '', color: '#98A2B3', sortOrder: 999999 };
    if (!map.has(t.id)) map.set(t.id, { type: t, value: 0, count: 0 });
    const item = map.get(t.id);
    item.value += Number(r.value || 0);
    item.count += 1;
  });
  const typeOrder = new Map((state.types || []).map((t, idx) => [t.id, idx]));
  return Array.from(map.values())
    .filter(x => Number(x.value || 0) !== 0)
    .sort((a, b) => {
      const ag = isGlobalType(a.type) ? 0 : 1;
      const bg = isGlobalType(b.type) ? 0 : 1;
      return ag - bg
        || Number(a.type.sortOrder || 0) - Number(b.type.sortOrder || 0)
        || (typeOrder.get(a.type.id) ?? 999999) - (typeOrder.get(b.type.id) ?? 999999)
        || String(a.type.name || '').localeCompare(String(b.type.name || ''), 'zh-CN');
    });
}
// ---- 数据工具：取数范围与月份（一级管理员可选单位；二级管理员本单位；普通员工仅本人；均按月）----
function toolMonth() {
  const v = document.getElementById('toolMonth')?.value;
  return /^\d{4}-\d{2}$/.test(v || '') ? v : (window.__toolMonth || window.__selectedMonth || monthStr());
}
function toolUnitFilter() {
  const user = currentUser();
  if (isUnitAdmin(user)) return normalizeUnitCode(user.unitCode);
  if (!isSuperAdmin(user)) return 'all';
  return document.getElementById('toolUnit')?.value || window.__toolUnit || 'all';
}
function toolScopeMembers(user = currentUser()) {
  let list = managedMembers(user);
  if (isSuperAdmin(user)) {
    const f = toolUnitFilter();
    if (f !== 'all') list = list.filter(m => (f === UNIT_NONE ? !memberUnitCode(m.id) : memberUnitCode(m.id) === f));
  }
  return list;
}
function toolScopeRecords(user = currentUser()) {
  const month = toolMonth();
  const ids = new Set(toolScopeMembers(user).map(m => m.id));
  const allUnits = isSuperAdmin(user) && toolUnitFilter() === 'all';
  return accessibleRecords(state.records, user).filter(r => r.date && String(r.date).startsWith(month) && (allUnits || ids.has(r.memberId)));
}
function toolScopeText(user = currentUser()) {
  if (isSuperAdmin(user)) { const f = toolUnitFilter(); return f === 'all' ? '全部单位' : (f === UNIT_NONE ? '未分配单位' : unitLabel(f)); }
  if (isUnitAdmin(user)) return unitLabel(user.unitCode);
  return `${memberById(user?.memberId)?.name || user?.displayName || user?.username || ''} 的个人数据`;
}
function toolUnitTag(user = currentUser()) {
  if (isSuperAdmin(user)) { const f = toolUnitFilter(); return f === 'all' ? '全部单位' : (f === UNIT_NONE ? '未分配单位' : f); }
  if (isUnitAdmin(user)) return normalizeUnitCode(user.unitCode);
  return '个人';
}
function toolManagerScope() { return isSuperAdmin() ? 'all' : (isUnitAdmin() ? 'unit' : 'self'); }
function memberMonthlyTxt(member, month, records) {
  const summary = window.__oneTimeManager ? orderedManagerTxtSummary(records) : orderedTxtSummary(records);
  const name = member?.name || member?.displayName || member?.username || '未命名';
  const lines = [`姓名：${name}`];
  if (summary.length) {
    lines.push('业绩类型，数量或者金额，单位');
    summary.forEach(x => lines.push(`${x.type.name}，${formatTxtNumber(x.value)}，${x.type.unit || '项'}`));
  } else {
    lines.push('业绩类型，数量或者金额，单位');
  }
  return lines.join('\n');
}
function safeFilename(name) {
  return String(name || '未命名').replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '') || '未命名';
}
function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1).replace(/\.0$/, '')} KB`;
  return `${(n / 1024 / 1024).toFixed(2).replace(/\.00$/, '')} MB`;
}
async function syncLatestBeforeExport() {
  if (!checkConfig()) return false;
  showToast('正在同步最新云端数据…');
  const ok = syncMeta.pending ? await pushToYunduan(false) : await pullFromYunduan(false);
  if (!ok && navigator.onLine !== false) showToast('同步失败：请检查云端配置、Token 或网络后再导出');
  return ok || navigator.onLine === false;
}
function crc32(bytes) {
  let crc = -1;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (0xEDB88320 & -(crc & 1));
  }
  return (crc ^ -1) >>> 0;
}
function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { dosTime, dosDate };
}
function writeU16(view, offset, value) { view.setUint16(offset, value, true); return offset + 2; }
function writeU32(view, offset, value) { view.setUint32(offset, value >>> 0, true); return offset + 4; }
function concatUint8Arrays(parts, totalLength = parts.reduce((sum, part) => sum + part.length, 0)) {
  const out = new Uint8Array(totalLength);
  let offset = 0;
  parts.forEach(part => { out.set(part, offset); offset += part.length; });
  return out;
}
function zipStoredBlob(files, mimeType = 'application/zip') {
  const encoder = new TextEncoder();
  const { dosTime, dosDate } = dosDateTime();
  const locals = [];
  const centrals = [];
  let offset = 0;
  files.forEach(file => {
    const nameBytes = encoder.encode(file.name);
    const dataBytes = encoder.encode(file.content);
    const crc = crc32(dataBytes);
    const local = new Uint8Array(30 + nameBytes.length);
    let p = 0;
    const lv = new DataView(local.buffer);
    p = writeU32(lv, p, 0x04034b50);
    p = writeU16(lv, p, 20);
    p = writeU16(lv, p, 0x0800);
    p = writeU16(lv, p, 0);
    p = writeU16(lv, p, dosTime);
    p = writeU16(lv, p, dosDate);
    p = writeU32(lv, p, crc);
    p = writeU32(lv, p, dataBytes.length);
    p = writeU32(lv, p, dataBytes.length);
    p = writeU16(lv, p, nameBytes.length);
    p = writeU16(lv, p, 0);
    local.set(nameBytes, p);
    locals.push(local, dataBytes);

    const central = new Uint8Array(46 + nameBytes.length);
    p = 0;
    const cv = new DataView(central.buffer);
    p = writeU32(cv, p, 0x02014b50);
    p = writeU16(cv, p, 20);
    p = writeU16(cv, p, 20);
    p = writeU16(cv, p, 0x0800);
    p = writeU16(cv, p, 0);
    p = writeU16(cv, p, dosTime);
    p = writeU16(cv, p, dosDate);
    p = writeU32(cv, p, crc);
    p = writeU32(cv, p, dataBytes.length);
    p = writeU32(cv, p, dataBytes.length);
    p = writeU16(cv, p, nameBytes.length);
    p = writeU16(cv, p, 0);
    p = writeU16(cv, p, 0);
    p = writeU16(cv, p, 0);
    p = writeU16(cv, p, 0);
    p = writeU32(cv, p, 0);
    p = writeU32(cv, p, offset);
    central.set(nameBytes, p);
    centrals.push(central);
    offset += local.length + dataBytes.length;
  });
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = new Uint8Array(22);
  let p = 0;
  const ev = new DataView(end.buffer);
  p = writeU32(ev, p, 0x06054b50);
  p = writeU16(ev, p, 0);
  p = writeU16(ev, p, 0);
  p = writeU16(ev, p, files.length);
  p = writeU16(ev, p, files.length);
  p = writeU32(ev, p, centralSize);
  p = writeU32(ev, p, offset);
  p = writeU16(ev, p, 0);
  return new Blob([concatUint8Arrays([...locals, ...centrals, end])], { type: mimeType });
}
async function exportTxt() {
  if (!requireAuth('请先登录后再导出数据')) return;
  if (!(await syncLatestBeforeExport())) return;
  const user = currentUser();
  if (!user) { page = 'auth'; render(); showToast('云端账号数据已更新，请重新登录后导出'); return; }
  const month = toolMonth();
  if (isManager(user)) {
    const activeMembers = toolScopeMembers(user).filter(m => m.active !== false);
    const files = activeMembers.map(m => {
      const records = monthRecords(month, m.id);
      return records.length ? { name: `${safeFilename(m.name)}_${month}.txt`, content: '\ufeff' + memberMonthlyTxt(m, month, records) } : null;
    }).filter(Boolean);
    if (!files.length) { showToast(`${month} 暂无可导出的业绩`); return; }
    const zipBlob = zipStoredBlob(files);
    downloadBlob(`${month}_${safeFilename(toolUnitTag(user))}_业绩TXT.zip`, zipBlob);
    window.__oneTimeManager=false;
    showToast(`导出完成：导出人数 ${files.length}，TXT 文件数 ${files.length}，ZIP 文件大小 ${formatBytes(zipBlob.size)}`);
  } else {
    const m = memberById(user.memberId) || { name: user.displayName || user.username };
    const records = monthRecords(month, user.memberId);
    downloadFile(`${safeFilename(m.name)}_${month}.txt`, '\ufeff' + memberMonthlyTxt(m, month, records), 'text/plain;charset=utf-8');
    window.__oneTimeManager=false;
    showToast(`导出完成：${safeFilename(m.name)}_${month}.txt`);
  }
}
function xlsxXmlEscape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
function xlsxColumnName(index) {
  let n = Number(index || 0);
  let out = '';
  while (n > 0) {
    n -= 1;
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26);
  }
  return out || 'A';
}
function xlsxInlineCell(ref, value, style = 0) {
  return `<c r="${ref}" t="inlineStr" s="${style}"><is><t xml:space="preserve">${xlsxXmlEscape(value)}</t></is></c>`;
}
function xlsxNumberCell(ref, value, style = 0) {
  const n = Number(value || 0);
  return `<c r="${ref}" s="${style}"><v>${Number.isFinite(n) ? n : 0}</v></c>`;
}
function xlsxFormulaCell(ref, formula, cachedValue, style = 0) {
  const n = Number(cachedValue || 0);
  return `<c r="${ref}" s="${style}"><f>${xlsxXmlEscape(formula)}</f><v>${Number.isFinite(n) ? n : 0}</v></c>`;
}
function buildMonthlySummaryXlsx(month, members, types, totals, quickMode = false, hideManagerAmounts = false) {
  const lastColumnIndex = types.length + (hideManagerAmounts ? 1 : 2);
  const firstDataRow = hideManagerAmounts ? 3 : 4;
  const lastTypeColumnIndex = types.length + 1;
  const lastColumn = xlsxColumnName(lastColumnIndex);
  const lastRow = Math.max(hideManagerAmounts ? 2 : 3, members.length + firstDataRow - 1);
  const now = new Date().toISOString();
  const titleRowCells = [xlsxInlineCell('A1', '人员姓名/业绩类型', 1)];
  types.forEach((t, index) => titleRowCells.push(xlsxInlineCell(`${xlsxColumnName(index + 2)}1`, t.name || '', 1)));
  if (!hideManagerAmounts) titleRowCells.push(xlsxInlineCell(`${lastColumn}1`, quickMode ? '有业绩类型数' : '总业绩金额（元）', 5));

  const unitRowCells = [xlsxInlineCell('A2', '业绩单位', 2)];
  types.forEach((t, index) => unitRowCells.push(xlsxInlineCell(`${xlsxColumnName(index + 2)}2`, t.unit || '项', 2)));
  if (!hideManagerAmounts) unitRowCells.push(xlsxInlineCell(`${lastColumn}2`, '不同单位不相加', 2));
  const priceRowCells = [xlsxInlineCell('A3', quickMode ? '统计说明' : '业绩定价（元）', 2)];
  types.forEach((t, index) => {
    const price = typePrice(t);
    priceRowCells.push(quickMode ? xlsxInlineCell(`${xlsxColumnName(index + 2)}3`, t.unit || '项', 2) : xlsxNumberCell(`${xlsxColumnName(index + 2)}3`, price === null ? 0 : price, price === null ? 7 : 8));
  });
  priceRowCells.push(xlsxInlineCell(`${lastColumn}3`, quickMode ? '不同单位不相加' : '未定价按0元', 2));

  const dataRows = members.map((m, memberIndex) => {
    const rowNumber = memberIndex + firstDataRow;
    const cells = [xlsxInlineCell(`A${rowNumber}`, m.name || '', 3)];
    let cachedTotal = 0;
    types.forEach((t, typeIndex) => {
      const value = Number(totals.get(`${m.id}@@${t.id}`) || 0);
      const price = typePrice(t) ?? 0;
      cachedTotal += quickMode ? (value !== 0 ? 1 : 0) : value * price;
      cells.push(xlsxNumberCell(`${xlsxColumnName(typeIndex + 2)}${rowNumber}`, value, 4));
    });
    const formula = types.length
      ? (quickMode ? `COUNTIF(B${rowNumber}:${xlsxColumnName(lastTypeColumnIndex)}${rowNumber},">0")` : `SUMPRODUCT(B${rowNumber}:${xlsxColumnName(lastTypeColumnIndex)}${rowNumber},$B$3:$${xlsxColumnName(lastTypeColumnIndex)}$3)`)
      : '0';
    if (!hideManagerAmounts) cells.push(xlsxFormulaCell(`${lastColumn}${rowNumber}`, formula, cachedTotal, quickMode ? 4 : 6));
    return `<row r="${rowNumber}" ht="26" customHeight="1">${cells.join('')}</row>`;
  }).join('');

  const typeColumns = types.map((t, index) => {
    const width = Math.min(24, Math.max(12, Array.from(String(t.name || '')).length * 2 + 4));
    const colIndex = index + 2;
    return `<col min="${colIndex}" max="${colIndex}" width="${width}" customWidth="1"/>`;
  }).join('');
  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:${lastColumn}${lastRow}"/>
  <sheetViews><sheetView workbookViewId="0" showGridLines="0"><pane xSplit="1" ySplit="${hideManagerAmounts ? 2 : 3}" topLeftCell="${hideManagerAmounts ? 'B3' : 'B4'}" activePane="bottomRight" state="frozen"/><selection pane="topRight" activeCell="B1" sqref="B1"/><selection pane="bottomLeft" activeCell="A${firstDataRow}" sqref="A${firstDataRow}"/><selection pane="bottomRight" activeCell="B${firstDataRow}" sqref="B${firstDataRow}"/></sheetView></sheetViews>
  <sheetFormatPr defaultRowHeight="20"/>
  <cols><col min="1" max="1" width="18" customWidth="1"/>${typeColumns}${hideManagerAmounts ? '' : `<col min="${lastColumnIndex}" max="${lastColumnIndex}" width="20" customWidth="1"/>`}</cols>
  <sheetData>
    <row r="1" ht="32" customHeight="1">${titleRowCells.join('')}</row>
    <row r="2" ht="28" customHeight="1">${unitRowCells.join('')}</row>
    ${hideManagerAmounts ? '' : `<row r="3" ht="28" customHeight="1">${priceRowCells.join('')}</row>`}
    ${dataRows}
  </sheetData>
  <sheetProtection sheet="0" objects="0" scenarios="0"/>
  <pageMargins left="0.3" right="0.3" top="0.5" bottom="0.5" header="0.2" footer="0.2"/>
  <pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"/>
</worksheet>`;
  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="3"><numFmt numFmtId="164" formatCode="¥#,##0.00;[Red]-¥#,##0.00"/><numFmt numFmtId="165" formatCode="0.00"/><numFmt numFmtId="166" formatCode="0.##"/></numFmts>
  <fonts count="4">
    <font><sz val="11"/><name val="Microsoft YaHei"/><family val="2"/><charset val="134"/></font>
    <font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Microsoft YaHei"/><family val="2"/><charset val="134"/></font>
    <font><b/><color rgb="FF155EEF"/><sz val="11"/><name val="Microsoft YaHei"/><family val="2"/><charset val="134"/></font>
    <font><b/><color rgb="FFFFFFFF"/><sz val="12"/><name val="Microsoft YaHei"/><family val="2"/><charset val="134"/></font>
  </fonts>
  <fills count="7"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF155EEF"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFEAF1FF"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF8FAFC"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FF079455"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFF1E8"/><bgColor indexed="64"/></patternFill></fill></fills>
  <borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FFD0D5DD"/></left><right style="thin"><color rgb="FFD0D5DD"/></right><top style="thin"><color rgb="FFD0D5DD"/></top><bottom style="thin"><color rgb="FFD0D5DD"/></bottom><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="9">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="2" fillId="4" borderId="1" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="166" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="3" fillId="5" borderId="1" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="164" fontId="2" fillId="4" borderId="1" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="164" fontId="2" fillId="6" borderId="1" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="164" fontId="2" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
  </cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
  <dxfs count="0"/><tableStyles count="0" defaultTableStyle="TableStyleMedium2" defaultPivotStyle="PivotStyleLight16"/>
</styleSheet>`;
  const files = [
    { name: '[Content_Types].xml', content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>` },
    { name: '_rels/.rels', content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>` },
    { name: 'docProps/core.xml', content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:creator>业绩助手</dc:creator><cp:lastModifiedBy>业绩助手</cp:lastModifiedBy><dc:title>${xlsxXmlEscape(month)} 全员当月业绩汇总</dc:title><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>` },
    { name: 'docProps/app.xml', content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>业绩助手</Application><DocSecurity>0</DocSecurity><ScaleCrop>false</ScaleCrop><HeadingPairs><vt:vector size="2" baseType="variant"><vt:variant><vt:lpstr>工作表</vt:lpstr></vt:variant><vt:variant><vt:i4>1</vt:i4></vt:variant></vt:vector></HeadingPairs><TitlesOfParts><vt:vector size="1" baseType="lpstr"><vt:lpstr>当月全员汇总</vt:lpstr></vt:vector></TitlesOfParts><Company></Company><LinksUpToDate>false</LinksUpToDate><SharedDoc>false</SharedDoc><HyperlinksChanged>false</HyperlinksChanged><AppVersion>1.0</AppVersion></Properties>` },
    { name: 'xl/workbook.xml', content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView xWindow="0" yWindow="0" windowWidth="24000" windowHeight="15000"/></bookViews><sheets><sheet name="当月全员汇总" sheetId="1" r:id="rId1"/></sheets><calcPr calcId="191029" calcMode="auto" fullCalcOnLoad="1" forceFullCalc="1"/></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { name: 'xl/styles.xml', content: stylesXml },
    { name: 'xl/worksheets/sheet1.xml', content: sheetXml }
  ];
  return zipStoredBlob(files, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
}
async function exportMonthlyAllSummaryExcel() {
  if (!requireAuth('请先登录后再导出数据')) return;
  const user = currentUser();
  if (!isManager(user)) { showToast('只有管理员可以导出全员当月汇总'); return; }
  if (!(await syncLatestBeforeExport())) return;
  const month = toolMonth();
  const members = toolScopeMembers(user).filter(m => m.active !== false).slice().sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN'));
  const types = (state.types || []).filter(t => t.active !== false).slice().sort((a, b) => {
    const aGlobal = isGlobalType(a) ? 0 : 1;
    const bGlobal = isGlobalType(b) ? 0 : 1;
    return aGlobal - bGlobal || Number(a.sortOrder || 0) - Number(b.sortOrder || 0) || String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
  });
  const records = toolScopeRecords(user);
  const totals = new Map();
  records.forEach(r => {
    const key = `${r.memberId}@@${r.typeId}`;
    totals.set(key, (totals.get(key) || 0) + Number(r.value || 0));
  });
  const xlsxBlob = buildMonthlySummaryXlsx(month, members, types, totals);
  downloadBlob(`${month}_${safeFilename(toolUnitTag(user))}_业绩汇总.xlsx`, xlsxBlob);
  const unpricedTypes = types.filter(t => typePrice(t) === null).length;
  showToast(`已导出 XLSX：${members.length} 人，${types.length} 个业绩类型${unpricedTypes ? `，${unpricedTypes} 个未定价类型按0元计算` : ''}`);
}

function exportExcel() {
  if (!requireAuth('请先登录后再导出数据')) return;
  const user = currentUser();
  const includeAmounts = canViewAnyAmount(user);
  const month = toolMonth();
  const records = toolScopeRecords(user).slice().sort((a, b) => (a.memberId || '').localeCompare(b.memberId || '') || (a.typeId || '').localeCompare(b.typeId || '') || (a.date || '').localeCompare(b.date || '') || (a.createdAt || '').localeCompare(b.createdAt || ''));
  const summary = typeSummary(records);
  const members = memberSummary(records);
  const scope = `${month} · ${toolScopeText(user)}`;
  const summaryRows = summary.map(x => `<tr><td>${excelCell(x.type.name)}</td><td>${excelCell(x.type.unit)}</td>${includeAmounts ? `<td class="num">${typePrice(x.type) === null ? '待定价' : typePrice(x.type)}</td>` : ''}<td class="num">${x.value}</td>${includeAmounts ? `<td class="num">${typePrice(x.type) === null ? '待定价' : x.totalPrice}</td>` : ''}<td class="num">${x.count}</td></tr>`).join('') || `<tr><td colspan="${includeAmounts ? 6 : 4}">暂无数据</td></tr>`;
  const memberRows = members.map(x => `<tr><td>${excelCell(x.member.name)}</td><td>${excelCell(x.member.role || '')}</td><td class="num">${x.count}</td><td class="num">${x.typeCount}</td>${includeAmounts ? `<td class="num">${x.totalPrice}</td><td class="num">${x.unpricedCount}</td>` : ''}</tr>`).join('') || `<tr><td colspan="${includeAmounts ? 6 : 4}">暂无数据</td></tr>`;
  const detailRows = records.map((r, i) => {
    const t = typeById(r.typeId) || { name:'已删除类型', unit:'', price:null };
    const m = memberById(r.memberId) || { name:'未分配成员', role:'' };
    const rp = recordPrice(r);
    return `<tr><td>${i + 1}</td><td>${excelCell(r.date)}</td><td>${excelCell(m.name)}</td><td>${excelCell(m.role || '')}</td><td>${excelCell(t.name)}</td><td class="num">${Number(r.value || 0)}</td><td>${excelCell(t.unit)}</td>${includeAmounts ? `<td class="num">${typePrice(t) === null ? '待定价' : typePrice(t)}</td><td class="num">${rp === null ? '待定价' : rp}</td>` : ''}<td>${excelCell(r.remark || '')}</td><td>${excelCell(formatDateTime(r.createdAt))}</td></tr>`;
  }).join('') || `<tr><td colspan="${includeAmounts ? 11 : 9}">暂无明细记录</td></tr>`;
  const grouped = summary.map(x => {
    const rows = records.filter(r => r.typeId === x.type.id).map((r, idx) => {
      const m = memberById(r.memberId) || { name:'未分配成员', role:'' };
      const rp = recordPrice(r);
      return `<tr><td>${idx + 1}</td><td>${excelCell(r.date)}</td><td>${excelCell(m.name)}</td><td class="num">${Number(r.value || 0)}</td><td>${excelCell(x.type.unit)}</td>${includeAmounts ? `<td class="num">${typePrice(x.type) === null ? '待定价' : typePrice(x.type)}</td><td class="num">${rp === null ? '待定价' : rp}</td>` : ''}<td>${excelCell(r.remark || '')}</td></tr>`;
    }).join('');
    return `<h2>${excelCell(x.type.name)} - 每次上传记录</h2><table><thead><tr><th>序号</th><th>日期</th><th>成员</th><th>本次上传数值</th><th>单位</th>${includeAmounts ? '<th>单价（元）</th><th>本次总价（元）</th>' : ''}<th>备注</th></tr></thead><tbody>${rows}<tr class="total"><td colspan="3">${excelCell(x.type.name)} 汇总</td><td class="num">${x.value}</td><td>${excelCell(x.type.unit)}</td>${includeAmounts ? `<td class="num">${typePrice(x.type) === null ? '待定价' : typePrice(x.type)}</td><td class="num">${typePrice(x.type) === null ? '待定价' : x.totalPrice}</td>` : ''}<td>共 ${x.count} 笔</td></tr></tbody></table>`;
  }).join('');
  const html = `<!doctype html><html><head><meta charset="UTF-8"><style>
    body{font-family:Arial,'Microsoft YaHei',sans-serif;color:#111827;} h1{font-size:22px;margin:0 0 8px;} h2{font-size:17px;margin:24px 0 8px;color:#155eef;} p{color:#475467;margin:4px 0 14px;} table{border-collapse:collapse;width:100%;margin-bottom:12px;} th{background:#eaf1ff;color:#155eef;font-weight:700;} th,td{border:1px solid #d0d5dd;padding:8px;mso-number-format:'\@';} td.num{mso-number-format:'0.00';text-align:right;} tr.total td{background:#f8fafc;font-weight:700;}
  </style></head><body>
    <h1>${includeAmounts ? '业绩数据与价格导出' : '业绩数据导出'}</h1><p>导出范围：${excelCell(scope)}；导出时间：${excelCell(nowLocalText())}；${includeAmounts ? '金额按导出时管理员设置的当前单价计算。' : '管理员已关闭普通用户金额显示，本文件不包含单价和金额字段。'}</p>
    <h2>业绩类型汇总</h2><table><thead><tr><th>业绩类型</th><th>单位</th>${includeAmounts ? '<th>单价（元）</th>' : ''}<th>总数量</th>${includeAmounts ? '<th>总价格（元）</th>' : ''}<th>上传笔数</th></tr></thead><tbody>${summaryRows}</tbody></table>
    <h2>成员汇总</h2><table><thead><tr><th>成员</th><th>岗位</th><th>上传笔数</th><th>类型数</th>${includeAmounts ? '<th>总价格（元）</th><th>待定价笔数</th>' : ''}</tr></thead><tbody>${memberRows}</tbody></table>
    <h2>全部明细记录</h2><table><thead><tr><th>序号</th><th>日期</th><th>成员</th><th>岗位</th><th>业绩类型</th><th>本次数值</th><th>单位</th>${includeAmounts ? '<th>单价（元）</th><th>本次总价（元）</th>' : ''}<th>备注</th><th>上传时间</th></tr></thead><tbody>${detailRows}</tbody></table>
    ${grouped || '<h2>按业绩类型分组</h2><p>暂无数据</p>'}
  </body></html>`;
  downloadFile(`${includeAmounts ? '业绩价格导出' : '业绩数据导出'}_${month}_${safeFilename(toolUnitTag(user))}.xls`, '\ufeff' + html, 'application/vnd.ms-excel;charset=utf-8');
}
function exportCsv() {
  if (!requireAuth('请先登录后再导出数据')) return;
  const user = currentUser();
  const includeAmounts = canViewAnyAmount(user);
  const month = toolMonth();
  const records = toolScopeRecords(user);
  const header = ['日期', '成员', '岗位', '类型', '数值', '单位', ...(includeAmounts ? ['单价（元）', '总价格（元）'] : []), '备注', '上传时间'];
  const rows = records.map(r => {
    const t = typeById(r.typeId) || { name:'已删除类型', unit:'', price:null };
    const m = memberById(r.memberId) || { name:'未分配成员', role:'' };
    const rp = recordPrice(r);
    return [r.date, m.name, m.role || '', t.name, r.value, t.unit, ...(includeAmounts ? [typePrice(t) === null ? '待定价' : typePrice(t), rp === null ? '待定价' : rp] : []), r.remark || '', formatDateTime(r.createdAt)];
  });
  const csv = [header, ...rows].map(row => row.map(v => `"${String(v).replace(/"/g,'""')}"`).join(',')).join('\n');
  downloadFile(`${includeAmounts ? 'performance-records-with-price' : 'performance-records'}_${month}_${safeFilename(toolUnitTag(user))}.csv`, '\ufeff' + csv, 'text/csv;charset=utf-8');
}

window.openPerformanceEntryFromNotification = () => {
  if (!currentUser()) return;
  page = 'add';
  render();
  setTimeout(() => document.querySelector('#recordForm input, #recordForm select')?.focus?.(), 120);
};

document.querySelectorAll('.tabbar button').forEach(b => b.onclick = () => {
  if (!requireAuth('请先登录后再使用')) return;
  page = b.dataset.page; render();
});
document.getElementById('syncBtn').onclick = () => pushToYunduan(true);
document.getElementById('favHeaderBtn').onclick = openFavoritePanel;
document.getElementById('managerHeaderBtn').onclick=openManager;
document.getElementById('quickHeaderBtn').onclick=openQuickTools;
document.getElementById('quickHeaderBackBtn').onclick=()=>{captureQuickDraft();closeQuickTools();};
document.getElementById('managerBackBtn').onclick=()=>{page='settings';render();};
window.addEventListener('online', async () => {
  saveSyncMeta({ status: syncMeta.pending ? 'pending' : 'idle' });
  await flushPendingSessionReleases();
  if (currentUser() && cloudReady()) setTimeout(() => syncMeta.pending ? pushToYunduan(false) : pullFromYunduan(false), 300);
});
window.addEventListener('offline', () => saveSyncMeta({ status: 'offline' }));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && currentUser() && cloudReady() && syncMeta.pending && !syncInFlight) pushToYunduan(false);
  if (document.visibilityState === 'visible' && currentUser() && cloudReady()) {
    setTimeout(() => syncMeta.pending ? pushToYunduan(false) : pullFromYunduan(false), 350);
  }
});
setInterval(() => {
  if (!currentUser() || !cloudReady() || syncInFlight) return;
  syncMeta.pending ? pushToYunduan(false) : pullFromYunduan(false);
}, 90000);
if (!IN_MINIPROGRAM && 'serviceWorker' in navigator) window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
if (hasNativeReminder()) { applyNativeReminder(reminderSettings); readNativeReminderStatus(); } else scheduleBrowserReminderLoop();
render();
setTimeout(async () => {
  await flushPendingSessionReleases();
  if (currentUser() && cloudReady()) syncMeta.pending ? pushToYunduan(false) : pullFromYunduan(false);
}, 900);
