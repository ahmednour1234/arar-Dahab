/* جرد مبيعات — sales counts compared with one shop Excel file (uses the bridge window.GS from app.js) */
(function () {
  "use strict";
  const G = window.GS;
  if (!G) return;
  const { $, esc, fmtNum, fmtTime, toast } = G;
  const BASE = String(window.GS_BASE || "").replace(/\/$/, "");
  const LAST_STORE = "goldScanner.salesLast";
  const PAGE = 100;

  const S = {
    sessions: [], trash: false, cur: null, tab: "all", page: 1, q: "",
    poll: null, busy: false, queue: [], pendingRid: null, manualKbd: false,
  };
  const LABEL = { found: "موجود", pending: "لم يُحدد", missing: "ناقص", added: "مضاف" };

  async function send(method, path, body, extraHeaders) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 15000);
    try {
      const headers = Object.assign({ "Content-Type": "application/json", Accept: "application/json" },
        G.state.key ? { "X-Access-Key": G.state.key } : {}, extraHeaders || {});
      const res = await fetch(BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined, cache: "no-store", signal: ctrl.signal });
      let b = null; try { b = await res.json(); } catch (_) {}
      return { status: res.status, body: b || {} };
    } finally { clearTimeout(t); }
  }
  const today = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
  function fileOptions(sel, cur, withEmpty) {
    const files = G.state.files || [];
    sel.innerHTML = (withEmpty ? '<option value="">— اختار الملف —</option>' : "") +
      files.map((f) => '<option value="' + esc(f.id) + '">' + esc(f.name) + " — " + esc(f.records) + " قطعة</option>").join("");
    if (cur && ![...sel.options].some((o) => o.value === cur)) sel.insertAdjacentHTML("beforeend", '<option value="' + esc(cur) + '">(ملف محذوف)</option>');
    sel.value = cur || "";
  }

  // ---------------------------------------------------------------- list
  async function openSales(id) {
    stopPoll();
    G.show("viewSales");
    if (id) return openSession(id);
    $("salesSessPane").hidden = true;
    $("salesListPane").hidden = false;
    await loadSessions();
  }
  async function loadSessions() {
    try {
      const r = await G.api("/api/sales" + (S.trash ? "?trash=1" : ""));
      if (r.status !== 200) { toast((r.body && r.body.detail) || "تعذر تحميل الجرودات"); return; }
      S.sessions = r.body.sessions || [];
      renderSessions();
    } catch (_) { toast("تعذر الاتصال بالخادم"); }
  }
  function renderSessions() {
    const q = $("salesSearch").value.trim().toLowerCase();
    const rows = S.sessions.filter((s) => !q || (s.name + " " + s.file_name).toLowerCase().includes(q));
    $("salesTrashToggle").textContent = S.trash ? "رجوع للجرودات" : "المحذوفات";
    $("salesTbody").innerHTML = rows.length ? rows.map((s) => {
      const m = s.summary || {};
      return '<tr data-open="' + esc(s.id) + '">' +
        '<td class="nm" data-l="الجرد"><b>' + esc(s.name) + "</b>" + (s.note ? '<div class="muted small">' + esc(s.note) + "</div>" : "") + "</td>" +
        '<td data-l="الملف">' + esc(s.file_name) + (s.file_exists ? "" : ' <span class="pill bad">محذوف</span>') + "</td>" +
        '<td data-l="تاريخ الملف">' + esc(s.file_date) + "</td>" +
        '<td data-l="تاريخ الجرد">' + esc(s.count_date) + "</td>" +
        '<td data-l="ممسوح">' + esc(m.pieces) + "</td>" +
        '<td data-l="موجود"><span class="pill ok">' + esc(m.found) + "</span></td>" +
        '<td data-l="ناقص"><span class="pill bad">' + esc(m.missing) + "</span></td>" +
        '<td data-l="مضاف"><span class="pill add">' + esc(m.added) + "</span></td>" +
        '<td data-l="لم يُحدد">' + (m.pending ? '<span class="pill warn">' + esc(m.pending) + "</span>" : "0") + "</td>" +
        '<td class="act">' + (S.trash ? '<button type="button" class="btn outline small-btn" data-restore="' + esc(s.id) + '">استرجاع</button>'
          : '<button type="button" class="btn gold small-btn">فتح</button>') + "</td></tr>";
    }).join("") : '<tr class="empty"><td colspan="10">' + (S.trash ? "لا توجد جرودات محذوفة" : "لا توجد جرودات — اضغط \"+ جرد جديد\"") + "</td></tr>";
  }
  $("salesSearch").addEventListener("input", renderSessions);
  $("salesTrashToggle").addEventListener("click", () => { S.trash = !S.trash; loadSessions(); });
  $("salesTbody").addEventListener("click", async (e) => {
    const rb = e.target.closest("[data-restore]");
    if (rb) {
      const k = adminKeyOrAsk(); if (k === null) return;
      const r = await send("POST", "/api/sales/" + rb.dataset.restore + "/restore", null, k ? { "X-Admin-Key": k } : {});
      if (r.status === 200) { if (k) G.setAdminKey(k); toast("تم الاسترجاع"); loadSessions(); } else toast(r.body.detail || "تعذر الاسترجاع");
      return;
    }
    const tr = e.target.closest("tr[data-open]");
    if (tr && !S.trash) openSession(tr.dataset.open);
  });

  // new session form
  $("salesNewBtn").addEventListener("click", async () => {
    await G.loadFiles();
    if (!(G.state.files || []).length) { toast("ارفع ملف Excel الأول من \"ملفات Excel\""); return; }
    fileOptions($("snFile"), "", true);
    if (G.state.files.length === 1) $("snFile").value = G.state.files[0].id;
    $("snCountDate").value = today();
    $("snFileDate").value = "";
    $("snName").value = ""; $("snNote").value = "";
    $("snError").hidden = true;
    $("salesNewForm").hidden = false;
    $("snFile").focus();
  });
  $("snCancel").addEventListener("click", () => { $("salesNewForm").hidden = true; });
  $("salesNewForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = (m) => { $("snError").textContent = m; $("snError").hidden = false; };
    if (!$("snFile").value) return err("لازم تختار ملف Excel للمقارنة");
    if (!$("snFileDate").value) return err("لازم تحدد تاريخ الملف");
    if (!$("snCountDate").value) return err("لازم تحدد تاريخ الجرد");
    try {
      const r = await send("POST", "/api/sales", { file_id: $("snFile").value, file_date: $("snFileDate").value,
        count_date: $("snCountDate").value, name: $("snName").value, note: $("snNote").value });
      if (r.status !== 200) return err(r.body.detail || "تعذر إنشاء الجرد");
      $("salesNewForm").hidden = true;
      setSession(r.body.session);
      showSessionPane();
    } catch (_) { err("تعذر الاتصال بالخادم"); }
  });

  // ---------------------------------------------------------------- one session
  function showSessionPane() {
    $("salesListPane").hidden = true;
    $("salesSessPane").hidden = false;
    S.tab = "all"; S.page = 1; $("ssSearch").value = "";
    syncTabs();
    startPoll();
    focusScan();
    window.scrollTo(0, 0);
  }
  async function openSession(id) {
    try {
      const r = await G.api("/api/sales/" + encodeURIComponent(id), { timeout: 15000 });
      if (r.status !== 200) { toast((r.body && r.body.detail) || "الجرد غير موجود"); localStorage.removeItem(LAST_STORE); return openSales(null); }
      setSession(r.body.session);
      showSessionPane();
    } catch (_) { toast("تعذر الاتصال بالخادم"); }
  }
  function setSession(s) {
    S.cur = s;
    try { localStorage.setItem(LAST_STORE, s.id); } catch (_) {}
    $("ssName").textContent = s.name;
    fileOptions($("ssFile"), s.file_id, false);
    if (document.activeElement !== $("ssFileDate")) $("ssFileDate").value = s.file_date;
    if (document.activeElement !== $("ssCountDate")) $("ssCountDate").value = s.count_date;
    $("ssNote").textContent = s.note || "";
    $("ssNote").hidden = !s.note;
    const ups = s.update_files || [];
    $("ssUpdList").innerHTML = ups.length ? "ملفات التحديث: " + ups.map((u) => "<b>" + esc(u.name) + "</b>" + (u.exists ? "" : " (محذوف)")).join("، ") : "";
    renderStats();
    renderTable();
  }
  function renderStats() {
    const m = S.cur.summary;
    const card = (cls, n, l, tab) => '<button type="button" class="sstat ' + cls + '" data-tab="' + tab + '"><b>' + fmtNum(n) + "</b><span>" + l + "</span></button>";
    $("ssStats").innerHTML =
      card("", m.pieces, "قطعة ممسوحة", "all") +
      card("ok", m.found, "موجود في الملف", "found") +
      card("warn", m.pending, "لم يُحدد", "pending") +
      card("bad", m.missing, "ناقص", "missing") +
      card("add", m.added, "مضاف", "added") +
      card("", m.unscanned, "في الملف ولم يُمسح", "unscanned") +
      '<div class="sstat wide"><b>' + fmtNum(m.weight_found) + ' <small>جم</small></b><span>وزن الموجود • في الملف ' + fmtNum(m.in_file) + " قطعة</span></div>";
    const counts = { all: m.pieces, pending: m.pending, found: m.found, missing: m.missing, added: m.added, unscanned: m.unscanned };
    document.querySelectorAll("#ssTabs .tab").forEach((t) => { t.querySelector("span").textContent = counts[t.dataset.tab]; });
  }
  $("ssStats").addEventListener("click", (e) => { const b = e.target.closest("[data-tab]"); if (b) setTab(b.dataset.tab); });
  $("ssTabs").addEventListener("click", (e) => { const b = e.target.closest("[data-tab]"); if (b) setTab(b.dataset.tab); });
  function setTab(t) { S.tab = t; S.page = 1; syncTabs(); renderTable(); }
  function syncTabs() { document.querySelectorAll("#ssTabs .tab").forEach((b) => b.classList.toggle("on", b.dataset.tab === S.tab)); }
  $("ssSearch").addEventListener("input", () => { S.page = 1; renderTable(); });
  $("ssPrev").addEventListener("click", () => { S.page--; renderTable(); });
  $("ssNext").addEventListener("click", () => { S.page++; renderTable(); });

  function rowInfo(r) { return r.status === "added" ? r.details : r.fields; }
  function renderTable() {
    const s = S.cur; if (!s) return;
    const q = $("ssSearch").value.trim().toLowerCase();
    let head, rows;
    if (S.tab === "unscanned") {
      head = "<tr><th>#</th><th>الباركود</th><th>القطعة</th><th>العيار</th><th>الوزن</th><th>السعر</th><th>صف الملف</th></tr>";
      rows = s.unscanned.filter((u) => !q || (u.barcode + " " + Object.values(u.fields).join(" ")).toLowerCase().includes(q));
    } else {
      head = "<tr><th>#</th><th>الباركود</th><th>القطعة</th><th>العيار</th><th>الوزن</th><th>السعر</th><th>النتيجة</th><th>مرات</th><th>الوقت</th><th></th></tr>";
      rows = s.rows.filter((r) => (S.tab === "all" || r.status === S.tab) &&
        (!q || (r.barcode + " " + Object.values(rowInfo(r) || {}).join(" ")).toLowerCase().includes(q)));
    }
    const pages = Math.max(1, Math.ceil(rows.length / PAGE));
    S.page = Math.min(Math.max(1, S.page), pages);
    const slice = rows.slice((S.page - 1) * PAGE, S.page * PAGE);
    $("ssThead").innerHTML = head;
    if (!slice.length) {
      $("ssTbody").innerHTML = '<tr class="empty"><td colspan="10">' + (S.tab === "unscanned" ? "كل قطع الملف اتمسحت" : "لا توجد قطع هنا") + "</td></tr>";
    } else if (S.tab === "unscanned") {
      $("ssTbody").innerHTML = slice.map((u, i) => {
        const f = u.fields;
        return '<tr class="static"><td data-l="#">' + ((S.page - 1) * PAGE + i + 1) + '</td><td class="bc" data-l="الباركود">' + esc(u.barcode) + '</td><td class="nm" data-l="القطعة">' +
          esc(f.item_name || "") + (f.category ? ' <span class="muted small">' + esc(f.category) + "</span>" : "") + '</td><td data-l="العيار">' + esc(f.karat || "") +
          '</td><td data-l="الوزن">' + fmtNum(f.weight) + '</td><td data-l="السعر">' + fmtNum(f.price) + '</td><td data-l="صف الملف">' + esc(u.file_row || "") + "</td></tr>";
      }).join("");
    } else {
      const total = rows.length;
      $("ssTbody").innerHTML = slice.map((r, i) => {
        const f = rowInfo(r) || {};
        const cls = { found: "ok", pending: "warn", missing: "bad", added: "add" }[r.status];
        const act = r.status === "found" ? '<button type="button" class="rm" data-remove="' + esc(r.rid) + '" title="حذف من الجرد">✕</button>'
          : '<button type="button" class="btn outline small-btn" data-decide="' + esc(r.rid) + '">' + (r.status === "pending" ? "حدد" : "تعديل") + "</button>" +
            '<button type="button" class="rm" data-remove="' + esc(r.rid) + '" title="حذف من الجرد">✕</button>';
        return '<tr class="st-' + r.status + (r.rid === S.flash ? " new" : "") + '" data-rid="' + esc(r.rid) + '"><td data-l="#">' + (total - ((S.page - 1) * PAGE + i)) +
          '</td><td class="bc" data-l="الباركود">' + esc(r.barcode) + '</td><td class="nm" data-l="القطعة">' + esc(f.item_name || (r.status === "pending" ? "— مش في الملف —" : "")) +
          (f.note ? '<div class="muted small">' + esc(f.note) + "</div>" : "") + '</td><td data-l="العيار">' + esc(f.karat || "") + '</td><td data-l="الوزن">' + fmtNum(f.weight) +
          '</td><td data-l="السعر">' + fmtNum(f.price) + '</td><td data-l="النتيجة"><span class="pill ' + cls + '">' + LABEL[r.status] + "</span>" + (r.dup ? ' <span class="pill warn">مكرر بالملف</span>' : "") +
          '</td><td data-l="مرات">' + esc(r.times) + (r.times > 1 ? " ⚠" : "") + '</td><td data-l="الوقت">' + esc(fmtTime(r.last_ts || r.ts)) + (r.device ? '<div class="muted small">' + esc(r.device) + "</div>" : "") +
          '</td><td class="act">' + act + "</td></tr>";
      }).join("");
    }
    $("ssPager").hidden = pages < 2;
    $("ssPgInfo").textContent = "صفحة " + S.page + " من " + pages + " — " + rows.length + " صف";
    $("ssPrev").disabled = S.page <= 1; $("ssNext").disabled = S.page >= pages;
  }
  $("ssTbody").addEventListener("click", async (e) => {
    const d = e.target.closest("[data-decide]");
    if (d) { openDecision(d.dataset.decide); return; }
    const rm = e.target.closest("[data-remove]");
    if (rm) {
      if (!confirm("حذف القطعة دي من الجرد؟")) return;
      const r = await send("POST", "/api/sales/" + S.cur.id + "/resolve", { rid: rm.dataset.remove, action: "remove" });
      if (r.status === 200) setSession(r.body.session); else toast(r.body.detail || "تعذر الحذف");
    }
  });

  // header edits: file / dates
  async function patch(body) {
    const r = await send("PATCH", "/api/sales/" + S.cur.id, body);
    if (r.status === 200) { setSession(r.body.session); toast("تم الحفظ"); } else toast(r.body.detail || "تعذر الحفظ");
  }
  $("ssFile").addEventListener("change", () => {
    if (!confirm("تغيير ملف المقارنة؟ كل القطع الممسوحة هتتراجع على الملف الجديد.")) { $("ssFile").value = S.cur.file_id; return; }
    patch({ file_id: $("ssFile").value });
  });
  $("ssFileDate").addEventListener("change", () => { if ($("ssFileDate").value) patch({ file_date: $("ssFileDate").value }); });
  $("ssCountDate").addEventListener("change", () => { if ($("ssCountDate").value) patch({ count_date: $("ssCountDate").value }); });

  // ---------------------------------------------------------------- update file: re-check the count against a newer file
  const FIELD_AR = { item_name: "الاسم", category: "الفئة", karat: "العيار", weight: "الوزن", price: "السعر", making_charge: "المصنعية", status: "الحالة" };
  function updMode() { return document.querySelector('input[name="updMode"]:checked').value; }
  function syncUpdMode() {
    const up = updMode() === "upload";
    $("updPick").classList.toggle("off", !up); $("updInput").disabled = !up; $("updExisting").disabled = up;
  }
  document.querySelectorAll('input[name="updMode"]').forEach((r) => r.addEventListener("change", syncUpdMode));
  $("updInput").addEventListener("change", () => {
    const f = $("updInput").files[0];
    $("updName").textContent = f ? f.name : "اضغط لاختيار ملف Excel أو CSV";
    $("updPick").classList.toggle("has", !!f);
  });
  $("ssUpdBtn").addEventListener("click", async () => {
    await G.loadFiles();
    const used = [S.cur.file_id].concat((S.cur.update_files || []).map((u) => u.id));
    const files = (G.state.files || []).filter((f) => !used.includes(f.id));
    $("updExisting").innerHTML = files.length ? files.map((f) => '<option value="' + esc(f.id) + '">' + esc(f.name) + " — " + esc(f.records) + " قطعة</option>").join("")
      : '<option value="">مفيش ملفات تانية مرفوعة</option>';
    $("updInput").value = ""; $("updName").textContent = "اضغط لاختيار ملف Excel أو CSV"; $("updPick").classList.remove("has");
    document.querySelector('input[name="updMode"][value="upload"]').checked = true; syncUpdMode();
    $("updError").hidden = true;
    $("updModal").hidden = false;
  });
  $("updCancel").addEventListener("click", () => { $("updModal").hidden = true; focusScan(); });
  $("updForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = (m) => { $("updError").textContent = m; $("updError").hidden = false; };
    $("updError").hidden = true;
    let fileId = "";
    const btn = $("updGo");
    btn.disabled = true;
    try {
      if (updMode() === "upload") {
        const f = $("updInput").files[0];
        if (!f) return err("اختار ملف التحديث");
        const k = adminKeyOrAsk(); if (k === null) return;
        // never replace the session's own file: an update file with the same name gets a new name
        let name = f.name;
        const taken = (G.state.files || []).map((x) => x.name);
        if (taken.includes(name)) name = "تحديث " + today() + " - " + name;
        btn.textContent = "جارٍ رفع الملف…";
        const res = await fetch(BASE + "/api/admin/upload", { method: "POST",
          headers: Object.assign({ "X-Access-Key": G.state.key, "X-Filename": encodeURIComponent(name), "Content-Type": "application/octet-stream", Accept: "application/json" }, k ? { "X-Admin-Key": k } : {}),
          body: f });
        const b = await res.json().catch(() => ({}));
        if (!res.ok) return err("لم يتم رفع الملف: " + (b.detail || ("خطأ " + res.status)));
        if (k) G.setAdminKey(k);
        fileId = b.file && b.file.id;
        G.loadFiles();
      } else {
        fileId = $("updExisting").value;
      }
      if (!fileId) return err("اختار ملف التحديث");
      btn.textContent = "جارٍ مراجعة الجرد…";
      const r = await send("POST", "/api/sales/" + S.cur.id + "/update-file", { file_id: fileId });
      if (r.status !== 200) return err(r.body.detail || "تعذر التحديث");
      $("updModal").hidden = true;
      setSession(r.body.session);
      showReport(r.body.report);
    } catch (_) { err("تعذر الاتصال بالخادم"); }
    finally { btn.disabled = false; btn.textContent = "تحديث الجرد"; }
  });
  function showReport(rep) {
    $("urFile").innerHTML = "ملف التحديث: <b>" + esc(rep.file) + "</b> — " + fmtNum(rep.records) + " قطعة";
    const card = (cls, n, l) => '<div class="sstat ' + cls + '"><b>' + fmtNum(n) + "</b><span>" + l + "</span></div>";
    $("urStats").innerHTML = card("ok", rep.found.length, "منتج لقاه (كان مش موجود)") + card("add", rep.updated.length, "منتج اتحدثت بياناته") +
      card("", rep.new_items, "منتج زيادة في ملف التحديث");
    const rows = rep.found.map((x) => ({ x, kind: "found" })).concat(rep.updated.map((x) => ({ x, kind: "updated" })));
    $("urTbody").innerHTML = rows.length ? rows.map((o, i) => {
      const x = o.x, f = x.fields || {};
      const res = o.kind === "found" ? '<span class="pill ok">لقاه</span> <span class="muted small">(كان ' + esc(LABEL[x.before] || x.before) + ")</span>"
        : '<span class="pill add">اتحدث</span>';
      const ch = o.kind === "updated" ? Object.keys(x.changes).map((k) => esc(FIELD_AR[k] || k) + ": <s>" + esc(x.changes[k].old || "—") + "</s> ← <b>" + esc(x.changes[k].new) + "</b>").join("<br>") : "";
      return '<tr class="static"><td data-l="#">' + (i + 1) + '</td><td class="bc" data-l="الباركود">' + esc(x.barcode) + '</td><td class="nm" data-l="القطعة">' + esc(f.item_name || "") +
        '</td><td data-l="النتيجة">' + res + '</td><td data-l="التغيير">' + ch + "</td></tr>";
    }).join("") : '<tr class="empty"><td colspan="5">ملف التحديث ما غيّرش أي قطعة ممسوحة</td></tr>';
    $("updReport").hidden = false;
  }
  $("urClose").addEventListener("click", () => { $("updReport").hidden = true; focusScan(); });

  $("salesBack").addEventListener("click", () => { stopPoll(); try { localStorage.removeItem(LAST_STORE); } catch (_) {} openSales(null); });
  $("salesExcel").addEventListener("click", async () => {
    try { await G.downloadBlob("/api/sales/" + S.cur.id + "/excel", { headers: { "X-Access-Key": G.state.key } }, S.cur.name + ".xlsx"); }
    catch (err) { toast(err.message); }
  });
  function adminKeyOrAsk() {
    if (!G.state.cfg.admin_required) return "";
    const k = G.adminKey() || prompt("مفتاح المسؤول");
    return k ? k.trim() : null;
  }
  $("salesDelete").addEventListener("click", async () => {
    if (!confirm("حذف الجرد \"" + S.cur.name + "\"؟ (يروح المحذوفات وتقدر ترجّعه)")) return;
    const k = adminKeyOrAsk(); if (k === null) return;
    const r = await send("DELETE", "/api/sales/" + S.cur.id, null, k ? { "X-Admin-Key": k } : {});
    if (r.status === 200) { if (k) G.setAdminKey(k); toast("تم نقل الجرد للمحذوفات"); $("salesBack").click(); }
    else toast(r.body.detail || "تعذر الحذف");
  });

  // ---------------------------------------------------------------- scanning (Honeywell wedge / keyboard / camera)
  function focusScan() {
    if (G.state.view !== "viewSales" || $("salesSessPane").hidden || !$("salesModal").hidden || !$("updModal").hidden || !$("updReport").hidden) return;
    const inp = $("ssBarcode");
    inp.setAttribute("inputmode", S.manualKbd || !G.isTouch ? "text" : "none");
    inp.focus({ preventScroll: true });
  }
  $("ssKbd").addEventListener("click", () => { S.manualKbd = !S.manualKbd; $("ssKbd").classList.toggle("on", S.manualKbd); $("ssBarcode").blur(); focusScan(); });
  $("ssBarcode").addEventListener("blur", () => setTimeout(() => {
    const a = document.activeElement;
    if (!a || a === document.body) focusScan();
  }, 150));
  // keyboard-wedge scanners may end without Enter: submit after a short idle
  let idle = null;
  $("ssBarcode").addEventListener("input", () => {
    clearTimeout(idle);
    const ms = (G.state.cfg && G.state.cfg.scanner_suffix === "none") ? (G.state.cfg.scanner_idle_submit_ms || 250) : 0;
    if (ms) idle = setTimeout(() => $("ssScanForm").requestSubmit(), ms);
  });
  $("ssScanForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const code = G.cleanCode($("ssBarcode").value);
    $("ssBarcode").value = "";
    if (code) enqueue(code);
    focusScan();
  });
  $("ssCamera").addEventListener("click", () => G.openCamera((code) => enqueue(code), true));

  // scans are sent one at a time, in order (fast Honeywell bursts are not lost)
  function enqueue(code) { S.queue.push(code); if (!S.busy) drain(); }
  async function drain() {
    S.busy = true;
    while (S.queue.length) {
      const code = S.queue.shift();
      try {
        const r = await send("POST", "/api/sales/" + S.cur.id + "/scan", { barcode: code, device: G.liveDevice() });
        if (r.status !== 200) { showLast("err", code, r.body.detail || "خطأ"); beep(false); continue; }
        S.flash = r.body.row.rid;
        setSession(r.body.session);
        const row = r.body.row, f = row.fields || {};
        if (r.body.repeat) { showLast("warn", row.barcode, "اتمسحت قبل كده (" + row.times + " مرات) — " + LABEL[row.status]); beep(false); }
        else if (row.status === "found") { showLast("ok", row.barcode, (f.item_name || "موجودة") + (f.weight ? " • " + f.weight + " جم" : "")); beep(true); }
        else { showLast("bad", row.barcode, "مش موجودة في الملف"); beep(false); if (!S.queue.length) openDecision(row.rid); }
      } catch (_) { showLast("err", code, "تعذر الاتصال — اتسجلت تاني"); S.queue.unshift(code); await new Promise((ok) => setTimeout(ok, 2500)); }
    }
    S.busy = false;
  }
  function showLast(cls, code, text) {
    const el = $("ssLast");
    el.className = "last-scan " + cls;
    el.innerHTML = '<span class="bc" dir="ltr">' + esc(code) + "</span><span>" + esc(text) + "</span>";
    el.hidden = false;
  }
  let actx = null;
  function beep(ok) {
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      const o = actx.createOscillator(), g = actx.createGain();
      o.frequency.value = ok ? 1150 : 330; g.gain.value = 0.08;
      o.connect(g); g.connect(actx.destination); o.start(); o.stop(actx.currentTime + (ok ? 0.09 : 0.3));
    } catch (_) {}
    if (!ok && navigator.vibrate) navigator.vibrate([60, 60, 60]);
  }

  // ---------------------------------------------------------------- decision modal (missing / add)
  function smAction() { return document.querySelector('input[name="smAction"]:checked').value; }
  function syncSm() { $("smDetails").hidden = smAction() !== "added"; }
  document.querySelectorAll('input[name="smAction"]').forEach((r) => r.addEventListener("change", syncSm));
  function openDecision(rid) {
    const r = S.cur.rows.find((x) => x.rid === rid);
    if (!r || r.status === "found") return;
    S.pendingRid = rid;
    const f = $("smForm");
    $("smCode").textContent = r.barcode;
    $("smFile").textContent = "الملف: " + S.cur.file_name + " (" + S.cur.file_date + ")";
    f.querySelector('input[value="' + (r.status === "added" ? "added" : "missing") + '"]').checked = true;
    ["item_name", "category", "karat", "weight", "making_charge", "price", "note"].forEach((k) => { f.elements[k].value = (r.details || {})[k] || ""; });
    $("smError").hidden = true;
    syncSm();
    $("salesModal").hidden = false;
    setTimeout(() => f.querySelector('input[name="smAction"]:checked').focus(), 30);
  }
  function closeDecision() { $("salesModal").hidden = true; S.pendingRid = null; focusScan(); }
  $("smLater").addEventListener("click", closeDecision);
  $("salesModal").addEventListener("click", (e) => { if (e.target === $("salesModal")) closeDecision(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("salesModal").hidden) closeDecision(); });
  $("smForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = $("smForm"), action = smAction(), details = {};
    ["item_name", "category", "karat", "weight", "making_charge", "price", "note"].forEach((k) => { details[k] = f.elements[k].value.trim(); });
    const err = (m) => { $("smError").textContent = m; $("smError").hidden = false; };
    if (action === "added" && !details.item_name) { f.elements.item_name.focus(); return err("اكتب اسم القطعة"); }
    if (action === "added" && details.weight && isNaN(Number(details.weight.replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d)).replace(/[٫,]/, ".")))) return err("الوزن لازم يكون رقم");
    try {
      const r = await send("POST", "/api/sales/" + S.cur.id + "/resolve", { rid: S.pendingRid, action, details });
      if (r.status !== 200) return err(r.body.detail || "تعذر الحفظ");
      setSession(r.body.session);
      toast(action === "added" ? "تمت إضافة القطعة" : "اتسجلت ناقص");
      closeDecision();
    } catch (_) { err("تعذر الاتصال بالخادم"); }
  });

  // ---------------------------------------------------------------- live refresh (other devices scanning the same count)
  function startPoll() {
    stopPoll();
    S.poll = setInterval(async () => {
      if (!S.cur || S.busy || document.hidden || G.state.view !== "viewSales") return;
      try {
        const r = await G.api("/api/sales/" + S.cur.id + "?since=" + encodeURIComponent(S.cur.updated_at), { timeout: 10000 });
        if (r.status === 200 && r.body.session) {
          const before = S.cur.rows.length;
          S.flash = r.body.session.rows.length > before ? r.body.session.rows[0].rid : null;
          setSession(r.body.session);
        }
      } catch (_) {}
    }, 3000);
  }
  function stopPoll() { clearInterval(S.poll); S.poll = null; }

  G.openSales = openSales;
  G.onShow = (view) => {
    if (view !== "viewSales") stopPoll();
    else if (S.cur && !$("salesSessPane").hidden && !S.poll) { startPoll(); setTimeout(focusScan, 50); }
  };
})();
