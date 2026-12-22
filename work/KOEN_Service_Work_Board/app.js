import { db } from "./firebase.js";
import {
  ref, onValue, update, get, set, serverTimestamp, runTransaction
} from "https://www.gstatic.com/firebasejs/9.22.2/firebase-database.js";

const $ = (id) => document.getElementById(id);
const tabs = document.querySelectorAll(".tab");

/* =========================
   Date helpers
========================= */
const pad2 = (n)=>String(n).padStart(2,"0");
const wday = ["일","월","화","수","목","금","토"];

function isoFromDate(d){
  return `${d.getFullYear()}-${pad2(d.getMonth()+1)}-${pad2(d.getDate())}`;
}
const kstDateFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Seoul", year:"numeric", month:"2-digit", day:"2-digit"
});
function isoToday(){
  const parts = Object.fromEntries(kstDateFormat.formatToParts(new Date()).map(p=>[p.type,p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
function isoYesterday(){ return isoMinusDays(isoToday(), 1); }
function prettyK(iso){
  const [Y,M,D] = iso.split("-").map(Number);
  const dt = new Date(Y, M-1, D);
  const yy = String(Y).slice(2);
  return `${yy}.${pad2(M)}.${pad2(D)}(${wday[dt.getDay()]})`;
}

/* =========================
   ✅ Admin PIN (초기 1225) - DB에 없으면 생성
========================= */
const ADMIN_SETTINGS_PATH = "admin/settings"; // { pin: "1225", updatedAt: ... }

async function ensureAdminPin(){
  try{
    const snap = await get(ref(db, ADMIN_SETTINGS_PATH));
    const v = snap.val();
    if (!v || !v.pin){
      await set(ref(db, ADMIN_SETTINGS_PATH), {
        pin: "1225",
        updatedAt: serverTimestamp()
      });
    }
  }catch(e){
    // console.warn(e);
  }
}

/* =========================
   ✅ 입력 중 저장/리렌더로 커서 튐 방지 (핵심)
   - onValue가 입력 중인 필드를 setFieldValue로 덮어쓰지 못하게 보호
   - 한글 IME(composition) 중에는 무조건 보호
========================= */
const EDIT_STATE = new Map(); // key: areaId -> { dirty:boolean, lastEdit:number, composing:boolean }

function markEditing(areaId, patch){
  const cur = EDIT_STATE.get(areaId) || { dirty:false, lastEdit:0, composing:false };
  EDIT_STATE.set(areaId, { ...cur, ...patch });
}
function isEditingNow(areaId){
  const s = EDIT_STATE.get(areaId);
  if(!s) return false;
  if(s.composing) return true;
  return s.dirty;
}

/* ==========================
   Rich Text (Bold / Red / Blue)
   - textarea 숨기고 contenteditable 사용
   - DB에는 HTML로 저장
   - ✅ 상단 고정 툴바(Top Bar) 1개만 사용
========================== */
function looksLikeHtml(s){
  if (!s) return false;
  return /<\/?[a-z][\s\S]*>/i.test(s);
}
function escapeHtml(s){
  return (s ?? "")
    .replaceAll("&","&amp;")
    .replaceAll("<","&lt;")
    .replaceAll(">","&gt;")
    .replaceAll('"',"&quot;")
    .replaceAll("'","&#039;");
}
function htmlToText(html){
  const div = document.createElement("div");
  div.innerHTML = html || "";
  div.querySelectorAll("br").forEach(br => br.replaceWith("\n"));
  div.querySelectorAll("p,div").forEach(el => {
    if (el !== div) el.appendChild(document.createTextNode("\n"));
  });
  return div.textContent.replace(/\n{3,}/g, "\n\n").trim();
}

/* ✅ 마지막으로 편집/터치한 에디터 기억 */
let ACTIVE_RICH_BOX = null;

function applyToActiveRich(cmd){
  const box = ACTIVE_RICH_BOX;
  if (!box) return;

  box.focus();

  try{
    if (cmd === "bold") document.execCommand("bold");
    if (cmd === "red")  document.execCommand("foreColor", false, "#dc2626");
    if (cmd === "blue") document.execCommand("foreColor", false, "#2563eb");
  }catch(e){}

  const ta = box._ta;
  if (ta) syncRichToTextarea(ta);
}

function attachTopToolbar(){
  const bar = document.getElementById("topRtBar");
  if (!bar) return;

  bar.addEventListener("click", (e)=>{
    const btn = e.target.closest("button[data-cmd]");
    if (!btn) return;
    applyToActiveRich(btn.dataset.cmd);
  });
}

function enhanceTextareaToRich(id){
  const ta = document.getElementById(id);
  if (!ta) return;
  if (ta.dataset.rich === "1") return;

  const wrap = document.createElement("div");
  wrap.className = "rtWrap";

  const box = document.createElement("div");
  box.className = "rtBox";
  box.contentEditable = "true";
  box.setAttribute("role", "textbox");
  box.setAttribute("aria-label", "rich editor");

  const raw = ta.value || "";
  box.innerHTML = looksLikeHtml(raw) ? raw : escapeHtml(raw).replaceAll("\n","<br>");

  ta.style.display = "none";
  ta.dataset.rich = "1";
  ta._richBox = box;

  box._ta = ta;

  ta.parentNode.insertBefore(wrap, ta);
  wrap.appendChild(ta);
  wrap.appendChild(box);

  box.addEventListener("focusin", ()=>{ ACTIVE_RICH_BOX = box; });
  box.addEventListener("pointerdown", ()=>{ ACTIVE_RICH_BOX = box; });
  box.addEventListener("touchstart", ()=>{ ACTIVE_RICH_BOX = box; }, {passive:true});

  // ✅ IME 보호: contenteditable 조합 중에도 보호
  box.addEventListener("compositionstart", ()=>{
    markEditing(ta.id, { composing:true, dirty:true, lastEdit: Date.now() });
  });
  box.addEventListener("compositionend", ()=>{
    markEditing(ta.id, { composing:false, dirty:true, lastEdit: Date.now() });
    syncRichToTextarea(ta);
  });

  box.addEventListener("input", ()=>{
    markEditing(ta.id, { dirty:true, lastEdit: Date.now() });
    syncRichToTextarea(ta);
  });

  box.addEventListener("paste", (e)=>{
    e.preventDefault();
    const text = (e.clipboardData || window.clipboardData).getData("text/plain");
    document.execCommand("insertText", false, text);
    markEditing(ta.id, { dirty:true, lastEdit: Date.now() });
    syncRichToTextarea(ta);
  });

  if (!ACTIVE_RICH_BOX) ACTIVE_RICH_BOX = box;
}

function syncRichToTextarea(ta){
  if (!ta || !ta._richBox) return;

  ta.value = ta._richBox.innerHTML;
  ta.dispatchEvent(new Event("input", { bubbles:true }));
  autoSizeRich(ta._richBox);
}

function setFieldValue(id, v){
  const el = document.getElementById(id);
  if (!el) return;

  el.value = v ?? "";

  if (el._richBox){
    const raw = el.value || "";
    el._richBox.innerHTML = looksLikeHtml(raw) ? raw : escapeHtml(raw).replaceAll("\n","<br>");
    autoSizeRich(el._richBox);
  }
}

// ✅ onValue에서 사용할 안전 setter (입력 중이면 덮어쓰기 금지)
function safeSetFieldValue(id, v){
  if (isEditingNow(id)) return;
  setFieldValue(id, v);
}

function autoSizeRich(box){
  if (!box) return;
  box.style.height = "auto";
  box.style.height = Math.min(box.scrollHeight, window.innerHeight * 0.70) + "px";
}

/* ==========================
   Paths
========================== */
const pathIBS  = (iso)=>`daily/IBS/${iso}`;
const pathMECH = (iso)=>`daily/MECH/${iso}`;
const pathELEC = (iso)=>`daily/ELEC/${iso}`;

/* ==========================
   Auto-save (debounce)
========================== */
const timers = new Map();
let editRevision = 0;
function setSaving(elStatus){ elStatus.textContent = "저장 중…"; }
function scheduleSave(key, fn){
  const old = timers.get(key);
  if (old) clearTimeout(old.timer);
  const job = { run:fn, timer:null };
  job.timer = setTimeout(()=>{
    if (timers.get(key) !== job) return;
    timers.delete(key);
    job.run();
  }, 1200);
  timers.set(key, job);
}
function flushPendingSaves(){
  const jobs = [...timers.values()];
  timers.clear();
  return Promise.all(jobs.map(job=>{
    clearTimeout(job.timer);
    return job.run();
  }));
}
function saveField(areaId, which, field, pathFn, statusEl, value, extra={}){
  const iso = which === "Y" ? ISO_YDAY : ISO_TODAY;
  const path = pathFn(iso);
  const revision = ++editRevision;
  markEditing(areaId, {dirty:true, lastEdit:Date.now(), revision});
  setSaving(statusEl);
  scheduleSave(`${path}:${field}`, async ()=>{
    try{
      await update(ref(db, path), {
        [field]:value, ...extra, updatedAt:serverTimestamp()
      });
      if (EDIT_STATE.get(areaId)?.revision === revision){
        markEditing(areaId, {dirty:false});
        statusEl.textContent = "저장 완료";
      }
      return true;
    }catch(e){
      console.error("작업사항 저장 실패", path, field, e);
      if (EDIT_STATE.get(areaId)?.revision === revision){
        statusEl.textContent = "저장 실패 - 다시 입력해 주세요";
      }
      return false;
    }
  });
}
document.addEventListener("visibilitychange", ()=>{
  if (document.visibilityState === "hidden") flushPendingSaves();
});
window.addEventListener("pagehide", ()=>{ flushPendingSaves(); });

/* ==========================
   Auto height (textarea + rtBox)
========================== */
function autoSize(el){
  if (!el) return;

  if (el.classList && el.classList.contains("rtBox")){
    autoSizeRich(el);
    return;
  }

  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, window.innerHeight * 0.70) + "px";
}
function autoSizeAll(){
  document.querySelectorAll("textarea").forEach(autoSize);
  document.querySelectorAll(".rtBox").forEach(autoSize);
}

/* ==========================
   Live date labels + midnight refresh
========================== */
let ISO_TODAY = isoToday();
let ISO_YDAY  = isoYesterday();

function refreshDateUI(){
  $("clockLabel").textContent = new Date().toLocaleString("ko-KR", {timeZone:"Asia/Seoul"});
  $("todayLabel").textContent = `오늘: ${prettyK(ISO_TODAY)}`;
  $("ydayLabel").textContent  = `어제: ${prettyK(ISO_YDAY)}`;

  $("ibsTDate").textContent = prettyK(ISO_TODAY);
  $("ibsYDate").textContent = prettyK(ISO_YDAY);

  $("mechTDate").textContent = prettyK(ISO_TODAY);
  $("mechYDate").textContent = prettyK(ISO_YDAY);

  $("elecTDate").textContent = prettyK(ISO_TODAY);
  $("elecYDate").textContent = prettyK(ISO_YDAY);
}

/* ==========================
   Bindings
========================== */
let unsubscribers = [];
function clearListeners(){
  unsubscribers.forEach(u=>{ try{u();}catch(e){} });
  unsubscribers = [];
}

function bindIBS(){
  const rY = ref(db, pathIBS(ISO_YDAY));
  const uY = onValue(rY, (snap)=>{
    const v = snap.val() || {};
    safeSetFieldValue("ibsY_handover", v.handover || "");
    safeSetFieldValue("ibsY_status",   v.status || "");
    safeSetFieldValue("ibsY_special",  v.special || "");
    const ts = v.updatedAt || null;
    $("ibsYStatus").textContent = ts ? `불러옴 (${new Date(ts).toLocaleString("ko-KR")})` : "불러옴";
    autoSizeAll();
  });

  const rT = ref(db, pathIBS(ISO_TODAY));
  const uT = onValue(rT, (snap)=>{
    const v = snap.val() || {};
    safeSetFieldValue("ibsT_handover", v.handover || "");
    safeSetFieldValue("ibsT_status",   v.status || "");
    safeSetFieldValue("ibsT_special",  v.special || "");
    const ts = v.updatedAt || null;
    $("ibsTStatus").textContent = ts ? `불러옴 (${new Date(ts).toLocaleString("ko-KR")})` : "불러옴";
    autoSizeAll();
  });

  const wire = (areaId, which, field) => {
    const ta = $(areaId);
    const statusEl = which === "Y" ? $("ibsYStatus") : $("ibsTStatus");
    if (!ta) return;

    // ✅ rebindAll 때마다 input 리스너 중복 방지
    const tag = `wired_${which}_${field}_${areaId}`;
    if (ta.dataset[tag] === "1") return;
    ta.dataset[tag] = "1";

    // ✅ 한글 IME 보호 (textarea 자체를 직접 쓰는 경우 대비)
    ta.addEventListener("compositionstart", ()=>{
      markEditing(areaId, { composing:true, dirty:true, lastEdit: Date.now() });
    });
    ta.addEventListener("compositionend", ()=>{
      markEditing(areaId, { composing:false, dirty:true, lastEdit: Date.now() });
      ta.dispatchEvent(new Event("input", {bubbles:true}));
    });

    ta.addEventListener("input", ()=>{
      markEditing(areaId, { dirty:true, lastEdit: Date.now() });

      autoSize(ta);
      if (EDIT_STATE.get(areaId)?.composing) return;
      saveField(areaId, which, field, pathIBS, statusEl, ta.value);
    });
  };

  wire("ibsY_handover","Y","handover");
  wire("ibsY_status","Y","status");
  wire("ibsY_special","Y","special");

  wire("ibsT_handover","T","handover");
  wire("ibsT_status","T","status");
  wire("ibsT_special","T","special");

  unsubscribers.push(uY, uT);
}

/* ==========================
   ✅ Carry Over (주말/연휴 포함)
========================== */
function dateFromIsoLocal(iso){
  const [Y,M,D] = iso.split("-").map(Number);
  return new Date(Y, M-1, D);
}
function isoMinusDays(iso, days){
  const d = dateFromIsoLocal(iso);
  d.setDate(d.getDate() - days);
  return isoFromDate(d);
}

// HTML 편집기의 <br>, &nbsp; 등 빈 표시도 실제 빈 칸으로 판정.
function hasWork(value){
  return htmlToText(typeof value === "string" ? value : "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "").trim().length > 0;
}
function canCarryOver(record){
  if (record.todayWorkManual === true) return false;
  if (!hasWork(record.todayWork)) return true;
  // 새 방식으로 자동 이월해 둔 내용이 그대로인 경우만 갱신.
  return typeof record.carriedValue === "string" &&
    record.todayWork === record.carriedValue;
}
async function findLatestTomorrowWorkBeforeToday(pathFn, targetIso, maxLookbackDays = 21){
  for (let i = 1; i <= maxLookbackDays; i++){
    const iso = isoMinusDays(targetIso, i);
    const snap = await get(ref(db, pathFn(iso)));
    const v = snap.val() || {};
    if (hasWork(v.tomorrowWork)) return {fromIso:iso, plan:v.tomorrowWork};
  }
  return null;
}
let bindingGeneration = 0;
const activeCarry = new Map();
function queueCarryOver(areaTodayId, pathFn, statusTodayEl, targetIso, generation){
  // 과거 기록은 열람/수정하되 자동 이월로 재작성하지 않음.
  // 실제 오늘과 미래 조회일에는 자동 이월 가능.
  if (targetIso < isoToday()) return Promise.resolve();
  const key = pathFn(targetIso);
  const prior = activeCarry.get(key) || Promise.resolve();
  const task = prior.catch(()=>{}).then(async ()=>{
    if (generation !== bindingGeneration || targetIso !== ISO_TODAY ||
        isEditingNow(areaTodayId)) return;
    try{
      const todayRef = ref(db, key);
      const initial = (await get(todayRef)).val() || {};
      if (!canCarryOver(initial)) return;
      // 미래 일자는 바로 전날 계획만 반영해 오래된 계획이 여러 미래 일자로
      // 미리 복제되는 것을 방지. 실제 오늘은 기존 21일 연휴 탐색 유지.
      const maxLookback = targetIso > isoToday() ? 1 : 21;
      const found = await findLatestTomorrowWorkBeforeToday(pathFn, targetIso, maxLookback);
      if (!found || generation !== bindingGeneration || targetIso !== ISO_TODAY ||
          isEditingNow(areaTodayId)) return;

      // 서버의 최신 값을 재확인하여 다른 사용자의 직접 입력은 덮어쓰지 않음.
      const result = await runTransaction(todayRef, current=>{
        const v = current || {};
        if (generation === bindingGeneration && targetIso === ISO_TODAY &&
            isEditingNow(areaTodayId)) return;
        if (!canCarryOver(v)) return;
        if (v.todayWork === found.plan && v.carriedFrom === found.fromIso &&
            v.carriedValue === found.plan) return;
        return {
          ...v, todayWork:found.plan, carriedFrom:found.fromIso,
          carriedValue:found.plan, updatedAt:serverTimestamp()
        };
      }, {applyLocally:false});
      if (result.committed && generation === bindingGeneration &&
          targetIso === ISO_TODAY && !isEditingNow(areaTodayId)){
        statusTodayEl.textContent = `자동 반영 (${prettyK(found.fromIso)} 계획)`;
      }
    }catch(e){
      console.error("작업사항 자동 이월 실패", key, e);
      if (generation === bindingGeneration && targetIso === ISO_TODAY){
        statusTodayEl.textContent = "자동 이월 확인 실패 - 새로고침해 주세요";
      }
    }
  });
  activeCarry.set(key, task);
  task.finally(()=>{ if (activeCarry.get(key) === task) activeCarry.delete(key); });
  return task;
}

function bindTwoField(kind, yTodayId, yTomorrowId, tTodayId, tTomorrowId, yStatusId, tStatusId, pathFn){
  const targetIso = ISO_TODAY;
  const generation = bindingGeneration;
  const yRef = ref(db, pathFn(ISO_YDAY));
  const tRef = ref(db, pathFn(targetIso));

  const yStatusEl = $(yStatusId);
  const tStatusEl = $(tStatusId);

  let previousPlan;
  const uY = onValue(yRef, (snap)=>{
    if (generation !== bindingGeneration) return;
    const v = snap.val() || {};
    safeSetFieldValue(yTodayId,    v.todayWork || "");
    safeSetFieldValue(yTomorrowId, v.tomorrowWork || "");
    const ts = v.updatedAt || null;
    yStatusEl.textContent = ts ? `불러옴 (${new Date(ts).toLocaleString("ko-KR")})` : "불러옴";
    autoSizeAll();
    // 전날 계획이 바뀌면 아직 직접 수정하지 않은 자동 이월 내용도 갱신.
    if (previousPlan !== (v.tomorrowWork || "")){
      previousPlan = v.tomorrowWork || "";
      queueCarryOver(tTodayId, pathFn, tStatusEl, targetIso, generation);
    }
  });

  const uT = onValue(tRef, (snap)=>{
    if (generation !== bindingGeneration) return;
    const v = snap.val() || {};
    safeSetFieldValue(tTodayId,    v.todayWork || "");
    safeSetFieldValue(tTomorrowId, v.tomorrowWork || "");
    const ts = v.updatedAt || null;
    tStatusEl.textContent = ts ? `불러옴 (${new Date(ts).toLocaleString("ko-KR")})` : "불러옴";
    autoSizeAll();
  });

  const wire = (areaId, which, field) => {
    const ta = $(areaId);
    const statusEl = which === "Y" ? yStatusEl : tStatusEl;
    if (!ta) return;

    const tag = `wired_${kind}_${which}_${field}_${areaId}`;
    if (ta.dataset[tag] === "1") return;
    ta.dataset[tag] = "1";

    ta.addEventListener("compositionstart", ()=>{
      markEditing(areaId, { composing:true, dirty:true, lastEdit: Date.now() });
    });
    ta.addEventListener("compositionend", ()=>{
      markEditing(areaId, { composing:false, dirty:true, lastEdit: Date.now() });
      ta.dispatchEvent(new Event("input", {bubbles:true}));
    });

    ta.addEventListener("input", ()=>{
      markEditing(areaId, { dirty:true, lastEdit: Date.now() });

      autoSize(ta);
      if (EDIT_STATE.get(areaId)?.composing) return;
      // 직접 작성(또는 삭제)한 오늘 작업은 자동 이월로 덮어쓰지 않음.
      const extra = field === "todayWork"
        ? {todayWorkManual:true, carriedValue:null, carriedFrom:null}
        : {};
      saveField(areaId, which, field, pathFn, statusEl, ta.value, extra);
    });
  };

  wire(yTodayId, "Y", "todayWork");
  wire(yTomorrowId,"Y","tomorrowWork");
  wire(tTodayId, "T", "todayWork");
  wire(tTomorrowId,"T","tomorrowWork");

  unsubscribers.push(uY, uT);
}

function bindMECH(){
  bindTwoField(
    "MECH",
    "mechY_today","mechY_tomorrow",
    "mechT_today","mechT_tomorrow",
    "mechYStatus","mechTStatus",
    pathMECH
  );
}

function bindELEC(){
  bindTwoField(
    "ELEC",
    "elecY_today","elecY_tomorrow",
    "elecT_today","elecT_tomorrow",
    "elecYStatus","elecTStatus",
    pathELEC
  );
}

/* ==========================
   Tab switching
========================== */
function showView(tab){
  $("viewIBS").style.display  = tab==="IBS"  ? "" : "none";
  $("viewMECH").style.display = tab==="MECH" ? "" : "none";
  $("viewELEC").style.display = tab==="ELEC" ? "" : "none";
}

async function rebindAll(forTab){
  bindingGeneration++;
  clearListeners();
  refreshDateUI();
  showView(forTab);

  // ✅ 화면은 선택된 탭만 보여주되,
  // ✅ 데이터 바인딩/자동반영은 3개 모두 수행
  bindIBS();
  bindMECH();
  bindELEC();
}

/* ==========================
   카톡용: 오늘 작업 복사
========================== */
async function copyTodayPlanToClipboard(){
  const btn = document.getElementById("copyTodayBtn");
  if (!btn) return;

  const copyIso = ISO_TODAY;
  await flushPendingSaves();
  if (copyIso === ISO_TODAY){
    await Promise.all([
      queueCarryOver("mechT_today", pathMECH, $("mechTStatus"), copyIso, bindingGeneration),
      queueCarryOver("elecT_today", pathELEC, $("elecTStatus"), copyIso, bindingGeneration)
    ]);
  }
  const mechSnap = await get(ref(db, pathMECH(copyIso)));
  const elecSnap = await get(ref(db, pathELEC(copyIso)));

  const mech = htmlToText((mechSnap.val()?.todayWork || "")).trim();
  const elec = htmlToText((elecSnap.val()?.todayWork || "")).trim();

  const todayPretty = prettyK(copyIso);

  const lines = [];
  lines.push(`📌 오늘 작업사항 (${todayPretty})`);
  lines.push("");

  lines.push("■ 기계설비");
  lines.push(mech ? mech : "- (내용 없음)");
  lines.push("");

  lines.push("■ 전기설비");
  lines.push(elec ? elec : "- (내용 없음)");

  const text = lines.join("\n");

  try{
    await navigator.clipboard.writeText(text);
    const old = btn.textContent;
    btn.textContent = "복사 완료!";
    setTimeout(()=> btn.textContent = old, 900);
  }catch(e){
    window.prompt("아래 내용을 복사하세요 (Ctrl+C)", text);
  }
}

document.getElementById("copyTodayBtn")?.addEventListener("click", copyTodayPlanToClipboard);

/* ==========================
   ✅ 관리자 버튼 → admin.html 이동
========================== */
document.getElementById("adminBtn")?.addEventListener("click", ()=>{
  location.href = "./admin.html";
});

/* ==========================
   날짜 변경 감지
========================== */
function startMidnightWatcher(){
  setInterval(async ()=>{
    if (isHistoryMode) return;

    const nowToday = isoToday();
    if (nowToday !== ISO_TODAY){
      flushPendingSaves();
      EDIT_STATE.clear();
      ISO_TODAY = nowToday;
      ISO_YDAY  = isoYesterday();
      if (historyInput) historyInput.value = nowToday;
      updateDateNavState();
      await rebindAll(currentTab);
    } else {
      $("clockLabel").textContent = new Date().toLocaleString("ko-KR", {timeZone:"Asia/Seoul"});
    }
  }, 10_000);
}

/* ==========================
   날짜 조회 / ◀ ▶ 하루 이동
   - 과거/오늘/미래 날짜 모두 조회 및 입력 가능
   - 날짜를 바꿔도 현재 탭(currentTab)은 그대로 유지
========================== */
let isHistoryMode = false;

const historyInput = document.getElementById("historyDate");
const prevDateBtn = document.getElementById("prevDateBtn");
const nextDateBtn = document.getElementById("nextDateBtn");

function updateDateNavState(){
  if (!historyInput) return;

  // 미래 날짜도 조회/입력할 수 있도록 제한을 두지 않습니다.
  historyInput.removeAttribute("max");

  if (prevDateBtn) prevDateBtn.disabled = false;
  if (nextDateBtn) nextDateBtn.disabled = false;
}

function setHistoryMode(isoSelected){
  // 오늘을 선택하면 다시 자동 날짜 전환 모드로 복귀
  if (isoSelected !== ISO_TODAY){
    flushPendingSaves();
    EDIT_STATE.clear();
  }
  isHistoryMode = isoSelected !== isoToday();

  ISO_TODAY = isoSelected;
  ISO_YDAY = isoMinusDays(isoSelected, 1);

  refreshDateUI();
  updateDateNavState();
}

async function moveHistoryDate(days){
  if (!historyInput) return;

  const baseIso = historyInput.value || ISO_TODAY || isoToday();
  const d = dateFromIsoLocal(baseIso);
  d.setDate(d.getDate() + days);

  const nextIso = isoFromDate(d);

  historyInput.value = nextIso;
  setHistoryMode(nextIso);

  // ✅ 현재 IBS/기계/전기 탭을 유지한 채 해당 날짜 자료만 다시 바인딩
  await rebindAll(currentTab);
}

if (historyInput){
  historyInput.value = isoToday();
  updateDateNavState();

  historyInput.addEventListener("change", async ()=>{
    let iso = historyInput.value;
    if (!iso) return;

    // 과거/오늘/미래 날짜를 모두 그대로 허용합니다.
    setHistoryMode(iso);
    await rebindAll(currentTab);
  });
}

prevDateBtn?.addEventListener("click", ()=> moveHistoryDate(-1));
nextDateBtn?.addEventListener("click", ()=> moveHistoryDate(+1));

/* ==========================
   스와이프 탭 전환
========================== */
const TAB_ORDER = ["IBS","MECH","ELEC"];
const clamp = (n,min,max)=>Math.max(min, Math.min(max,n));

async function selectTab(tab){
  const btn = document.querySelector(`.tab[data-tab="${tab}"]`);
  if (!btn) return;

  tabs.forEach(b=>b.classList.remove("active"));
  btn.classList.add("active");
  currentTab = tab;
  await rebindAll(currentTab);
}

async function nextTab(dir){
  const idx = TAB_ORDER.indexOf(currentTab);
  const next = TAB_ORDER[clamp(idx + dir, 0, TAB_ORDER.length-1)];
  if (next !== currentTab) await selectTab(next);
}

function attachSwipeToContent(){
  const contentWrap = document.querySelector("body > .wrap");
  if (!contentWrap) return;

  const MIN_X = 70;
  const MAX_Y = 90;

  let sx=0, sy=0, dx=0, dy=0;
  let down=false;

  contentWrap.style.touchAction = "pan-y";

  const shouldIgnoreStart = (target)=>{
    if (!target) return true;
    if (target.closest(".rtBox, textarea, input, select, button, a, label")) return true;
    if (target.closest("details.fold > summary")) return true;
    if (target.closest(".cardHead")) return true;
    return false;
  };

  const start = (x,y)=>{ sx=x; sy=y; dx=0; dy=0; down=true; };
  const move  = (x,y)=>{ if(!down) return; dx = x-sx; dy = y-sy; };
  const end   = async ()=>{
    if(!down) return;
    down=false;

    const ax = Math.abs(dx);
    const ay = Math.abs(dy);

    if(ax >= MIN_X && ay <= MAX_Y){
      await nextTab(dx < 0 ? +1 : -1);
    }
  };

  contentWrap.addEventListener("pointerdown", (e)=>{
    if (shouldIgnoreStart(e.target)) return;
    start(e.clientX, e.clientY);
  }, {passive:true});

  contentWrap.addEventListener("pointermove", (e)=>{
    move(e.clientX, e.clientY);
  }, {passive:true});

  contentWrap.addEventListener("pointerup", async ()=>{
    await end();
  }, {passive:true});

  contentWrap.addEventListener("pointercancel", ()=>{
    down=false;
  }, {passive:true});

  contentWrap.addEventListener("touchstart", (e)=>{
    const t = e.touches?.[0];
    if (!t) return;
    if (shouldIgnoreStart(e.target)) return;
    start(t.clientX, t.clientY);
  }, {passive:true});

  contentWrap.addEventListener("touchmove", (e)=>{
    const t = e.touches?.[0];
    if (!t) return;
    move(t.clientX, t.clientY);
  }, {passive:true});

  contentWrap.addEventListener("touchend", async ()=>{
    await end();
  }, {passive:true});
}

/* =========================
   ✅ Notice Popup (from admin/popup)
========================= */
const POPUP_PATH = "admin/popup"; // { enabled, title, body, startAt, endAt, updatedAt }

function parseKstLocalToMs(v){
  if (!v) return NaN;
  const d = new Date(v); // datetime-local 값을 로컬로 해석
  return d.getTime();
}

function closeNotice(){
  const back = document.getElementById("noticeBack");
  if (!back) return;
  back.style.display = "none";
  back.classList.remove("show");
}

function openNotice({ title, body, startAt, endAt }){
  const back = document.getElementById("noticeBack");
  if (!back) return;

  const tEl = document.getElementById("noticeTitle");
  const bEl = document.getElementById("noticeBody");
  const pEl = document.getElementById("noticePeriod");

  if (tEl) tEl.textContent = title || "공지";
  if (bEl) bEl.textContent = body || "";
  if (pEl) pEl.textContent = `표시 기간: ${startAt || "-"} ~ ${endAt || "-"}`;

  back.style.display = "flex";
  back.classList.add("show");

  document.getElementById("noticeClose")?.addEventListener("click", closeNotice, { once:true });
  back.addEventListener("click", (e)=>{
    if (e.target === back) closeNotice();
  }, { once:true });
}

async function checkAndShowPopupOnce(){
  const back = document.getElementById("noticeBack");
  if (!back) return;

  try{
    const snap = await get(ref(db, POPUP_PATH));
    const v = snap.val() || {};

    if (!v.enabled) return;

    const title = (v.title || "공지").trim();
    const body  = (v.body || "").trim();
    const startAt = (v.startAt || "").trim();
    const endAt   = (v.endAt || "").trim();

    if (!body || !startAt || !endAt) return;

    const now = Date.now();
    const sMs = parseKstLocalToMs(startAt);
    const eMs = parseKstLocalToMs(endAt);

    if (!isFinite(sMs) || !isFinite(eMs)) return;

    if (now >= sMs && now <= eMs){
      const sessionKey = `notice_shown_${startAt}_${endAt}_${(v.updatedAt||"")}`;
      if (sessionStorage.getItem(sessionKey) === "1") return;
      sessionStorage.setItem(sessionKey, "1");

      openNotice({ title, body, startAt, endAt });
    }
  }catch(e){
    // console.warn("popup load fail", e);
  }
}

/* ==========================
   init
========================== */
let currentTab = "IBS";
refreshDateUI();

// ✅ admin pin 기본값 보장(없으면 1225 생성)
ensureAdminPin();

// ✅ 모든 textarea를 리치에디터로 변환
document.querySelectorAll("textarea[id]").forEach(t => enhanceTextareaToRich(t.id));

// ✅ 상단 고정 툴바 이벤트 연결
attachTopToolbar();

rebindAll(currentTab);

// ✅ 좌우 스와이프로 IBS ↔ 기계 ↔ 전기 탭이 바뀌지 않도록 비활성화
// 탭 이동은 상단 탭 버튼을 직접 눌렀을 때만 수행됩니다.

tabs.forEach(btn=>{
  btn.addEventListener("click", async ()=>{
    await selectTab(btn.dataset.tab);
  });
});

startMidnightWatcher();

// ✅ DOMContentLoaded 이전/이후 모두 대응
if (document.readyState === "loading"){
  window.addEventListener("DOMContentLoaded", ()=>{ checkAndShowPopupOnce(); });
} else {
  checkAndShowPopupOnce();
}