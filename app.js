/* TAGADDOD Delta Reps - client application. Google Sheets is the source of truth. */
(() => {
  "use strict";

  const CONFIG = {
    appVersion: "2.1.0",
    updateCheckUrl: "./version.json",
    sheetUrl: "https://script.google.com/macros/s/AKfycbw_vXsHTMARnT9SlG-QwuBk40FaLme4ezHwIdlZE-ALmbjH1_A_9EnaWjS6VpDc4BGIug/exec",
    xlsxUrl: "https://cdn.jsdelivr.net/npm/xlsx-js-style@1.2.0/dist/xlsx.bundle.js",
    sessionKey: "delta_session_token_v5",
    cacheKey: "delta_state_cache_v5",
    queueKey: "delta_mutation_queue_v1",
    closeDayKey: "delta_close_day_records_v1",
    custodyKey: "delta_custody_balances_v1",
    poundsKey: "delta_pounds_records_v1",
    cardsKey: "delta_cards_records_v1",
    combinedCustodyKey: "delta_combined_custody_v1",
    themeKey: "delta_theme_mode_v1",
    pageSize: 10
  };

  const $ = (id) => document.getElementById(id);
  let state = {
    user: null,
    accounts: [],
    trips: [],
    extraDays: [],
    settlements: [],
    custodySettlements: [],
    custodyBalances: {},
    closeDays: [],
    monthlySummary: [],
    summaryMonth: "",
    adminKpis: null,
    savedPlaces: [],
    savedClients: [],
    clientLocations: [],
    tripCount: 0,
    tripAllowanceTotal: 0,
    extraCount: 0,
    pendingExtraCount: 0,
    pendingExtraIds: [],
    queueVersion: 0,
    allowance: 50
  };
  let currentPage = 1;
  let extraCurrentPage = 1;
  let loginBusy = false;
  let firstLoginMode = false;
  let lastLoginPhone = "";
  let lastStateError = "";
  let toastTimer = null;
  let actionProgressSequence = 0;
  const activeActionProgress = [];
  let mutationQueue = [];
  let queueSyncBusy = false;
  let activeQueueRequestId = "";
  let xlsxLoadPromise = null;
  let serverMutationChain = Promise.resolve();
  let recordsSyncReady = false;
  let recordsSyncBusy = false;
  let floatingSyncTimer = null;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function queueServerMutation(action) {
    const result = serverMutationChain.then(action, action);
    serverMutationChain = result.then(() => undefined, () => undefined);
    return result;
  }

  const normalizePhone = (value) => {
    let digits = String(value || "").replace(/\D/g, "");
    if (digits.length === 10 && /^(10|11|12|15)/.test(digits)) digits = `0${digits}`;
    return digits;
  };

  const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[ch]));

  const formatTimestamp = (raw) => {
    const fallbackNow = new Date();
    const d = raw ? new Date(raw) : fallbackNow;
    if (Number.isNaN(d.getTime())) return String(raw || "");
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const hours24 = d.getHours();
    const period = hours24 >= 12 ? "م" : "ص";
    const hours12 = String(hours24 % 12 || 12).padStart(2, "0");
    const mins = String(d.getMinutes()).padStart(2, "0");
    const secs = String(d.getSeconds()).padStart(2, "0");
    return `${yyyy}/${mm}/${dd} - ${hours12}:${mins}:${secs} ${period}`;
  };

  const isAdmin = () => state.user?.role === "admin";
  const sessionToken = () => localStorage.getItem(CONFIG.sessionKey) || "";
  window.getActiveUserName = () => state.user?.name || "";
  const reviewLabel = (status) => ({
    pending: "مؤكد في Google Sheets — تحت المراجعة",
    approved: "مقبول",
    rejected: "مرفوض",
    "sync-pending": "ظهر عند المندوب — بانتظار تأكيد الشيت",
    "sync-failed": "تعذر الإرسال—أعد المحاولة"
  }[status] || "تحت المراجعة");

  function createReviewStatus(status) {
    const badge = document.createElement("span");
    badge.className = `review-status review-${status || "pending"}`;
    badge.textContent = reviewLabel(status);
    return badge;
  }

  function showToast(message, kind = "info", duration = 2600) {
    let el = $("appToast");
    if (!el) {
      el = document.createElement("div");
      el.id = "appToast";
      el.className = "app-toast";
      el.setAttribute("role", "status");
      el.setAttribute("aria-live", "polite");
      document.body.appendChild(el);
    }
    clearTimeout(toastTimer);
    el.className = `app-toast ${kind} visible`;
    el.textContent = message;
    if (kind !== "loading") toastTimer = setTimeout(() => el.classList.remove("visible"), duration);
  }
  window.showAppToast = showToast;

  function beginActionProgress(message) {
    const operation = { id: ++actionProgressSequence, message };
    activeActionProgress.push(operation);
    renderActionProgress();
    return () => {
      const index = activeActionProgress.findIndex((item) => item.id === operation.id);
      if (index >= 0) activeActionProgress.splice(index, 1);
      renderActionProgress();
    };
  }
  window.beginAppActionProgress = beginActionProgress;

  function renderActionProgress() {
    const indicator = $("actionProgress");
    if (!indicator) return;
    const current = activeActionProgress[activeActionProgress.length - 1];
    indicator.textContent = current?.message || "";
    indicator.classList.toggle("hidden", !current);
  }

  async function withButtonProgress(button, loadingMessage, action) {
    if (!button || button.dataset.actionPending === "true") return false;
    const originalText = button.textContent;
    const finishProgress = beginActionProgress(loadingMessage);
    button.dataset.actionPending = "true";
    button.setAttribute("aria-busy", "true");
    button.textContent = loadingMessage;
    try {
      return await action(button);
    } catch (error) {
      showToast(error.message || "تعذر تنفيذ العملية.", "error", 6000);
      return false;
    } finally {
      finishProgress();
      delete button.dataset.actionPending;
      button.removeAttribute("aria-busy");
      if (button.isConnected) button.textContent = originalText;
    }
  }

  function bindProgressClick(button, loadingMessage, action) {
    button?.addEventListener("click", (event) => {
      withButtonProgress(event.currentTarget, loadingMessage, action);
    });
  }

  function setStatus(message, kind = "info") {
    const el = $("syncStatus");
    if (el) {
      el.textContent = message;
      el.className = `notice ${kind}`;
    }
    showToast(message, kind);
  }

  function showFloatingSyncStatus(kind, message, duration) {
    const floating = $("floatingSyncStatus");
    if (!floating) return;
    const recordsActive = $("recordsTab")?.classList.contains("active");
    if (!recordsActive) {
      floating.classList.add("hidden");
      clearTimeout(floatingSyncTimer);
      return;
    }
    clearTimeout(floatingSyncTimer);
    floating.className = `floating-sync-status ${kind}`;
    const messageEl = floating.querySelector(".floating-sync-message");
    if (messageEl) messageEl.textContent = message;
    $("retryFloatingSyncBtn")?.classList.toggle("hidden", kind !== "error");
    floating.classList.remove("hidden");
    if (duration) {
      floatingSyncTimer = setTimeout(() => floating.classList.add("hidden"), duration);
    }
  }

  function updateRecordsSyncStatus(success, customMessage) {
    const isLoading = Boolean(customMessage?.includes("جاري"));
    if (isLoading) showFloatingSyncStatus("loading", "جاري التحديث من Google Sheets...");
    else if (success) showFloatingSyncStatus("success", "تم التحديث بنجاح", 3500);
    else showFloatingSyncStatus("error", "فشل التحديث — تعرض البيانات المخزنة قديمًا.");

    const syncStatus = $("recordsSyncStatus");
    if (syncStatus) {
      const hasCachedData = Boolean(localStorage.getItem(CONFIG.cacheKey));
      syncStatus.className = `records-sync-banner ${success ? "success" : isLoading ? "loading" : "error"}`;
      syncStatus.replaceChildren();
      syncStatus.append(document.createTextNode(customMessage || (success
        ? "تم التحديث."
        : hasCachedData
          ? "تعذر التحديث. تعرض البيانات المخزنة قديمًا."
          : "تعذر التحديث ولا تتوفر بيانات مخزنة.")));
      if (!success && !isLoading) {
        const retry = document.createElement("button");
        retry.id = "retryRecordsSyncBtn";
        retry.className = "secondary";
        retry.type = "button";
        retry.textContent = "إعادة المحاولة";
        retry.addEventListener("click", async () => {
          retry.disabled = true;
          await openRecordsAfterSync();
        });
        syncStatus.append(retry);
      }
      syncStatus.classList.toggle("hidden", success);
    }
    const lastUpdate = $("recordsLastUpdate");
    if (lastUpdate && success) {
      const now = new Date();
      const time = now.toLocaleTimeString("ar-EG", { hour: "2-digit", minute: "2-digit" });
      lastUpdate.textContent = `آخر تحديث: ${time}`;
    }
  }

  function setConnectionBadge() {
    const badge = $("connectionStatusBadge");
    if (!badge) return;
    const online = navigator.onLine;
    const status = online ? "متصل بالإنترنت" : "غير متصل";
    const label = badge.querySelector(".connection-status-label");
    if (label) label.textContent = status;
    else badge.textContent = status;
    badge.setAttribute("aria-label", status);
    badge.title = status;
    badge.classList.toggle("status-online", online);
    badge.classList.toggle("status-offline", !online);
  }

  function loadXlsxLibrary() {
    if (typeof XLSX !== "undefined") return Promise.resolve();
    if (!navigator.onLine) return Promise.reject(new Error("اتصل بالإنترنت لتحميل مكتبة Excel."));
    if (xlsxLoadPromise) return xlsxLoadPromise;
    xlsxLoadPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.async = true;
      script.src = CONFIG.xlsxUrl;
      script.onload = () => {
        if (typeof XLSX !== "undefined") return resolve();
        xlsxLoadPromise = null;
        script.remove();
        reject(new Error("تعذر تهيئة مكتبة Excel."));
      };
      script.onerror = () => {
        xlsxLoadPromise = null;
        script.remove();
        reject(new Error("تعذر تحميل مكتبة Excel. تأكد من الاتصال بالإنترنت ثم حاول."));
      };
      document.head.appendChild(script);
    });
    return xlsxLoadPromise;
  }

  function apiGet(params = {}, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      if (!CONFIG.sheetUrl) return reject(new Error("لم يتم ضبط رابط Google Apps Script."));
      const callback = `__delta_cb_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      const script = document.createElement("script");
      const query = new URLSearchParams({ ...params, callback });
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        delete window[callback];
        script.remove();
        fn(value);
      };
      window[callback] = (data) => finish(resolve, data);
      script.onerror = () => finish(reject, new Error("تعذر الاتصال بخدمة Google Sheets."));
      const timer = setTimeout(() => finish(reject, new Error("انتهت مهلة الاتصال بخدمة Google Sheets.")), timeoutMs);
      script.src = `${CONFIG.sheetUrl}?${query.toString()}`;
      document.head.appendChild(script);
    });
  }

  async function apiPost(action, payload = {}, stableRequestId = "") {
    if (!navigator.onLine) throw new Error("الإنترنت فاصل. افتح الإنترنت الأول وبعد كده سجل.");
    if (!CONFIG.sheetUrl) throw new Error("رابط Google Sheets غير مضبوط.");
    const requestId = (stableRequestId || crypto.randomUUID?.() || `req_${Date.now()}_${Math.random().toString(36).slice(2)}`).replace(/[^a-zA-Z0-9_-]/g, "");
    const body = { requestId, action, payload, sessionToken: sessionToken() };
    const controller = new AbortController();
    const sendTimer = setTimeout(() => controller.abort(), 45000);
    try {
      await fetch(CONFIG.sheetUrl, {
        method: "POST",
        mode: "no-cors",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(body),
        signal: controller.signal
      });
    } catch {
      // A timed-out POST may have completed server-side; check its request ID below.
      if (!navigator.onLine) throw new Error("الإنترنت فاصل. افتح الإنترنت الأول وبعد كده سجل.");
    } finally {
      clearTimeout(sendTimer);
    }

    const resultDeadline = Date.now() + 90000;
    for (let attempt = 0; attempt < 26 && Date.now() < resultDeadline; attempt += 1) {
      if (!navigator.onLine) throw new Error("انقطع الإنترنت قبل تأكيد التسجيل. راجع سجل الرحلات قبل إعادة المحاولة.");
      let result;
      try {
        result = await apiGet({ action: "result", requestId }, 10000);
      } catch (error) {
        const transient = /انتهت مهلة الاتصال|تعذر الاتصال بخدمة Google Sheets/.test(error.message || "");
        if (!transient || attempt === 25 || Date.now() >= resultDeadline) throw error;
        await sleep(Math.min(1000 + attempt * 250, 3000));
        continue;
      }
      if (result && result.pending !== true) {
        if (!result.ok) {
          const error = new Error(result.error || "تعذر تنفيذ العملية.");
          error.code = result.code || "";
          throw error;
        }
        return result;
      }
      const delay = attempt < 8 ? 450 : attempt < 18 ? 850 : 1200;
      await sleep(delay);
    }
    throw new Error("التسجيل أُرسل لكن لم يصل تأكيد Google Sheets. راجع السجل قبل إعادة المحاولة حتى لا يتكرر التسجيل.");
  }

  function cacheState() {
    try { localStorage.setItem(CONFIG.cacheKey, JSON.stringify(state)); } catch (_) {}
  }

  function clearLegacySavedAnalyses() {
    try { localStorage.removeItem("delta_local_lab_analyses_v1"); } catch (_) {}
  }

  function readCachedState() {
    try {
      const saved = JSON.parse(localStorage.getItem(CONFIG.cacheKey) || "null");
      if (saved && typeof saved === "object") {
        delete saved.analyses;
        state = { ...state, ...saved };
      }
    } catch (_) {}
  }

  function readMutationQueue() {
    try {
      const saved = JSON.parse(localStorage.getItem(CONFIG.queueKey) || "[]");
      mutationQueue = Array.isArray(saved) ? saved : [];
      const obsoleteItems = mutationQueue.filter((item) =>
        (item.action === "review_records" && item.payload?.type === "trip") ||
        (item.action === "add_trip" && item.status === "failed")
      );
      if (obsoleteItems.length) {
        const remaining = mutationQueue.filter((item) => !obsoleteItems.includes(item));
        if (persistMutationQueue(remaining)) {
          const rejectedTrips = obsoleteItems.some((item) => item.action === "add_trip");
          showToast(
            rejectedTrips
              ? "تم حذف تسجيلات الرحلات التي رفضها الخادم من هذا الجهاز."
              : "تم إلغاء قرارات مراجعة الرحلات القديمة؛ الرحلات لم تعد تحتاج موافقة.",
            "info",
            6000
          );
        }
      }
    } catch (_) {
      mutationQueue = [];
      showToast("تعذر قراءة الطلبات المحفوظة على الجهاز. لا تمسح بيانات التطبيق قبل مراجعة السجل.", "error", 8000);
    }
  }

  function persistMutationQueue(nextQueue) {
    try {
      localStorage.setItem(CONFIG.queueKey, JSON.stringify(nextQueue));
      mutationQueue = nextQueue;
      return true;
    } catch (_) {
      showToast("مساحة حفظ الطلبات على الجهاز غير كافية. أرسل الطلبات المعلّقة أو وفر مساحة ثم حاول.", "error", 8000);
      return false;
    }
  }

  function currentUserQueue() {
    const phone = normalizePhone(state.user?.phone);
    return mutationQueue.filter((item) => normalizePhone(item.userPhone) === phone);
  }

  function queuedReview(type, recordId) {
    return currentUserQueue().find((item) =>
      item.action === "review_records" &&
      item.payload.type === type &&
      item.payload.ids.includes(recordId) &&
      (item.status === "queued" || item.status === "failed")
    ) || null;
  }

  function queuedRecordFor(action, recordId) {
    return currentUserQueue().find((item) =>
      item.action === action &&
      item.localRecordId === recordId &&
      (item.status === "queued" || item.status === "failed")
    ) || null;
  }

  function queuedLocalRecords(action) {
    return currentUserQueue().filter((item) =>
      item.action === action &&
      (item.status === "queued" || item.status === "failed")
    ).map((item) => {
      const payload = item.payload || {};
      const repPhone = normalizePhone(payload.repPhone || item.userPhone);
      const account = state.accounts.find((entry) => normalizePhone(entry.phone) === repPhone);
      const repName = account?.name || (repPhone === normalizePhone(state.user?.phone) ? state.user?.name : "");
      return {
        id: item.localRecordId,
        queueRequestId: item.requestId,
        ownerPhone: repPhone,
        repPhone,
        repName,
        timestamp: payload.timestamp || item.createdAt,
        date: payload.date,
        place: payload.place,
        client: payload.client,
        clientName: payload.clientName,
        mapsUrl: payload.mapsUrl,
        lat: payload.lat,
        lng: payload.lng,
        notes: payload.notes,
        createdByPhone: repPhone,
        createdByName: repName,
        allowance: Number(payload.allowance ?? state.allowance),
        reason: payload.reason,
        proofData: payload.proofData || "",
        status: item.status === "failed" ? "sync-failed" : "sync-pending",
        queueItemStatus: item.status,
        isLocalQueue: true
      };
    });
  }

  function displayedReviewStatus(type, record) {
    const queued = queuedReview(type, record.id);
    if (queued) return queued.status === "failed" ? "sync-failed" : "sync-pending";
    if (record.isLocalQueue) return record.status;
    return record.status || "pending";
  }

  function appendQueueControls(container, item) {
    if (!item) return;
    const button = document.createElement("button");
    button.type = "button";
    button.className = item.status === "failed" ? "btn btn-secondary btn-sm" : "btn btn-danger btn-sm";
    const isSending = item.requestId === activeQueueRequestId;
    button.textContent = isSending
      ? "جاري الإرسال..."
      : item.status === "failed" || item.hasAttempted
        ? "إعادة المحاولة"
        : item.action === "review_records" ? "إلغاء القرار المعلّق" : "إلغاء التسجيل المعلّق";
    button.disabled = isSending;
    button.addEventListener("click", async () => {
      if (button.dataset.actionPending === "true") return;
      if (item.status === "failed" || item.hasAttempted) {
        await withButtonProgress(button, "جاري إعادة الإرسال...", () => retryQueuedMutation(item.requestId));
      } else if (confirm(item.action === "review_records"
        ? "إلغاء هذا القرار سيشمل كل السجلات المرتبطة به في هذه الدفعة. هل تريد المتابعة؟"
        : "هل تريد إلغاء هذا التسجيل المحفوظ على الجهاز؟")) {
        await withButtonProgress(button, "جاري الإلغاء...", () => removeQueuedMutation(item.requestId));
      }
    });
    const controls = document.createElement("div");
    controls.className = "review-actions";
    controls.appendChild(button);
    container.appendChild(controls);
  }

  function newRequestId() {
    return (crypto.randomUUID?.() || `req_${Date.now()}_${Math.random().toString(36).slice(2)}`).replace(/[^a-zA-Z0-9_-]/g, "");
  }

  function enqueueMutation(action, payload) {
    if (!state.user) {
      openLogin();
      return false;
    }
    const requestId = newRequestId();
    const item = {
      requestId,
      action,
      payload,
      userPhone: normalizePhone(state.user.phone),
      createdAt: new Date().toISOString(),
      status: "queued",
      error: ""
    };
    if (action === "add_trip") item.localRecordId = `local_${requestId}`;
    if (action === "add_extra_day") item.localRecordId = `local_${requestId}`;
    if (action === "add_settlement") item.localRecordId = `local_${requestId}`;
    if (action === "add_close_day") item.localRecordId = payload.id || `local_${requestId}`;
    if (action === "add_location") item.localRecordId = `local_${requestId}`;
    if (!persistMutationQueue([...mutationQueue, item])) return false;
    renderAll();
    const queuedMessage = action === "add_trip"
      ? "تم حفظ الرحلة على الجهاز؛ بانتظار مزامنتها مع Google Sheets."
      : action === "add_settlement"
        ? payload.isCustody === true
          ? "تم حفظ العهدة على الجهاز؛ سيُزامَن الرصيد عند عودة الإنترنت."
          : "تم حفظ التسوية على الجهاز؛ ستُزامَن مع Google Sheets عند عودة الإنترنت."
        : action === "add_close_day"
          ? "تم حفظ تقفيل اليوم؛ ستتم مزامنته مع Google Sheets."
        : action === "add_location"
          ? "تم حفظ موقع العميل على الجهاز؛ سيُزامَن مع Google Sheets عند عودة الإنترنت."
          : "تم حفظ الطلب؛ حالته معلّقة لحين تأكيده في Google Sheets.";
    showToast(queuedMessage, "warning", 3200);
    if (navigator.onLine) syncMutationQueue().catch((error) => showToast(error.message || "تعذرت مزامنة الطلب المحفوظ.", "error", 7000));
    return true;
  }

  function removeQueuedMutation(requestId) {
    const nextQueue = mutationQueue.filter((item) => item.requestId !== requestId);
    if (!persistMutationQueue(nextQueue)) return false;
    renderAll();
    showToast("تم إلغاء الطلب المعلّق على هذا الجهاز.", "warning");
    return true;
  }

  async function retryQueuedMutation(requestId) {
    const nextQueue = mutationQueue.map((item) => item.requestId === requestId ? { ...item, status: "queued", error: "" } : item);
    if (!persistMutationQueue(nextQueue)) return;
    await syncMutationQueue();
  }

  async function syncMutationQueue() {
    if (queueSyncBusy || !navigator.onLine || !sessionToken() || !state.user) return false;
    const ownerPhone = normalizePhone(state.user.phone);
    const queued = mutationQueue.filter((item) => normalizePhone(item.userPhone) === ownerPhone && item.status === "queued");
    if (!queued.length) return false;
    if (Number(state.queueVersion) !== 4) {
      showToast("الطلبات ما زالت محفوظة على الجهاز. حدّث Code.gs وانشر الإصدار الجديد قبل المزامنة الآمنة.", "error", 8000);
      return false;
    }
    queueSyncBusy = true;
    let didSync = false;
    try {
      while (navigator.onLine) {
        const item = mutationQueue.find((queuedItem) =>
          normalizePhone(queuedItem.userPhone) === ownerPhone &&
          queuedItem.status === "queued"
        );
        if (!item) break;
        const attempting = mutationQueue.map((queuedItem) => queuedItem.requestId === item.requestId
          ? { ...queuedItem, hasAttempted: true }
          : queuedItem);
        if (!persistMutationQueue(attempting)) break;
        activeQueueRequestId = item.requestId;
        renderAll();
        try {
          const result = await queueServerMutation(() => apiPost(item.action, item.payload, item.requestId));
          activeQueueRequestId = "";
          const remaining = mutationQueue.filter((queuedItem) => queuedItem.requestId !== item.requestId);
          if (!persistMutationQueue(remaining)) break;
          didSync = true;
          applyConfirmedReview(item, result);
          if (item.action === "review_records") {
            const verb = item.payload.status === "approved" ? "قبول" : "رفض";
            const updatedCount = Number(result.updatedCount || 0);
            const skippedCount = Number(result.skippedCount || 0);
            showToast(
              skippedCount
                ? `أكد Google Sheets ${verb} ${updatedCount} سجلًا، وتخطّى ${skippedCount} سجلًا لم يعد معلّقًا. حدّث السجل للمراجعة.`
                : `تم تأكيد ${verb} ${updatedCount} سجلًا في Google Sheets.`,
              skippedCount ? "warning" : "success",
              skippedCount ? 7000 : 4200
            );
          } else if (item.action === "add_trip") {
            showToast("تم تسجيل الرحلة في Google Sheets.", "success");
          } else if (item.action === "add_extra_day") {
            showToast("تم تسجيل اليوم الإضافي في Google Sheets وهو الآن تحت مراجعة المشرف.", "success");
          } else if (item.action === "add_settlement") {
            showToast(
              item.payload?.isCustody === true
                ? "تم حفظ عهدة البسكول والكارتات وتحديث الرصيد."
                : "تم حفظ تسوية العهدة في Google Sheets.",
              "success"
            );
          } else if (item.action === "add_close_day") {
            showToast("تم حفظ تقفيل اليوم في Google Sheets.", "success");
          } else if (item.action === "add_location") {
            showToast("تم حفظ موقع العميل في Google Sheets.", "success");
          }
        } catch (error) {
          const isTransient = !navigator.onLine ||
            /تعذر تأكيد|انتهت مهلة|انقطع الإنترنت|تعذر الاتصال|لم يصل تأكيد|راجع السجل|راجع سجل/.test(error.message || "");
          if (item.action === "add_trip" && !isTransient) {
            const remaining = mutationQueue.filter((queuedItem) => queuedItem.requestId !== item.requestId);
            activeQueueRequestId = "";
            if (!persistMutationQueue(remaining)) break;
            renderAll();
            await pullState(false);
            showToast(`لم يتم تسجيل الرحلة: ${error.message}`, "error", 8000);
            continue;
          }
          const updated = mutationQueue.map((queuedItem) => queuedItem.requestId === item.requestId ? {
            ...queuedItem,
            status: isTransient ? "queued" : "failed",
            error: error.message || "تعذر تنفيذ الطلب."
          } : queuedItem);
          activeQueueRequestId = "";
          if (!persistMutationQueue(updated)) break;
          renderAll();
          if (!isTransient) showToast(`تعذر إرسال طلب محفوظ: ${error.message}`, "error", 8000);
          if (isTransient) {
            showToast("لم يصل تأكيد Google Sheets بعد. الطلب ما زال محفوظًا وستتم إعادة المحاولة تلقائيًا.", "warning", 7000);
            break;
          }
        }
      }
      if (didSync) {
        await pullState(false);
        renderAll();
      }
      return didSync;
    } finally {
      activeQueueRequestId = "";
      queueSyncBusy = false;
    }
  }

  function isCustodySettlement(item) {
    if (typeof item?.isCustody === "boolean") return item.isCustody;
    const expenses = Array.isArray(item?.expenses) ? item.expenses : [];
    return expenses.some((expense) => expense.type === "pounds" || expense.type === "cards") ||
      (!expenses.length && Number(item?.receivedToday || 0) > 0 && Number(item?.spent || 0) === 0);
  }

  function applyServerState(data) {
    if (!data || !data.user) throw new Error("استجابة غير مكتملة من الخادم.");
    if (Number(data.queueVersion) !== 4 || !Array.isArray(data.monthlySummary) || !Array.isArray(data.settlements) || !Array.isArray(data.closeDays)) {
      throw new Error("نسخة Google Apps Script المنشورة قديمة. حدّث Code.gs إلى الإصدار الجديد وانشره.");
    }
    const receivedSettlements = Array.isArray(data.settlements) ? data.settlements : [];
    const custodySettlements = Array.isArray(data.custodySettlements)
      ? data.custodySettlements
      : receivedSettlements.filter(isCustodySettlement);
    const trips = (Array.isArray(data.trips) ? data.trips : [])
      .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")) || String(b.id || "").localeCompare(String(a.id || "")));
    const totalTripCount = Number(data.tripCount == null ? trips.length : data.tripCount);
    const extraDays = (Array.isArray(data.extraDays) ? data.extraDays : []).map((item) => ({
      ...item,
      status: item.status || "pending"
    }));
    const pendingExtraDays = extraDays.filter((item) => item.status === "pending");
    state = {
      user: data.user,
      accounts: Array.isArray(data.accounts) ? data.accounts : [],
      trips,
      extraDays,
      settlements: Array.isArray(data.custodySettlements)
        ? receivedSettlements
        : receivedSettlements.filter((item) => !isCustodySettlement(item)),
      custodySettlements,
      closeDays: Array.isArray(data.closeDays) ? data.closeDays : [],
      custodyBalances: data.custodyBalances && typeof data.custodyBalances === "object" ? data.custodyBalances : {},
      monthlySummary: Array.isArray(data.monthlySummary) ? data.monthlySummary : [],
      summaryMonth: String(data.summaryMonth || ""),
      adminKpis: data.adminKpis || null,
      savedPlaces: Array.isArray(data.savedPlaces) ? data.savedPlaces : [],
      savedClients: Array.isArray(data.savedClients) ? data.savedClients : [],
      clientLocations: Array.isArray(data.clientLocations) ? data.clientLocations : [],
      tripCount: totalTripCount,
      tripAllowanceTotal: Number(data.tripAllowanceTotal || 0),
      extraCount: Number(data.extraCount == null ? extraDays.length : data.extraCount),
      pendingExtraCount: Number(data.pendingExtraCount == null ? pendingExtraDays.length : data.pendingExtraCount),
      pendingExtraIds: Array.isArray(data.pendingExtraIds) ? data.pendingExtraIds : [],
      queueVersion: Number(data.queueVersion) || 0,
      allowance: Number.isFinite(Number(data.allowance)) ? Number(data.allowance) : 50
    };
    cacheState();
    renderAll();
  }

  async function pullState(showMessage = false) {
    lastStateError = "";
    recordsSyncBusy = true;
    const hasCachedData = Boolean(localStorage.getItem(CONFIG.cacheKey));
    updateRecordsSyncStatus(false, hasCachedData
      ? "جاري تحديث البيانات... تظهر حاليًا البيانات المخزنة قديمًا."
      : "جاري تحديث البيانات...");
    if (!sessionToken()) {
      recordsSyncBusy = false;
      updateRecordsSyncStatus(false);
      return false;
    }
    if (!navigator.onLine) {
      lastStateError = "أنت غير متصل بالإنترنت.";
      recordsSyncReady = false;
      recordsSyncBusy = false;
      updateRecordsSyncStatus(false);
      if (showMessage) setStatus("أنت غير متصل. يتم عرض آخر بيانات محفوظة على هذا الجهاز.", "warning");
      return false;
    }
    try {
      const response = await apiPost("get_state", {
        tripPage: currentPage,
        extraPage: extraCurrentPage,
        summaryMonth: $("summaryMonthInput")?.value || ""
      });
      if (!response?.ok) throw new Error(response?.error || "تعذر تحميل البيانات.");
      recordsSyncReady = true;
      applyServerState(response.data);
      recordsSyncBusy = false;
      updateRecordsSyncStatus(true);
      if (showMessage) setStatus("تم تحديث البيانات من Google Sheets.", "success");
      return true;
    } catch (error) {
      lastStateError = error.message || "تعذر تحميل بيانات الحساب من Google Sheets.";
      recordsSyncReady = false;
      recordsSyncBusy = false;
      updateRecordsSyncStatus(false);
      if (showMessage) setStatus("تعذر تحديث البيانات الآن.", "error");
      return false;
    }
  }

  function clearInvalidSession() {
    localStorage.removeItem(CONFIG.sessionKey);
    state.user = null;
    state.accounts = [];
    state.trips = [];
    cacheState();
    renderHeader();
  }

  function isInvalidSessionError(message) {
    return message.startsWith("انتهت الجلسة") || message === "الحساب غير موجود.";
  }

  async function restoreSessionInBackground() {
    const loaded = await pullState(false);
    if (loaded) {
      await syncMutationQueue();
      return;
    }

    if (isInvalidSessionError(lastStateError)) {
      clearInvalidSession();
      showToast("انتهت الجلسة. سجل الدخول مرة أخرى.", "warning", 6000);
      return;
    }

    showToast("تعذر تحديث البيانات. يتم عرض آخر بيانات محفوظة.", "warning", 5000);
  }

  function runMutation(action, payload, successMessage) {
    return queueServerMutation(async () => {
      if (!navigator.onLine) {
        showToast("النت فاصل. افتح النت الأول وبعد كده سجل.", "error", 6000);
        return false;
      }
      try {
        await apiPost(action, payload);
        const refreshed = await pullState(false);
        if (successMessage) {
          setStatus(
            refreshed
              ? successMessage
              : `${successMessage} لكن تعذر تحديث البيانات. اضغط "تحديث من Google Sheets".`,
            refreshed ? "success" : "warning",
            7000
          );
        }
        return true;
      } catch (error) {
        const refreshed = await pullState(false);
        if (action === "delete_trip") {
          const unconfirmed = !navigator.onLine ||
            /تعذر تأكيد|انتهت مهلة|انقطع الإنترنت|تعذر الاتصال|لم يصل تأكيد|راجع السجل|راجع سجل/.test(error.message || "");
          const tripStillExists = state.trips.some((trip) => String(trip.id) === String(payload.id));
          const deletionConfirmedByRefresh = unconfirmed && refreshed && !tripStillExists;
          const resultMessage = deletionConfirmedByRefresh
            ? "تم حذف الرحلة بنجاح."
            : unconfirmed && refreshed && tripStillExists
              ? "لم يتم حذف الرحلة؛ ما زالت موجودة في السجل."
              : unconfirmed
                ? `لم يصل تأكيد حذف الرحلة: ${error.message}`
                : `لم يتم حذف الرحلة: ${error.message}`;
          setStatus(
            `${resultMessage} ${refreshed ? "تم تحديث السجل." : 'تعذر تحديث السجل؛ اضغط "تحديث من Google Sheets" عند استقرار الاتصال.'}`,
            deletionConfirmedByRefresh ? "success" : "error",
            8000
          );
        } else {
          setStatus(error.message, "error");
        }
        return false;
      }
    });
  }

  function compareAppVersions(firstVersion, secondVersion) {
    const parse = (version) => {
      const value = String(version || "").trim().replace(/^v/i, "");
      if (!/^\d+(?:\.\d+)*$/.test(value)) return null;
      const parts = value.split(".").map(Number);
      return parts.every(Number.isSafeInteger) ? parts : null;
    };
    const first = parse(firstVersion);
    const second = parse(secondVersion);
    if (!first || !second) return null;
    const length = Math.max(first.length, second.length);
    for (let index = 0; index < length; index += 1) {
      const difference = (first[index] || 0) - (second[index] || 0);
      if (difference) return difference > 0 ? 1 : -1;
    }
    return 0;
  }

  function getCurrentAppVersion() {
    const bridge = window.WebToApk;
    if (bridge && typeof bridge.getAppVersion === "function") {
      try {
        const installedVersion = String(bridge.getAppVersion() || "").trim();
        if (installedVersion) return installedVersion;
      } catch (error) {
        console.warn("تعذر قراءة إصدار APK المثبت.", error);
      }
    }
    return CONFIG.appVersion;
  }

  let pendingUpdateDownload = null;

  function triggerUpdateApkDownload() {
    if (!pendingUpdateDownload) return;
    const link = document.createElement("a");
    link.href = pendingUpdateDownload.url;
    link.download = `TAGADDOD-${pendingUpdateDownload.version}.apk`;
    link.rel = "noopener";
    link.hidden = true;
    document.body.append(link);
    link.click();
    link.remove();
  }

  function showUpdateDownloadScreen(apkUrl, version) {
    const downloadUrl = new URL(apkUrl, window.location.href);
    if (downloadUrl.protocol !== "https:") {
      throw new Error("رابط التحديث يجب أن يكون آمنًا ويبدأ بـ https.");
    }
    pendingUpdateDownload = { url: downloadUrl.href, version };
    $("updateDownloadVersion").textContent = `الإصدار الجديد: ${version}`;
    $("updateDownloadModal").classList.remove("hidden");
    triggerUpdateApkDownload();
  }

  async function checkForAppUpdate(manual = false) {
    if (!CONFIG.updateCheckUrl) {
      if (manual) showToast("رابط فحص التحديث غير مُعدّ.", "error");
      return;
    }
    if (!navigator.onLine) {
      if (manual) showToast("اتصل بالإنترنت لفحص آخر إصدار.", "warning");
      return;
    }
    try {
      const sep = CONFIG.updateCheckUrl.includes("?") ? "&" : "?";
      const res = await fetch(`${CONFIG.updateCheckUrl}${sep}t=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) throw new Error("تعذر الوصول لملف التحديثات.");
      const data = await res.json();
      const latestVersion = String(data.version || "").trim();
      const apkUrl = String(data.apkUrl || "").trim();
      const notes = String(data.notes || "").trim();
      const currentVersion = getCurrentAppVersion();
      const versionComparison = compareAppVersions(latestVersion, currentVersion);
      if (versionComparison === null) {
        throw new Error("رقم الإصدار في ملف التحديثات غير صالح.");
      }

      if (versionComparison > 0) {
        if (!apkUrl) throw new Error("يوجد إصدار أحدث لكن رابط تحميله غير مُعدّ.");
        const msg = `يتوفر إصدار جديد (${latestVersion}) — الإصدار الحالي (${currentVersion})${notes ? `\n\nالتحديثات:\n${notes}` : ""}\n\nهل تريد تحميل النسخة الجديدة الآن؟`;
        if (confirm(msg) && apkUrl) {
          showUpdateDownloadScreen(apkUrl, latestVersion);
        }
      } else if (manual) {
        const statusMessage = versionComparison === 0
          ? `أنت على أحدث إصدار بالفعل (v${currentVersion}).`
          : `نسختك الحالية (v${currentVersion}) أحدث من آخر إصدار معلن (v${latestVersion})، ولا تحتاج إلى تحديث.`;
        showToast(statusMessage, "success", 6000);
      }
    } catch (error) {
      if (manual) showToast(error.message || "تعذر فحص التحديث الآن.", "error", 7000);
      else console.warn("تعذر فحص تحديث التطبيق.", error);
    }
  }

  function setView(view) {
    ["authSection", "profileModalSection", "appSection"].forEach((id) => $(id)?.classList.add("hidden"));
    if (view === "auth") $("authSection")?.classList.remove("hidden");
    else if (view === "profile") $("profileModalSection")?.classList.remove("hidden");
    else $("appSection")?.classList.remove("hidden");
    document.body.classList.toggle("analysis-view", view === "app" && $("analysisTab")?.classList.contains("active"));
    renderLoginEntry();
    $("backToSamplesBtn")?.classList.toggle("hidden", view !== "auth");
  }

  function renderThemeToggle(isDarkMode) {
    document.body.classList.toggle("dark-mode", isDarkMode);
    const button = $("themeToggleBtn");
    const icon = button?.querySelector(".theme-toggle-icon");
    const label = $("themeToggleLabel");
    if (!button || !icon || !label) return;
    const accessibleLabel = isDarkMode ? "تفعيل الوضع النهاري" : "تفعيل الوضع الليلي";
    icon.textContent = isDarkMode ? "☀️" : "🌙";
    label.textContent = isDarkMode ? "الوضع النهاري" : "الوضع الليلي";
    button.setAttribute("aria-label", accessibleLabel);
    button.setAttribute("title", accessibleLabel);
    button.setAttribute("aria-pressed", String(isDarkMode));
  }

  function loadThemeMode() {
    let isDarkMode = false;
    try {
      isDarkMode = localStorage.getItem(CONFIG.themeKey) === "dark";
    } catch (error) {
      console.warn("تعذر قراءة تفضيل الوضع اللوني.", error);
    }
    renderThemeToggle(isDarkMode);
  }

  function toggleThemeMode() {
    const isDarkMode = !document.body.classList.contains("dark-mode");
    renderThemeToggle(isDarkMode);
    try {
      localStorage.setItem(CONFIG.themeKey, isDarkMode ? "dark" : "light");
    } catch (error) {
      console.warn("تعذر حفظ تفضيل الوضع اللوني.", error);
      showToast("تعذر حفظ اختيار الوضع على هذا الجهاز.", "warning", 5000);
    }
  }

  function renderLoginEntry() {
    const show = !state.user && !$("appSection")?.classList.contains("hidden");
    $("openLoginFromSamplesBtn")?.classList.toggle("hidden", !show);
    $("guestLoginPrompt")?.classList.toggle("hidden", !show);
  }

  async function openRecordsAfterSync() {
    if (recordsSyncBusy) return;
    await pullState(false);
  }

  function switchRecordsView(view) {
    const views = {
      home: "recordsHomeView",
      trips: "tripRecordsView",
      extra: "extraRecordsView"
    };
    Object.entries(views).forEach(([name, id]) => $(id)?.classList.toggle("hidden", name !== view));
  }

  function switchTab(tabId) {
    if (["closeDayTab", "poundsTab", "cardsTab", "newTripTab", "extraDayTab", "locationsTab", "recordsTab", "custodyTab", "settlementTab", "adminTab"].includes(tabId) && !state.user) {
      openLogin();
      return;
    }
    if (tabId === "adminTab" && !isAdmin()) {
      alert("هذه الصفحة متاحة للمشرف فقط.");
      return;
    }
    $("appTabs")?.classList.toggle("hidden", tabId === "homeTab");
    document.body.classList.toggle("analysis-view", tabId === "analysisTab");
    document.querySelectorAll(".tab-btn").forEach((button) => button.classList.toggle("active", button.dataset.tab === tabId));
    document.querySelectorAll(".tab-panel").forEach((panel) => panel.classList.toggle("active", panel.id === tabId));
    if (tabId !== "recordsTab") $("floatingSyncStatus")?.classList.add("hidden");
    if (tabId === "recordsTab") {
      switchRecordsView("home");
      currentPage = 1;
      extraCurrentPage = 1;
      renderTrips();
      renderExtraDays();
      if (recordsSyncBusy) {
        showFloatingSyncStatus("loading", "جاري التحديث من Google Sheets...");
      } else {
        openRecordsAfterSync();
      }
    }
    if (tabId === "extraDayTab") {
      renderExtraDays();
      pullState(false);
    }
    if (tabId === "locationsTab") {
      renderLocations();
      pullState(false);
    }
    if (tabId === "custodyTab") {
      applyRememberedCustodyBalance();
      renderSettlements();
      pullState(false);
    }
    if (tabId === "settlementTab") {
      renderSettlements();
      pullState(false);
    }
    if (tabId === "adminTab") {
      renderAdminKpis();
      renderPerformanceCharts();
      pullState(false);
    }
    if (tabId === "closeDayTab") {
      renderCloseDayRecords();
      renderCloseDayReport();
      pullState(false);
    }
    if (tabId === "poundsTab") {
      applyRememberedCustodyBalance("pounds");
      renderCustodyRecords("pounds");
    }
    if (tabId === "cardsTab") {
      applyRememberedCustodyBalance("cards");
      renderCustodyRecords("cards");
    }
  }

  function renderHeader() {
    const badge = $("userBadge");
    if (badge) {
      const name = badge.querySelector(".user-badge-name");
      const details = badge.querySelector(".user-badge-details");
      const userDetails = state.user ? `${state.user.phone} · ${isAdmin() ? "مشرف" : "مندوب"}` : "";
      if (name && details) {
        name.textContent = state.user?.name || "";
        details.textContent = userDetails;
      } else {
        badge.textContent = state.user ? `${state.user.name} · ${userDetails}` : "زائر";
      }
      if (state.user) {
        const label = `${state.user.name} · ${userDetails}`;
        badge.setAttribute("aria-label", label);
        badge.title = label;
      } else {
        badge.removeAttribute("aria-label");
        badge.removeAttribute("title");
      }
      badge.classList.toggle("hidden", !state.user);
    }
    const avatar = $("headerAvatar");
    if (avatar) {
      avatar.src = state.user?.avatar || "";
      avatar.classList.toggle("hidden", !state.user?.avatar);
    }
    $("logoutBtn")?.classList.toggle("hidden", !state.user);
    $("openChangePassBtn")?.classList.toggle("hidden", !state.user);
    renderLoginEntry();
    document.querySelectorAll(".admin-only").forEach((el) => el.classList.toggle("hidden", !isAdmin()));
    setConnectionBadge();
  }

  function todayDateString() {
    const today = new Date();
    return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  }

  function readCloseDayRecords() {
    try {
      const value = JSON.parse(localStorage.getItem(CONFIG.closeDayKey) || "[]");
      if (!Array.isArray(value)) return [];
      const records = value.map(({ images, ...record }) => record);
      if (records.some((record, index) => Object.prototype.hasOwnProperty.call(value[index] || {}, "images"))) {
        localStorage.setItem(CONFIG.closeDayKey, JSON.stringify(records));
      }
      return records;
    } catch (error) {
      return [];
    }
  }

  function writeCloseDayRecords(records) {
    try {
      localStorage.setItem(CONFIG.closeDayKey, JSON.stringify(records));
      return true;
    } catch (error) {
      showToast("تعذر حفظ بيانات التقفيل محليًا.", "error", 7000);
      return false;
    }
  }

  function renderCloseDayReport() {
    const body = $("closeDayReportBody");
    if (!body) return;
    if (!isAdmin()) {
      body.innerHTML = "";
      return;
    }
    const selectedDate = $("closeDayReportDate")?.value || todayDateString();
    const recordsById = new Map();
    const queuedCloseDays = currentUserQueue()
      .filter((item) => item.action === "add_close_day" && (item.status === "queued" || item.status === "failed"))
      .map((item) => ({ ...item.payload, ownerPhone: item.userPhone }));
    [...(state.closeDays || []), ...readCloseDayRecords(), ...queuedCloseDays].forEach((record) => {
      if (record.date === selectedDate) {
        recordsById.set(String(record.id || `${record.date}_${record.repPhone}_${record.client}`), record);
      }
    });
    const records = [...recordsById.values()].sort((a, b) =>
      String(a.repName || "").localeCompare(String(b.repName || ""), "ar") ||
      String(a.client || "").localeCompare(String(b.client || ""), "ar")
    );
    body.innerHTML = records.length ? records.map((record) => `
      <tr>
        <td data-label="التاريخ">${escapeHtml(record.date || "")}</td>
        <td data-label="المندوب">${escapeHtml(record.repName || "")}</td>
        <td data-label="التاجر">${escapeHtml(record.client || "")}</td>
        <td data-label="الكمية النازلة في الأوردر">${escapeHtml(record.orderQty ?? "")}</td>
        <td data-label="الكمية المستلمة">${escapeHtml(record.receivedQty ?? "")}</td>
        <td data-label="العربية">${escapeHtml(record.vehicle || "")}</td>
      </tr>
    `).join("") : '<tr><td colspan="6">لا توجد تقفيلات مسجلة في هذا التاريخ.</td></tr>';
  }

  function renderCloseDayRecords() {
    const container = $("closeDayRecords");
    if (!container) return;
    const recordsById = new Map();
    [...(state.closeDays || []), ...readCloseDayRecords()].forEach((record) => {
      const phone = normalizePhone(record.ownerPhone || record.repPhone);
      if (isAdmin() || !phone || phone === normalizePhone(state.user?.phone)) {
        recordsById.set(String(record.id || `${record.date}_${record.client}_${record.repName}`), record);
      }
    });
    const records = [...recordsById.values()].sort((a, b) => String(b.date).localeCompare(String(a.date)));
    if (!records.length) {
      container.innerHTML = '<p class="muted">لا توجد سجلات تقفيل محفوظة بعد.</p>';
      return;
    }
    container.innerHTML = records.map((record, index) => `
      <article class="close-day-record">
        <div><span>التاريخ</span><strong>${escapeHtml(record.date)}</strong></div>
        <div><span>التاجر</span><strong>${escapeHtml(record.client)}</strong></div>
        <div><span>الكمية المستلمة</span><strong>${escapeHtml(record.receivedQty)}</strong></div>
        <div><span>الكمية النازلة في الأوردر</span><strong>${escapeHtml(record.orderQty)}</strong></div>
        <div><span>العربية</span><strong>${escapeHtml(record.vehicle)}</strong></div>
        <button class="secondary close-day-share-btn" type="button" data-close-index="${index}">مشاركة</button>
      </article>
    `).join("");
    container.querySelectorAll("[data-close-index]").forEach((button) => {
      button.addEventListener("click", () => shareCloseDayRecord(records[Number(button.dataset.closeIndex)]));
    });
  }

  async function prepareCloseDayImages(fileList) {
    const files = Array.from(fileList || []).filter((file) => file.type.startsWith("image/"));
    if (!files.length) return [];
    if (files.length > 10) throw new Error("يمكن إرفاق 10 صور فاتورة كحد أقصى.");
    const images = [];
    for (const file of files) {
      const proof = await readProofImage(file);
      images.push({ name: proof.name, dataUrl: proof.dataUrl, type: proof.type });
    }
    return images;
  }

  function closeDayText(record) {
    return [
      `التاريخ: ${record.date}`,
      `التاجر: ${record.client}`,
      `الكمية المستلمة: ${record.receivedQty}`,
      `العربية: ${record.vehicle}`
    ].join("\n");
  }

  function collectCloseDayForm() {
    const date = $("closeDayDate")?.value;
    const client = $("closeDayClient")?.value.trim();
    const receivedQty = $("closeDayReceivedQty")?.value.trim();
    const orderQty = $("closeDayOrderQty")?.value.trim();
    const vehicle = $("closeDayVehicle")?.value.trim();
    if (!date || !client || receivedQty === "" || orderQty === "" || !vehicle) {
      throw new Error("أكمل التاريخ واسم التاجر والكميات والعربية.");
    }
    if (![Number(receivedQty), Number(orderQty)].every((quantity) => Number.isFinite(quantity) && quantity >= 0)) {
      throw new Error("أدخل كميتي المستلم والنازل في الأوردر كأرقام صحيحة غير سالبة.");
    }
    const repPhone = isAdmin() ? $("closeDayRepSelect")?.value : state.user?.phone;
    const rep = state.accounts.find((account) => normalizePhone(account.phone) === normalizePhone(repPhone));
    if (!repPhone || !rep) throw new Error("اختر المندوب.");
    return {
      id: `close_${newRequestId()}`,
      date,
      client,
      receivedQty: Number(receivedQty),
      orderQty: Number(orderQty),
      vehicle,
      repPhone: normalizePhone(repPhone),
      repName: rep.name,
      ownerPhone: normalizePhone(repPhone),
      createdAt: new Date().toISOString()
    };
  }

  async function shareCloseDayRecord(record) {
    if (!record) return;
    const text = closeDayText(record);
    const files = [];
    for (const image of record.images || []) {
      const blob = await (await fetch(image.dataUrl)).blob();
      files.push(new File([blob], image.name || "فاتورة.jpg", { type: blob.type || "image/jpeg" }));
    }
    if (navigator.share) {
      try {
        if (files.length && navigator.canShare?.({ files })) {
          await navigator.share({ text, files });
        } else {
          await navigator.share({ text });
        }
        showToast("تمت مشاركة تقفيل اليوم.", "success");
        return;
      } catch (error) {
        if (error?.name === "AbortError") return;
      }
    }
    if (navigator.clipboard) await navigator.clipboard.writeText(text).catch(() => {});
    showToast("تم تجهيز التفاصيل للمشاركة أو النسخ.", "success");
  }

  function renderSmartAlerts() {
    const container = $("smartAlerts");
    if (!container) return;
    container.innerHTML = "";
    if (!state.user) return;

    const today = todayDateString();
    const phone = normalizePhone(state.user.phone);
    const hasTripToday = [...state.trips, ...queuedLocalRecords("add_trip")].some((trip) =>
      trip.date === today && normalizePhone(trip.ownerPhone || trip.repPhone) === phone
    );
    if (hasTripToday) return;
    const item = document.createElement("article");
    item.className = "smart-alert warning";
    item.innerHTML = '<span class="smart-alert-icon">🛣️</span><div><strong>لم تسجل بدل السفر اليوم</strong><p>سجّل بدل السفر الآن حتى لا تنساه.</p></div><button class="secondary" type="button">تسجيل بدل السفر</button>';
    item.querySelector("button").addEventListener("click", () => switchTab("newTripTab"));
    container.appendChild(item);
  }

  function readCustodyBalances() {
    try {
      const value = JSON.parse(localStorage.getItem(CONFIG.custodyKey) || "{}");
      return value && typeof value === "object" ? value : {};
    } catch (error) {
      return {};
    }
  }

  function writeCustodyBalance(repPhone, remaining, type = "") {
    const balances = readCustodyBalances();
    const phone = normalizePhone(repPhone);
    balances[type ? `${type}_${phone}` : phone] = Number(remaining || 0);
    try { localStorage.setItem(CONFIG.custodyKey, JSON.stringify(balances)); } catch (error) {}
  }

  function readCustodyRecords(type) {
    try {
      const key = type === "pounds" ? CONFIG.poundsKey : CONFIG.cardsKey;
      const value = JSON.parse(localStorage.getItem(key) || "[]");
      return Array.isArray(value) ? value : [];
    } catch (error) {
      return [];
    }
  }

  function writeCustodyRecords(type, records) {
    const key = type === "pounds" ? CONFIG.poundsKey : CONFIG.cardsKey;
    try {
      localStorage.setItem(key, JSON.stringify(records.slice(0, 100)));
      return true;
    } catch (error) {
      showToast("تعذر الحفظ المحلي. قد تكون الصور كبيرة جدًا.", "error", 7000);
      return false;
    }
  }

  function addCustodyItemRow(type, name = "", amount = "") {
    const container = $(`${type}Items`);
    if (!container) return;
    const row = document.createElement("div");
    row.className = "custody-item-row";
    row.innerHTML = `
      <label>${type === "pounds" ? "التاجر / بند البسكول" : "التاجر / بند الكارتات"}<input type="text" data-custody-name maxlength="150" value="${escapeHtml(name)}" placeholder="${type === "pounds" ? "اسم التاجر أو رقم البند" : "اسم التاجر أو رقم الكارت"}"></label>
      <label>المبلغ (جنيه)<input type="number" data-custody-amount min="0" step="0.01" value="${escapeHtml(amount)}" inputmode="decimal" placeholder="0.00"></label>
      <label>صور الإثبات<input type="file" accept="image/*" multiple data-custody-proofs></label>
      <button class="btn btn-danger btn-sm" type="button" data-remove-custody>حذف البند</button>
    `;
    row.querySelector("[data-remove-custody]").addEventListener("click", () => {
      row.remove();
      updateCustodyTotals(type);
    });
    row.querySelector("[data-custody-proofs]").addEventListener("change", async (event) => {
      try {
        const proofImages = [];
        for (const file of Array.from(event.target.files || [])) {
          const proof = await readProofImage(file);
          proofImages.push({ name: proof.name, dataUrl: proof.dataUrl, type: proof.type });
        }
        row.dataset.proofImages = JSON.stringify(proofImages);
        showToast("تم تجهيز صور الإثبات.", "success");
      } catch (error) {
        showToast(error.message || "تعذر تجهيز صور الإثبات.", "error", 7000);
      }
    });
    container.appendChild(row);
  }

  function updateCustodyTotals(type) {
    const before = Number($(`${type}PriorBalance`)?.value || 0);
    const spent = [...document.querySelectorAll(`#${type}Items .custody-item-row`)].reduce((sum, row) => {
      const amount = Number(row.querySelector("[data-custody-amount]")?.value || 0);
      return sum + (Number.isFinite(amount) && amount >= 0 ? amount : 0);
    }, 0);
    const remaining = before - spent;
    $(`${type}Before`).textContent = formatMoney(before);
    $(`${type}Spent`).textContent = formatMoney(spent);
    $(`${type}Remaining`).textContent = formatMoney(remaining);
    $(`${type}Remaining`).classList.toggle("negative", remaining < 0);
  }

  function collectCustodyForm(type) {
    const date = $(`${type}Date`)?.value;
    const repPhone = isAdmin() ? $(`${type}RepSelect`)?.value : state.user?.phone;
    const priorBalance = Number($(`${type}PriorBalance`)?.value || 0);
    if (!date) throw new Error("اختر تاريخ العملية.");
    if (!repPhone) throw new Error("اختر المندوب.");
    if (!Number.isFinite(priorBalance) || priorBalance < 0) throw new Error("أدخل رصيدًا صحيحًا غير سالب.");
    const items = [];
    document.querySelectorAll(`#${type}Items .custody-item-row`).forEach((row) => {
      const name = row.querySelector("[data-custody-name]")?.value.trim();
      const amountText = row.querySelector("[data-custody-amount]")?.value.trim();
      if (!name && !amountText) return;
      const amount = Number(amountText);
      if (!name || !amountText || !Number.isFinite(amount) || amount < 0) throw new Error("أكمل اسم البند والمبلغ لكل بند.");
      let proofImages = [];
      try { proofImages = JSON.parse(row.dataset.proofImages || "[]"); } catch (error) { proofImages = []; }
      items.push({ name, amount, gratuity: 0, type, proofImages });
    });
    if (!items.length) throw new Error("أضف بندًا واحدًا على الأقل.");
    if (items.length > 100) throw new Error("لا يمكن إضافة أكثر من 100 بند.");
    const account = state.accounts.find((item) => normalizePhone(item.phone) === normalizePhone(repPhone));
    const repName = account?.name || state.user?.name || "";
    const spent = items.reduce((sum, item) => sum + item.amount, 0);
    const remaining = priorBalance - spent;
    return { date, repPhone, repName, priorBalance, items, spent, remaining };
  }

  async function shareCustodyRecord(type, record) {
    if (!record) return;
    const title = type === "pounds" ? "عهدة البسكول" : "عهدة الكارتات";
    const typeName = type === "pounds" ? "بسكول" : "كارتات";
    const lines = [
      title,
      `التاريخ: ${record.date}`,
      `المندوب: ${record.repName}`,
      `رصيد العهدة قبل الخصم: ${formatMoney(record.priorBalance)}`,
      `إجمالي ${typeName}: ${formatMoney(record.spent)}`,
      `الباقي مع المندوب: ${formatMoney(record.remaining)}`
    ];
    record.items.forEach((item, index) => lines.push(`${index + 1}- ${item.name}: ${formatMoney(item.amount)}`));
    const text = lines.join("\n");
    const files = [];
    for (const item of record.items || []) {
      for (const image of item.proofImages || []) {
        try {
          const blob = await (await fetch(image.dataUrl)).blob();
          files.push(new File([blob], image.name || "اثبات.jpg", { type: blob.type || "image/jpeg" }));
        } catch (error) {}
      }
    }
    if (navigator.share) {
      try {
        if (files.length && navigator.canShare?.({ files })) await navigator.share({ title, text, files });
        else await navigator.share({ title, text });
        showToast("تمت المشاركة.", "success");
        return;
      } catch (error) {
        if (error?.name === "AbortError") return;
      }
    }
    if (navigator.clipboard) await navigator.clipboard.writeText(text).catch(() => {});
    showToast("تم تجهيز تفاصيل العهدة للمشاركة أو النسخ.", "success");
  }

  function renderCustodyRecords(type) {
    const container = $(`${type}Records`);
    if (!container) return;
    const records = readCustodyRecords(type).sort((a, b) => String(b.date).localeCompare(String(a.date)));
    if (!records.length) {
      container.innerHTML = '<p class="muted">لا توجد سجلات محفوظة بعد.</p>';
      return;
    }
    container.innerHTML = records.map((record, index) => `
      <article class="custody-record">
        <div><span>التاريخ</span><strong>${escapeHtml(record.date)}</strong></div>
        <div><span>المندوب</span><strong>${escapeHtml(record.repName)}</strong></div>
        <div><span>المخصوم</span><strong>${escapeHtml(formatMoney(record.spent))}</strong></div>
        <div><span>الباقي معه</span><strong>${escapeHtml(formatMoney(record.remaining))}</strong></div>
        <div><span>عدد البنود</span><strong>${record.items?.length || 0}</strong></div>
        <button class="secondary" type="button" data-custody-share="${index}">مشاركة بالتفصيل</button>
      </article>
    `).join("");
    container.querySelectorAll("[data-custody-share]").forEach((button) => {
      button.addEventListener("click", () => shareCustodyRecord(type, records[Number(button.dataset.custodyShare)]));
    });
  }

  function applyRememberedCustodyBalance(type = "settlement") {
    const select = type === "pounds" ? $("poundsRepSelect") : type === "cards" ? $("cardsRepSelect") : $("settlementRepSelect");
    if (!select) return;
    const phone = normalizePhone(select.value);
    const balance = type === "settlement"
      ? state.custodyBalances?.[phone] ?? readCustodyBalances()[`${type}_${phone}`] ?? readCustodyBalances()[phone]
      : readCustodyBalances()[`${type}_${phone}`] ?? readCustodyBalances()[phone];
    const input = type === "pounds" ? $("poundsPriorBalance") : type === "cards" ? $("cardsPriorBalance") : $("settlementPriorBalance");
    if (Number.isFinite(Number(balance))) input.value = Number(balance).toFixed(2);
    if (type === "settlement") updateSettlementTotals();
    else updateCustodyTotals(type);
  }

  function renderPerformanceCharts() {
    const month = $("performanceMonthInput")?.value || $("summaryMonthInput")?.value || state.summaryMonth || todayDateString().slice(0, 7);
    if ($("performanceMonthInput") && !$("performanceMonthInput").value) $("performanceMonthInput").value = month;
    const tripRows = [...state.trips, ...queuedLocalRecords("add_trip")].filter((trip) => !month || String(trip.date || "").slice(0, 7) === month);
    const repMap = new Map();
    tripRows.forEach((trip) => {
      const key = trip.repName || trip.repPhone || "غير محدد";
      const row = repMap.get(key) || { name: key, trips: 0, allowance: 0 };
      row.trips += 1;
      row.allowance += Number(trip.allowance || 0);
      repMap.set(key, row);
    });
    const repRows = [...repMap.values()].sort((a, b) => b.trips - a.trips).slice(0, 8);
    const repMax = Math.max(1, ...repRows.map((row) => row.trips));
    $("repPerformanceChart").innerHTML = repRows.length ? repRows.map((row) => `
      <div class="bar-chart-row">
        <span class="bar-chart-label">${escapeHtml(row.name)}</span>
        <div class="bar-chart-track"><span class="bar-chart-fill" style="width:${Math.max(4, row.trips / repMax * 100)}%"></span></div>
        <strong>${row.trips} رحلة · ${formatMoney(row.allowance)}</strong>
      </div>`).join("") : '<p class="muted">لا توجد رحلات لهذا الشهر.</p>';

    const areaMap = new Map();
    tripRows.forEach((trip) => {
      const area = String(trip.place || "").trim() || "غير محدد";
      areaMap.set(area, (areaMap.get(area) || 0) + 1);
    });
    const areaRows = [...areaMap.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count).slice(0, 8);
    const areaMax = Math.max(1, ...areaRows.map((row) => row.count));
    $("areaPerformanceChart").innerHTML = areaRows.length ? areaRows.map((row) => `
      <div class="bar-chart-row">
        <span class="bar-chart-label">${escapeHtml(row.name)}</span>
        <div class="bar-chart-track area"><span class="bar-chart-fill" style="width:${Math.max(4, row.count / areaMax * 100)}%"></span></div>
        <strong>${row.count} رحلة</strong>
      </div>`).join("") : '<p class="muted">لا توجد مناطق مسجلة لهذا الشهر.</p>';
  }

  function renderNotificationBadges() {
    const pending = isAdmin() ? Number(state.pendingExtraCount || 0) : 0;
    ["recordsTabBadge", "recordsHomeBadge", "extraRecordsBadge"].forEach((id) => {
      const el = $(id);
      if (!el) return;
      el.textContent = pending > 99 ? "99+" : String(pending);
      el.classList.toggle("hidden", pending <= 0);
    });
  }

  function renderAdminKpis() {
    if (!isAdmin()) return;
    const month = $("summaryMonthInput")?.value || state.summaryMonth;
    const queuedTrips = queuedLocalRecords("add_trip").filter((trip) => !month || String(trip.date || "").slice(0, 7) === month);
    const queuedLocs = queuedLocalRecords("add_location");
    const kpis = state.adminKpis || {
      monthTripsCount: (state.monthlySummary || []).reduce((s, r) => s + Number(r.days || 0), 0),
      monthAllowanceTotal: (state.monthlySummary || []).reduce((s, r) => s + Number(r.allowance || 0), 0),
      locationsCount: (state.clientLocations || []).length
    };
    const totalTrips = Number(kpis.monthTripsCount || 0) + queuedTrips.length;
    const totalAllowance = Number(kpis.monthAllowanceTotal || 0) + queuedTrips.reduce((s, t) => s + Number(t.allowance || 0), 0);
    const pendingExtra = Number(state.pendingExtraCount || 0);
    const totalLocs = Number(kpis.locationsCount ?? (state.clientLocations || []).length) + queuedLocs.length;

    if ($("kpiMonthTrips")) $("kpiMonthTrips").textContent = String(totalTrips);
    if ($("kpiMonthAllowance")) $("kpiMonthAllowance").textContent = formatMoney(totalAllowance);
    if ($("kpiPendingExtra")) $("kpiPendingExtra").textContent = String(pendingExtra);
    if ($("kpiLocationsCount")) $("kpiLocationsCount").textContent = String(totalLocs);
    if ($("kpiReviewExtraBtn")) $("kpiReviewExtraBtn").disabled = pendingExtra <= 0;
  }

  function renderDatalists() {
    const placeList = $("savedPlacesList");
    const localTrips = queuedLocalRecords("add_trip");
    const localLocs = queuedLocalRecords("add_location");

    if (placeList) {
      const places = new Set([
        ...(state.savedPlaces || []),
        ...localTrips.map((t) => String(t.place || "").trim()),
        ...localLocs.map((l) => String(l.place || "").trim())
      ].filter(Boolean));
      placeList.innerHTML = [...places].sort((a, b) => a.localeCompare(b, "ar"))
        .map((place) => `<option value="${escapeHtml(place)}">`).join("");
    }
    refreshClientAutocompleteMenus();
  }

  function getSavedClientNames() {
    return [...new Set([
      ...(state.savedClients || []),
      ...queuedLocalRecords("add_trip").map((trip) => String(trip.client || "").trim()),
      ...queuedLocalRecords("add_location").map((location) => String(location.clientName || "").trim())
    ].filter(Boolean))].sort((a, b) => a.localeCompare(b, "ar"));
  }

  function closeClientAutocomplete(input) {
    const menu = input.closest(".client-autocomplete")?.querySelector(".client-autocomplete-list");
    if (!menu) return;
    menu.classList.add("hidden");
    menu.classList.remove("opens-up");
    input.setAttribute("aria-expanded", "false");
  }

  function updateClientAutocomplete(input) {
    const wrapper = input.closest(".client-autocomplete");
    const menu = wrapper?.querySelector(".client-autocomplete-list");
    if (!wrapper || !menu) return;
    const query = input.value.trim().toLocaleLowerCase("ar-EG");
    const matches = getSavedClientNames()
      .filter((name) => !query || name.toLocaleLowerCase("ar-EG").includes(query))
      .slice(0, 40);
    menu.replaceChildren();
    if (!matches.length) {
      closeClientAutocomplete(input);
      return;
    }

    matches.forEach((name) => {
      const option = document.createElement("button");
      option.type = "button";
      option.className = "client-autocomplete-option";
      option.setAttribute("role", "option");
      option.textContent = name;
      option.addEventListener("pointerdown", (event) => event.preventDefault());
      option.addEventListener("mousedown", (event) => event.preventDefault());
      option.addEventListener("click", () => {
        input.value = name;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
        closeClientAutocomplete(input);
        input.focus();
      });
      menu.appendChild(option);
    });

    const viewportHeight = window.visualViewport?.height || window.innerHeight;
    const rect = wrapper.getBoundingClientRect();
    const spaceBelow = viewportHeight - rect.bottom;
    const spaceAbove = rect.top;
    const opensUp = spaceBelow < 180 && spaceAbove > spaceBelow;
    menu.classList.toggle("opens-up", opensUp);
    menu.style.maxHeight = `${Math.max(100, Math.min(220, (opensUp ? spaceAbove : spaceBelow) - 8))}px`;
    menu.classList.remove("hidden");
    input.setAttribute("aria-expanded", "true");
  }

  function bindClientAutocomplete() {
    document.querySelectorAll(".client-autocomplete input").forEach((input) => {
      const menu = input.closest(".client-autocomplete").querySelector(".client-autocomplete-list");
      menu.id = `${input.id}Suggestions`;
      input.setAttribute("role", "combobox");
      input.setAttribute("aria-autocomplete", "list");
      input.setAttribute("aria-controls", menu.id);
      input.setAttribute("aria-expanded", "false");
      input.addEventListener("focus", () => updateClientAutocomplete(input));
      input.addEventListener("input", () => updateClientAutocomplete(input));
      input.addEventListener("keydown", (event) => {
        if (event.key === "ArrowDown" && !menu.classList.contains("hidden")) {
          event.preventDefault();
          menu.querySelector("button")?.focus();
        } else if (event.key === "Escape") {
          closeClientAutocomplete(input);
        }
      });
      input.addEventListener("blur", () => window.setTimeout(() => {
        if (!menu.contains(document.activeElement)) closeClientAutocomplete(input);
      }, 120));
      menu.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          closeClientAutocomplete(input);
          input.focus();
          return;
        }
        if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
        event.preventDefault();
        const options = [...menu.querySelectorAll("button")];
        const current = options.indexOf(document.activeElement);
        const next = event.key === "ArrowDown"
          ? (current + 1) % options.length
          : (current - 1 + options.length) % options.length;
        options[next]?.focus();
      });
    });
    window.visualViewport?.addEventListener("resize", refreshClientAutocompleteMenus);
    window.visualViewport?.addEventListener("scroll", refreshClientAutocompleteMenus);
  }

  function refreshClientAutocompleteMenus() {
    document.querySelectorAll(".client-autocomplete input").forEach((input) => {
      if (document.activeElement === input && !input.closest(".client-autocomplete").querySelector(".client-autocomplete-list").classList.contains("hidden")) {
        updateClientAutocomplete(input);
      }
    });
  }

  function syncTripClientHint() {
    const clientName = ($("tripClient")?.value || "").trim();
    const hintBox = $("tripClientLocationHint");
    const link = $("tripClientLocationLink");
    if (!hintBox || !link) return;
    if (!clientName) {
      hintBox.classList.add("hidden");
      return;
    }
    const allLocs = [...queuedLocalRecords("add_location"), ...(state.clientLocations || [])];
    const match = allLocs.find((loc) => String(loc.clientName || "").trim() === clientName && loc.mapsUrl);
    if (match) {
      if ($("tripPlace") && !$("tripPlace").value.trim() && match.place) {
        $("tripPlace").value = match.place;
      }
      link.href = match.mapsUrl;
      link.textContent = match.place ? `فتح موقع ${match.clientName} (${match.place})` : `فتح موقع ${match.clientName}`;
      hintBox.classList.remove("hidden");
    } else {
      hintBox.classList.add("hidden");
    }
  }

  function renderLocations() {
    const tbody = $("locationsBody");
    if (!tbody) return;
    const query = ($("locationSearchInput")?.value || "").trim().toLocaleLowerCase("ar-EG");
    const localLocs = queuedLocalRecords("add_location");
    const rows = [...localLocs, ...(state.clientLocations || [])].filter((loc) => {
      if (!query) return true;
      const text = `${loc.clientName || ""} ${loc.place || ""} ${loc.notes || ""} ${loc.createdByName || ""}`.toLocaleLowerCase("ar-EG");
      return text.includes(query);
    });

    tbody.innerHTML = "";
    rows.forEach((loc) => {
      const tr = document.createElement("tr");
      [
        ["العميل", loc.clientName || ""],
        ["المنطقة", loc.place || "—"],
        ["ملاحظات", loc.notes || "—"],
        ["أضيف بواسطة", loc.createdByName || ""]
      ].forEach(([label, val]) => {
        const td = document.createElement("td");
        td.setAttribute("data-label", label);
        td.textContent = val;
        tr.appendChild(td);
      });

      const mapCell = document.createElement("td");
      mapCell.setAttribute("data-label", "الموقع");
      const mapActions = document.createElement("div");
      mapActions.className = "review-actions";
      if (loc.mapsUrl && /^https?:\/\//i.test(loc.mapsUrl)) {
        const openLink = document.createElement("a");
        openLink.className = "btn btn-primary btn-sm";
        openLink.href = loc.mapsUrl;
        openLink.target = "_blank";
        openLink.rel = "noopener noreferrer";
        openLink.textContent = "📍 فتح الخريطة";
        mapActions.appendChild(openLink);

        const shareBtn = document.createElement("button");
        shareBtn.type = "button";
        shareBtn.className = "btn btn-secondary btn-sm";
        shareBtn.textContent = "مشاركة";
        shareBtn.setAttribute("aria-label", `مشاركة موقع ${loc.clientName || "العميل"}`);
        shareBtn.addEventListener("click", async () => {
          const title = `موقع العميل ${loc.clientName || ""}`.trim();
          const details = [
            title,
            loc.place ? `المنطقة: ${loc.place}` : "",
            loc.notes ? `ملاحظات الوصول: ${loc.notes}` : ""
          ].filter(Boolean).join("\n");
          if (!navigator.share) {
            showToast("قائمة مشاركة الهاتف غير متاحة. أعد بناء التطبيق بأحدث إصدار من FreeWebToApk.", "error", 7000);
            return;
          }
          try {
            await navigator.share({ title, text: details, url: loc.mapsUrl });
            showToast("تم فتح قائمة مشاركة الموقع.", "success");
          } catch (error) {
            if (error.name !== "AbortError") {
              showToast(`تعذر فتح قائمة المشاركة: ${error.message || "خطأ غير معروف"}`, "error", 7000);
            }
          }
        });
        mapActions.appendChild(shareBtn);

        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "btn btn-secondary btn-sm";
        copyBtn.textContent = "نسخ";
        copyBtn.addEventListener("click", async () => {
          try {
            await navigator.clipboard.writeText(loc.mapsUrl);
            showToast("تم نسخ رابط الموقع.", "success");
          } catch (_) {
            showToast("تعذر النسخ التلقائي؛ استخدم زر فتح الخريطة.", "warning");
          }
        });
        mapActions.appendChild(copyBtn);
      } else {
        mapActions.textContent = "لا يوجد رابط";
      }
      mapCell.appendChild(mapActions);
      tr.appendChild(mapCell);

      const actionCell = document.createElement("td");
      actionCell.setAttribute("data-label", "إجراء");
      if (loc.isLocalQueue) {
        const status = document.createElement("span");
        status.className = `review-status ${loc.queueItemStatus === "failed" ? "review-sync-failed" : "review-sync-pending"}`;
        status.textContent = loc.queueItemStatus === "failed" ? "تعذر الإرسال" : "بانتظار المزامنة";
        actionCell.appendChild(status);
        appendQueueControls(actionCell, queuedRecordFor("add_location", loc.id));
      } else if (isAdmin() || normalizePhone(loc.createdByPhone) === normalizePhone(state.user?.phone)) {
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "btn btn-danger btn-sm";
        delBtn.textContent = "حذف";
        delBtn.addEventListener("click", async () => {
          if (delBtn.dataset.actionPending === "true") return;
          if (!confirm(`هل تريد حذف موقع "${loc.clientName}"؟`)) return;
          await withButtonProgress(delBtn, "جاري الحذف...", () =>
            runMutation("delete_location", { id: loc.id }, "تم حذف موقع العميل بنجاح."));
        });
        actionCell.appendChild(delBtn);
      } else {
        actionCell.textContent = "محفوظ";
      }
      tr.appendChild(actionCell);
      tbody.appendChild(tr);
    });

    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="6">لا توجد مواقع محفوظة مطابقة للبحث.</td></tr>';
    }
    if ($("locationsSummary")) {
      $("locationsSummary").textContent = `إجمالي المواقع المحفوظة: ${state.clientLocations.length}${localLocs.length ? ` | بانتظار المزامنة: ${localLocs.length}` : ""}`;
    }
  }

  function renderRepSelect() {
    const select = $("tripRepSelect");
    const reps = isAdmin() ? state.accounts : [state.user];
    if (select && state.user) {
      select.innerHTML = reps.map((account) => `<option value="${escapeHtml(account.phone)}">${escapeHtml(account.name)}${account.role === "admin" ? " (مشرف)" : ""}</option>`).join("");
      select.disabled = !isAdmin();
    }
    const extraSelect = $("extraDayRepSelect");
    if (extraSelect && state.user) {
      extraSelect.innerHTML = reps.map((account) => `<option value="${escapeHtml(account.phone)}">${escapeHtml(account.name)}${account.role === "admin" ? " (مشرف)" : ""}</option>`).join("");
      extraSelect.disabled = !isAdmin();
    }
    const closeDaySelect = $("closeDayRepSelect");
    if (closeDaySelect && state.user) {
      const closeDayReps = isAdmin() ? state.accounts.filter((account) => account.role === "rep") : [state.user];
      closeDaySelect.innerHTML = closeDayReps
        .map((account) => `<option value="${escapeHtml(account.phone)}">${escapeHtml(account.name)}</option>`)
        .join("");
      closeDaySelect.disabled = !isAdmin();
      closeDaySelect.required = isAdmin();
    }
    const settlementSelect = $("settlementRepSelect");
    if (settlementSelect && state.user) {
      const settlementReps = isAdmin() ? state.accounts.filter((account) => account.role === "rep") : [state.user];
      settlementSelect.innerHTML = settlementReps
        .map((account) => `<option value="${escapeHtml(account.phone)}">${escapeHtml(account.name)}</option>`)
        .join("");
      settlementSelect.disabled = !isAdmin();
      applyRememberedCustodyBalance();
    }
    const dailySettlementSelect = $("dailySettlementRepSelect");
    if (dailySettlementSelect && state.user) {
      const settlementReps = isAdmin() ? state.accounts.filter((account) => account.role === "rep") : [state.user];
      dailySettlementSelect.innerHTML = settlementReps
        .map((account) => `<option value="${escapeHtml(account.phone)}">${escapeHtml(account.name)}</option>`)
        .join("");
      dailySettlementSelect.disabled = !isAdmin();
    }
    ["pounds", "cards"].forEach((type) => {
      const select = $(`${type}RepSelect`);
      if (!select || !state.user) return;
      const reps = isAdmin() ? state.accounts.filter((account) => account.role === "rep") : [state.user];
      select.innerHTML = reps.map((account) => `<option value="${escapeHtml(account.phone)}">${escapeHtml(account.name)}</option>`).join("");
      select.disabled = !isAdmin();
      select.addEventListener("change", () => applyRememberedCustodyBalance(type), { once: true });
    });
  }

  function renderReps() {
    const list = $("repsList");
    if (!list) return;
    list.innerHTML = "";
    state.accounts.forEach((account) => {
      const li = document.createElement("li");
      const info = document.createElement("div");
      info.className = "rep-row-info";
      if (account.avatar) {
        const img = document.createElement("img");
        img.src = account.avatar;
        img.alt = "";
        img.className = "rep-avatar-mini";
        info.appendChild(img);
      }
      const text = document.createElement("div");
      text.innerHTML = `<strong>${escapeHtml(account.name)}</strong><div class="hint">${escapeHtml(account.phone)} · ${account.role === "admin" ? "مشرف" : "مندوب"}${account.firstLogin ? " · يحتاج لإنشاء رقم سري" : ""}</div>`;
      info.appendChild(text);
      li.appendChild(info);
      if (isAdmin()) {
        const reset = document.createElement("button");
        reset.type = "button";
        reset.className = "btn btn-secondary";
        reset.textContent = "تصفير الرقم السري";
        const isPrimaryAdmin = account.phone === "01276341407";
        const currentIsPrimary = state.user?.phone === "01276341407";
        reset.disabled = (isPrimaryAdmin && !currentIsPrimary) || (account.role === "admin" && !currentIsPrimary);
        reset.title = reset.disabled ? "لا يمكن تصفير كلمة سر هذا الحساب بالصلاحيات الحالية" : "تصفير الرقم السري وإلزام تعيين رقم جديد";
        reset.addEventListener("click", async () => {
          if (reset.dataset.actionPending === "true") return;
          if (!confirm(`سيتم إلغاء كلمة سر ${account.name}. عند الدخول التالي سيتعين عليه تعيين كلمة سر جديدة. هل تريد المتابعة؟`)) return;
          await withButtonProgress(reset, "جاري إعادة ضبط كلمة السر...", () =>
            runMutation("reset_password", { phone: account.phone }, "تمت إعادة ضبط كلمة السر."));
        });
        li.appendChild(reset);
      }
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "btn btn-danger";
      remove.textContent = "حذف";
      const primaryAdmin = account.phone === "01276341407";
      const currentIsPrimary = state.user?.phone === "01276341407";
      remove.disabled = account.phone === state.user?.phone || primaryAdmin || (account.role === "admin" && !currentIsPrimary);
      remove.title = remove.disabled ? "لا يمكن حذف هذا الحساب بالصلاحيات الحالية" : "حذف الحساب";
      remove.addEventListener("click", async () => {
        if (remove.dataset.actionPending === "true") return;
        if (!confirm(`تأكيد حذف حساب ${account.name}؟`)) return;
        await withButtonProgress(remove, "جاري حذف الحساب...", () =>
          runMutation("delete_account", { phone: account.phone }, "تم حذف الحساب بنجاح."));
      });
      li.appendChild(remove);
      list.appendChild(li);
    });
  }

  function getVisibleTrips() {
    const from = isAdmin() ? ($("fromDate")?.value || "") : "";
    const to = isAdmin() ? ($("toDate")?.value || "") : "";
    const query = isAdmin() ? (($("tripSearchInput")?.value || "").trim().toLocaleLowerCase("ar-EG")) : "";
    const currentPhone = normalizePhone(state.user?.phone);
    const currentName = (state.user?.name || "").trim();

    const trips = currentPage === 1 ? [...state.trips, ...queuedLocalRecords("add_trip")] : state.trips;
    return trips.filter((trip) => {
      if (!isAdmin()) {
        const matchPhone = trip.repPhone && normalizePhone(trip.repPhone) === currentPhone;
        const matchOwner = trip.ownerPhone && normalizePhone(trip.ownerPhone) === currentPhone;
        const matchName = currentName && (trip.repName || "").trim() === currentName;
        if (!matchPhone && !matchOwner && !matchName) return false;
      }
      if (from && trip.date < from) return false;
      if (to && trip.date > to) return false;
      const text = `${trip.repName || ""} ${trip.place || ""} ${trip.client || ""}`.toLocaleLowerCase("ar-EG");
      return !query || text.includes(query);
    });
  }

  async function bulkReview(type, status, button) {
    if (!recordsSyncReady) return showToast("حدّث السجل أولًا.", "warning");
    if (!isAdmin()) return showToast("مراجعة السجلات متاحة للمشرف فقط.", "error");
    if (type !== "extra") return showToast("مراجعة بدل السفر ملغاة.", "error");
    const allIds = state.pendingExtraIds;
    const ids = allIds.filter((id) => !queuedReview(type, id));
    if (!ids.length) {
      if (state.pendingExtraCount > 0 && !allIds.length) {
        return showToast("حدّث نشر Code.gs في Apps Script لتفعيل المراجعة الجماعية.", "error", 7000);
      }
      return showToast("لا توجد سجلات معلّقة جديدة لإرسال القرار.", "warning");
    }
    if (ids.length > 5000) return showToast("الدفعة أكبر من الحد المسموح (5000 سجل). حدّث السجل ونفّذ المراجعة على دفعات أصغر.", "error", 7000);
    const noun = "يوم إضافي";
    const verb = status === "approved" ? "قبول" : "رفض";
    if (!confirm(`سيتم ${verb} ${ids.length} ${noun} معلّق دفعة واحدة. سيظل القرار معلّقًا حتى يؤكده Google Sheets. هل تريد المتابعة؟`)) return;
    await withButtonProgress(button, "جاري حفظ القرار...", () =>
      enqueueMutation("review_records", {type, ids, status}));
  }

  async function retryFailedReviews(type, button) {
    const failedIds = new Set(currentUserQueue()
      .filter((item) => item.action === "review_records" && item.payload.type === type && item.status === "failed")
      .map((item) => item.requestId));
    if (!failedIds.size) return;
    const nextQueue = mutationQueue.map((item) => failedIds.has(item.requestId) ? { ...item, status: "queued", error: "" } : item);
    if (!persistMutationQueue(nextQueue)) return;
    await withButtonProgress(button, "جاري إعادة إرسال القرارات...", () => syncMutationQueue());
  }

  function applyConfirmedReview(item, result) {
    if (item.action !== "review_records" || !Array.isArray(result.updatedIds) || !result.updatedIds.length) return;
    const updatedIds = new Set(result.updatedIds.map(String));
    const status = item.payload.status;
    if (item.payload.type !== "extra") return;
    state.extraDays = state.extraDays.map((record) => updatedIds.has(String(record.id)) ? { ...record, status } : record);
    state.pendingExtraIds = state.pendingExtraIds.filter((id) => !updatedIds.has(String(id)));
    state.pendingExtraCount = Math.max(0, state.pendingExtraCount - updatedIds.size);
    cacheState();
    renderAll();
  }

  function formatMoney(value) {
    return `${Number(value || 0).toFixed(2)} جنيه`;
  }

  function renderMonthlySummary() {
    const body = $("monthlySummaryBody");
    const foot = $("monthlySummaryFoot");
    if (!body || !foot) return;
    if (!isAdmin()) {
      body.innerHTML = "";
      foot.innerHTML = "";
      $("monthlySummaryCaption").textContent = "";
      return;
    }
    const month = $("summaryMonthInput")?.value || state.summaryMonth;
    const totals = new Map((state.monthlySummary || []).map((row) => [normalizePhone(row.repPhone), {
      repPhone: normalizePhone(row.repPhone),
      repName: row.repName || "",
      days: Number(row.days || 0),
      allowance: Number(row.allowance || 0)
    }]));
    const localTrips = queuedLocalRecords("add_trip").filter((trip) => !month || String(trip.date || "").slice(0, 7) === month);
    localTrips.forEach((trip) => {
      const phone = normalizePhone(trip.repPhone || trip.ownerPhone);
      const row = totals.get(phone) || { repPhone: phone, repName: trip.repName || "", days: 0, allowance: 0 };
      row.days += 1;
      row.allowance += Number(trip.allowance || 0);
      totals.set(phone, row);
    });
    const rows = [...totals.values()].sort((a, b) => a.repName.localeCompare(b.repName, "ar"));
    body.innerHTML = rows.length
      ? rows.map((row) => `<tr><td data-label="المندوب">${escapeHtml(row.repName)}</td><td data-label="عدد أيام الرحلات">${row.days}</td><td data-label="إجمالي بدل السفر">${escapeHtml(formatMoney(row.allowance))}</td></tr>`).join("")
      : '<tr><td colspan="3">لا توجد رحلات مسجلة لهذا الشهر.</td></tr>';
    const days = rows.reduce((sum, row) => sum + row.days, 0);
    const allowance = rows.reduce((sum, row) => sum + row.allowance, 0);
    foot.innerHTML = rows.length
      ? `<tr><th>الإجمالي</th><th>${days}</th><th>${escapeHtml(formatMoney(allowance))}</th></tr>`
      : "";
    if ($("monthlySummaryCaption")) {
      $("monthlySummaryCaption").textContent = `من أول يوم في ${month || "الشهر المحدد"} إلى آخر يوم فيه${localTrips.length ? ` · ${localTrips.length} رحلة بانتظار المزامنة` : ""}`;
    }
  }function renderTrips() {
    const tbody = $("recordsBody");
    if (!tbody) return;
    const rows = getVisibleTrips();
    const localTripCount = queuedLocalRecords("add_trip").length;
    const pages = Math.max(1, Math.ceil((state.tripCount + localTripCount) / CONFIG.pageSize));
    currentPage = Math.min(Math.max(1, currentPage), pages);
    tbody.innerHTML = "";
    rows.forEach((trip) => {
      const tr = document.createElement("tr");
      const formattedTs = formatTimestamp(trip.timestamp);
      const tripCells = [
        { label: "الطابع الزمني", value: formattedTs },
        { label: "التاريخ", value: trip.date || "" },
        { label: "المندوب", value: trip.repName || "" },
        { label: "المكان", value: trip.place || "" },
        { label: "العميل", value: trip.client || "" },
        { label: "بدل السفر", value: `${Number(trip.allowance || 0).toFixed(2)} ج.م` }
      ];
      tr.innerHTML = tripCells.map((cell) => `<td data-label="${cell.label}">${escapeHtml(cell.value)}</td>`).join("");
      const cell = document.createElement("td");
      cell.setAttribute("data-label", "إجراء");
      if (trip.isLocalQueue) {
        appendQueueControls(cell, queuedRecordFor("add_trip", trip.id));
      } else {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "btn btn-danger btn-sm";
        button.textContent = "حذف";
        button.disabled = !recordsSyncReady;
        button.addEventListener("click", async () => {
          if (button.dataset.actionPending === "true") return;
          if (!recordsSyncReady) return showToast("حدّث السجل أولًا.", "warning");
          if (confirm("حذف نهائي من Google Sheets. هل أنت متأكد؟")) {
            await withButtonProgress(button, "جاري حذف الرحلة...", () =>
              runMutation("delete_trip", { id: trip.id }, "تم حذف الرحلة بنجاح."));
          }
        });
        cell.appendChild(button);
      }
      tr.appendChild(cell);
      tbody.appendChild(tr);
    });
    const localAllowance = queuedLocalRecords("add_trip").reduce((sum, trip) => sum + Number(trip.allowance || 0), 0);
    $("recordsSummary").textContent = `إجمالي الرحلات: ${state.tripCount} | إجمالي بدل السفر: ${formatMoney(state.tripAllowanceTotal + localAllowance)}${localTripCount ? ` | بانتظار المزامنة: ${localTripCount}` : ""}`;
    $("tripsPageInfo").textContent = `صفحة ${currentPage} من ${pages}`;
    $("prevTripsPageBtn").disabled = currentPage <= 1;
    $("nextTripsPageBtn").disabled = currentPage >= pages;
    $("tripsPaginationBar").classList.toggle("hidden", pages <= 1);
  }

  function renderSettlements() {
    const body = $("settlementsBody");
    if (!body) return;
    const savedRows = (state.settlements || []).map((item) => ({ ...item, localQueueItem: null }));
    const queuedRows = currentUserQueue()
      .filter((item) => item.action === "add_settlement" && item.payload?.isCustody !== true && (item.status === "queued" || item.status === "failed"))
      .map((item) => {
        const payload = item.payload || {};
        const repPhone = normalizePhone(payload.repPhone || item.userPhone);
        const account = state.accounts.find((entry) => normalizePhone(entry.phone) === repPhone);
        const receivedToday = Number(payload.receivedToday || 0);
        const priorBalance = Number(payload.priorBalance || 0);
        const expenses = Array.isArray(payload.expenses) ? payload.expenses : [];
        const totalCash = receivedToday + priorBalance;
        const spent = expenses.reduce((sum, expense) => sum + Number(expense.amount || 0) + Number(expense.gratuity || 0), 0);
        return {
          id: item.localRecordId,
          date: payload.date,
          repName: account?.name || (repPhone === normalizePhone(state.user?.phone) ? state.user?.name : ""),
          totalCash,
          spent,
          remaining: totalCash - spent,
          localQueueItem: item
        };
      });
    const rows = [...queuedRows, ...savedRows].sort((a, b) =>
      String(b.date || "").localeCompare(String(a.date || "")) ||
      String(b.createdAt || "").localeCompare(String(a.createdAt || ""))
    );
    body.innerHTML = "";
    rows.forEach((settlement) => {
      const tr = document.createElement("tr");
      const values = [
        ["التاريخ", settlement.date || ""],
        ["المندوب", settlement.repName || ""],
        ["إجمالي المبلغ", formatMoney(settlement.totalCash)],
        ["المصروف", formatMoney(settlement.spent)],
        ["المتبقي", formatMoney(settlement.remaining)]
      ];
      tr.innerHTML = values.map(([label, value]) => `<td data-label="${label}">${escapeHtml(value)}</td>`).join("");
      const statusCell = document.createElement("td");
      statusCell.setAttribute("data-label", "الحالة");
      if (settlement.localQueueItem) {
        const status = document.createElement("span");
        status.className = `review-status ${settlement.localQueueItem.status === "failed" ? "review-sync-failed" : "review-sync-pending"}`;
        status.textContent = settlement.localQueueItem.status === "failed" ? "تعذرت المزامنة" : "بانتظار المزامنة";
        statusCell.appendChild(status);
        appendQueueControls(statusCell, settlement.localQueueItem);
      } else {
        statusCell.textContent = "محفوظة في Google Sheets";
      }
      tr.appendChild(statusCell);
      body.appendChild(tr);
    });
    if (!rows.length) body.innerHTML = '<tr><td colspan="6">لا توجد تسويات مسجلة بعد.</td></tr>';
    const pendingCount = queuedRows.length;
    $("settlementsSummary").textContent = `آخر 10 تسويات محفوظة في Google Sheets${pendingCount ? ` · ${pendingCount} بانتظار المزامنة` : ""}`;
  }

  function addSettlementExpenseRow(name = "", amount = "", gratuity = "", type = "other", containerId = "dailySettlementExpenses") {
    const container = $(containerId);
    if (!container) return;
    const row = document.createElement("div");
    row.className = `settlement-expense-row settlement-${type}`;
    row.dataset.expenseType = type;
    const typeLabel = type === "pounds" ? "بسكول" : type === "cards" ? "كارتات" : "مصروف آخر";
    row.innerHTML = `
      <label>النوع<strong class="custody-type-label">${typeLabel}</strong></label>
      <label>البيان<input type="text" data-expense-name maxlength="150" value="${escapeHtml(name)}" placeholder="${type === "cards" ? "اسم العميل أو الفئة" : "اسم المصروف"}"></label>
      <label>المبلغ (جنيه)<input type="number" data-expense-amount min="0" step="0.01" value="${escapeHtml(amount)}" inputmode="decimal" placeholder="0.00"></label>
      <label>الإكرامية (جنيه)<input type="number" data-expense-gratuity min="0" step="0.01" value="${escapeHtml(gratuity)}" inputmode="decimal" placeholder="0.00"></label>
      <label class="custody-proof-label">صورة إثبات (يمكن أكثر من صورة)<input type="file" accept="image/*" multiple data-expense-proofs></label>
      <button class="btn btn-danger btn-sm" type="button" data-remove-expense aria-label="حذف البند">حذف البند</button>
    `;
    row.querySelector("[data-expense-proofs]").addEventListener("change", async (event) => {
      try {
        const proofImages = [];
        for (const file of Array.from(event.target.files || [])) {
          const proof = await readProofImage(file);
          proofImages.push({ name: proof.name, dataUrl: proof.dataUrl, type: proof.type });
        }
        row.dataset.proofImages = JSON.stringify(proofImages);
        showToast("تم تجهيز صور الإثبات.", "success");
      } catch (error) {
        showToast(error.message || "تعذر تجهيز صور الإثبات.", "error", 7000);
      }
    });
    row.querySelector("[data-remove-expense]").addEventListener("click", () => {
      row.remove();
      updateDailySettlementTotals();
    });
    container.appendChild(row);
  }

  function updateSettlementTotals() {
    const prior = Number($("settlementPriorBalance")?.value || 0);
    const receivedToday = Number($("settlementReceivedToday")?.value || 0);
    const pounds = [...document.querySelectorAll("#settlementPoundsItems .custody-item-row")].reduce((sum, row) => {
      const amount = Number(row.querySelector("[data-custody-amount]")?.value || 0);
      return sum + (Number.isFinite(amount) && amount >= 0 ? amount : 0);
    }, 0);
    const cards = [...document.querySelectorAll("#settlementCardsItems .custody-item-row")].reduce((sum, row) => {
      const amount = Number(row.querySelector("[data-custody-amount]")?.value || 0);
      return sum + (Number.isFinite(amount) && amount >= 0 ? amount : 0);
    }, 0);
    const cashAvailable = prior + receivedToday;
    const remaining = cashAvailable - pounds - cards;
    $("custodyPriorTotal").textContent = formatMoney(prior);
    $("custodyCashAvailable").textContent = formatMoney(cashAvailable);
    $("custodyPoundsTotal").textContent = formatMoney(pounds);
    $("custodyCardsTotal").textContent = formatMoney(cards);
    $("custodyRemaining").textContent = formatMoney(remaining);
    $("custodyRemaining").classList.toggle("negative", remaining < 0);
  }

  function addCombinedCustodyRow(containerId, type, name = "", amount = "") {
    const container = $(containerId);
    if (!container) return;
    const row = document.createElement("div");
    row.className = "custody-item-row";
    row.dataset.custodyType = type;
    row.innerHTML = `
      <label>${type === "pounds" ? "بسكول - اسم العميل" : "كارتات - اسم العميل"}<input type="text" data-custody-name maxlength="150" value="${escapeHtml(name)}" placeholder="${type === "pounds" ? "مثال: محمد سعيد" : "اسم العميل"}"></label>
      <label>المبلغ (جنيه)<input type="number" data-custody-amount min="0" step="0.01" value="${escapeHtml(amount)}" inputmode="decimal" placeholder="0.00"></label>
      <label>صور الإثبات (يمكن أكثر من صورة)<input type="file" accept="image/*" multiple data-custody-proofs></label>
      <button class="btn btn-danger btn-sm" type="button" data-remove-custody>حذف البند</button>
    `;
    row.querySelector("[data-remove-custody]").addEventListener("click", () => {
      row.remove();
      updateSettlementTotals();
    });
    row.querySelector("[data-custody-proofs]").addEventListener("change", async (event) => {
      try {
        const proofImages = [];
        for (const file of Array.from(event.target.files || [])) {
          const proof = await readProofImage(file);
          proofImages.push({ name: proof.name, dataUrl: proof.dataUrl, type: proof.type });
        }
        row.dataset.proofImages = JSON.stringify(proofImages);
        showToast("تم تجهيز صور الإثبات.", "success");
      } catch (error) {
        showToast(error.message || "تعذر تجهيز صور الإثبات.", "error", 7000);
      }
    });
    container.appendChild(row);
  }

  function collectSettlementForm() {
    const date = $("settlementDate").value;
    const repPhone = isAdmin() ? $("settlementRepSelect").value : state.user?.phone;
    const priorBalance = Number($("settlementPriorBalance").value || 0);
    const receivedToday = Number($("settlementReceivedToday").value || 0);
    if (!date) throw new Error("اختر تاريخ التسوية.");
    if (!repPhone) throw new Error("اختر المندوب.");
    if (!Number.isFinite(priorBalance) || priorBalance < 0) {
      throw new Error("أدخل العهده السابقه بمبلغ صحيح غير سالب.");
    }
    if (!Number.isFinite(receivedToday) || receivedToday < 0) {
      throw new Error("أدخل المبلغ المضاف للعهدة بشكل صحيح.");
    }
    const expenses = [];
    for (const containerId of ["settlementPoundsItems", "settlementCardsItems"]) {
      for (const row of $(containerId).querySelectorAll(".custody-item-row")) {
        const name = row.querySelector("[data-custody-name]").value.trim();
        const amountText = row.querySelector("[data-custody-amount]").value.trim();
        if (!name && !amountText) continue;
        const amount = Number(amountText);
        if (!name || !amountText || !Number.isFinite(amount) || amount < 0) {
          throw new Error("أكمل اسم العميل والمبلغ في كل بند.");
        }
        let proofImages = [];
        try { proofImages = JSON.parse(row.dataset.proofImages || "[]"); } catch (error) { proofImages = []; }
        expenses.push({
          name,
          amount,
          gratuity: 0,
          type: row.dataset.custodyType,
          proofImages
        });
      }
    }
    if (expenses.length > 100) throw new Error("لا يمكن إضافة أكثر من 100 بند في التسوية.");
    const account = state.accounts.find((item) => normalizePhone(item.phone) === normalizePhone(repPhone));
    const repName = account?.name || state.user?.name || "";
    const spent = expenses.reduce((sum, item) => sum + item.amount, 0);
    if (spent > priorBalance + receivedToday) throw new Error("المبلغ المتاح لا يكفي لتغطية بنود البسكول والكارتات.");
    if (!expenses.length && receivedToday === 0) throw new Error("أضف مبلغًا للعهدة أو بند بسكول أو كارتات قبل المشاركة.");
    return { date, repPhone, repName, receivedToday, priorBalance, expenses, isCustody: true };
  }

  async function shareCombinedCustody() {
    if (!state.user) return openLogin();
    const settlement = collectSettlementForm();
    const pounds = settlement.expenses.filter((item) => item.type === "pounds");
    const cards = settlement.expenses.filter((item) => item.type === "cards");
    const spent = settlement.expenses.reduce((sum, item) => sum + item.amount, 0);
    const remaining = settlement.priorBalance + settlement.receivedToday - spent;

    const lines = [
      `التاريخ: ${settlement.date}`,
      `الرصيد السابق: ${formatMoney(settlement.priorBalance)}`,
      `العهدة المضافة: ${formatMoney(settlement.receivedToday)}`
    ];
    pounds.forEach((item) => lines.push(`بسكول - ${item.name}: ${formatMoney(item.amount)}`));
    cards.forEach((item) => lines.push(`كارتات - ${item.name}: ${formatMoney(item.amount)}`));
    lines.push(`باقي: ${formatMoney(remaining)}`);
    const text = lines.join("\n");

    if (!enqueueMutation("add_settlement", settlement)) return;
    state.custodyBalances = { ...(state.custodyBalances || {}), [normalizePhone(settlement.repPhone)]: remaining };
    writeCustodyBalance(settlement.repPhone, remaining);
    $("settlementPriorBalance").value = remaining.toFixed(2);
    $("settlementReceivedToday").value = "0";
    $("settlementNewCashInput").value = "";
    $("settlementPoundsItems").innerHTML = "";
    $("settlementCardsItems").innerHTML = "";
    addCombinedCustodyRow("settlementPoundsItems", "pounds");
    addCombinedCustodyRow("settlementCardsItems", "cards");
    updateSettlementTotals();
    renderSettlements();

    const files = [];
    for (const item of settlement.expenses) {
      for (const image of item.proofImages || []) {
        const blob = await (await fetch(image.dataUrl)).blob();
        files.push(new File([blob], image.name || "اثبات.jpg", { type: blob.type || "image/jpeg" }));
      }
    }

    if (navigator.share) {
      try {
        if (files.length && navigator.canShare?.({ files })) {
          await navigator.share({ text, files });
        } else {
          await navigator.share({ text });
        }
      } catch (error) {
        if (error?.name !== "AbortError") throw error;
      }
    }
    if (!navigator.share && navigator.clipboard) await navigator.clipboard.writeText(text);
    showToast("تم تسجيل العهدة وحفظ الرصيد المتبقي. الصور تُشارك ولا تُحفظ في سجل العهدة.", "success", 6000);
  }

  function updateDailySettlementTotals() {
    const prior = Number($("dailySettlementPriorBalance")?.value || 0);
    const receivedToday = Number($("dailySettlementReceivedToday")?.value || 0);
    const spent = [...document.querySelectorAll("#dailySettlementExpenses .settlement-expense-row")].reduce((sum, row) => {
      const amount = Number(row.querySelector("[data-expense-amount]")?.value || 0);
      const gratuity = Number(row.querySelector("[data-expense-gratuity]")?.value || 0);
      return sum + (Number.isFinite(amount) && amount >= 0 ? amount : 0) +
        (Number.isFinite(gratuity) && gratuity >= 0 ? gratuity : 0);
    }, 0);
    const available = prior + receivedToday;
    $("dailySettlementAvailable").textContent = formatMoney(available);
    $("dailySettlementSpent").textContent = formatMoney(spent);
    $("dailySettlementRemaining").textContent = formatMoney(available - spent);
    $("dailySettlementRemaining").classList.toggle("negative", spent > available);
  }

  function collectDailySettlementForm() {
    const date = $("dailySettlementDate").value;
    const repPhone = isAdmin() ? $("dailySettlementRepSelect").value : state.user?.phone;
    const priorBalance = Number($("dailySettlementPriorBalance").value || 0);
    const receivedToday = Number($("dailySettlementReceivedToday").value || 0);
    if (!date || !repPhone) throw new Error("اختر التاريخ والمندوب.");
    if (![priorBalance, receivedToday].every((amount) => Number.isFinite(amount) && amount >= 0)) {
      throw new Error("راجع الرصيد السابق والمبلغ المستلم.");
    }
    const expenses = [];
    for (const row of $("dailySettlementExpenses").querySelectorAll(".settlement-expense-row")) {
      const name = row.querySelector("[data-expense-name]").value.trim();
      const amountText = row.querySelector("[data-expense-amount]").value.trim();
      const gratuityText = row.querySelector("[data-expense-gratuity]").value.trim();
      if (!name && !amountText && !gratuityText) continue;
      const amount = Number(amountText);
      const gratuity = Number(gratuityText || 0);
      if (!name || !amountText || !Number.isFinite(amount) || amount < 0 || !Number.isFinite(gratuity) || gratuity < 0) {
        throw new Error("أكمل بيان المصروف والمبلغ والإكرامية بشكل صحيح.");
      }
      let proofImages = [];
      try { proofImages = JSON.parse(row.dataset.proofImages || "[]"); } catch (error) { proofImages = []; }
      expenses.push({ name, amount, gratuity, type: "other", proofImages });
    }
    if (!expenses.length) throw new Error("أضف مصروفًا واحدًا على الأقل.");
    const account = state.accounts.find((item) => normalizePhone(item.phone) === normalizePhone(repPhone));
    const repName = account?.name || state.user?.name || "";
    return { date, repPhone, repName, priorBalance, receivedToday, expenses };
  }

  async function shareDailySettlement() {
    const settlement = collectDailySettlementForm();
    const available = settlement.priorBalance + settlement.receivedToday;
    const spent = settlement.expenses.reduce((sum, item) => sum + item.amount + item.gratuity, 0);
    const lines = [
      `تسوية العهدة - ${settlement.date}`,
      `الرصيد السابق: ${formatMoney(settlement.priorBalance)}`,
      `المبلغ المستلم: ${formatMoney(settlement.receivedToday)}`,
      ...settlement.expenses.map((item) => `${item.name}: ${formatMoney(item.amount)}${item.gratuity ? ` · إكرامية ${formatMoney(item.gratuity)}` : ""}`),
      `إجمالي المتاح: ${formatMoney(available)}`,
      `المصروف: ${formatMoney(spent)}`,
      `المتبقي: ${formatMoney(available - spent)}`,
      `المندوب: ${settlement.repName}`
    ];
    const files = [];
    for (const item of settlement.expenses) {
      for (const image of item.proofImages || []) {
        const blob = await (await fetch(image.dataUrl)).blob();
        files.push(new File([blob], image.name || "اثبات.jpg", { type: blob.type || "image/jpeg" }));
      }
    }
    const text = lines.join("\n");
    if (navigator.share) {
      try {
        if (files.length && navigator.canShare?.({ files })) await navigator.share({ text, files });
        else await navigator.share({ text });
      } catch (error) {
        if (error?.name !== "AbortError") throw error;
      }
    } else if (navigator.clipboard) {
      await navigator.clipboard.writeText(text);
    }
  }

  async function shareSettlementImage() {
    const settlement = collectSettlementForm();
    const totalCash = settlement.receivedToday + settlement.priorBalance;
    const spent = settlement.expenses.reduce((sum, expense) => sum + expense.amount + expense.gratuity, 0);
    const remaining = totalCash - spent;

    const sheetLines = [];
    settlement.expenses.forEach((expense) => {
      sheetLines.push({ label: expense.name, value: formatMoney(expense.amount), highlight: false });
      if (expense.gratuity > 0) {
        sheetLines.push({ label: `إكرامية ${expense.name}`, value: formatMoney(expense.gratuity), highlight: false });
      }
    });

    const totalRows = Math.max(20, sheetLines.length);
    const width = 900;
    const left = 40;
    const right = width - 40;
    const tableWidth = right - left;
    const numColWidth = 64;
    const amtColWidth = 220;
    const numDivider = right - numColWidth;
    const amtDivider = left + amtColWidth;
    const descMaxWidth = numDivider - amtDivider - 28;

    const topSectionHeight = 160;
    const headerRowHeight = 46;
    const dataRowHeight = 36;
    const summaryRowHeight = 42;
    const summaryGap = 14;
    const summaryCount = 5;
    const height = topSectionHeight + headerRowHeight + (totalRows * dataRowHeight) + summaryGap + (summaryCount * summaryRowHeight) + 54;

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("تعذر تجهيز صورة التسوية.");

    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
    context.direction = "rtl";

    context.textAlign = "center";
    context.fillStyle = "#e11d21";
    context.font = "900 38px 'Segoe UI', Tahoma, sans-serif";
    context.fillText("TAGADDOD", width / 2, 46);

    const dateBoxTop = 62;
    const dateBoxHeight = 44;
    context.strokeStyle = "#111827";
    context.lineWidth = 2.5;
    context.strokeRect(left, dateBoxTop, tableWidth, dateBoxHeight);
    context.textAlign = "right";
    context.fillStyle = "#111827";
    context.font = "800 22px 'Segoe UI', Tahoma, sans-serif";
    context.fillText(`بيان مصروفات يوم ${settlement.date}`, right - 18, dateBoxTop + 30, tableWidth - 36);

    const repBoxTop = dateBoxTop + dateBoxHeight;
    const repBoxHeight = 44;
    context.strokeRect(left, repBoxTop, tableWidth, repBoxHeight);
    context.textAlign = "center";
    context.font = "800 22px 'Segoe UI', Tahoma, sans-serif";
    context.fillText(`اسم المندوب : ${settlement.repName}`, width / 2, repBoxTop + 30, tableWidth - 36);

    let y = repBoxTop + repBoxHeight;

    context.fillStyle = "#d1d5db";
    context.fillRect(left, y, tableWidth, headerRowHeight);
    context.strokeStyle = "#111827";
    context.lineWidth = 2.5;
    context.strokeRect(left, y, tableWidth, headerRowHeight);

    context.lineWidth = 1.8;
    context.beginPath();
    context.moveTo(numDivider, y);
    context.lineTo(numDivider, y + headerRowHeight);
    context.moveTo(amtDivider, y);
    context.lineTo(amtDivider, y + headerRowHeight);
    context.stroke();

    context.fillStyle = "#111827";
    context.font = "800 21px 'Segoe UI', Tahoma, sans-serif";
    context.textAlign = "center";
    context.fillText("م", numDivider + (numColWidth / 2), y + 30);
    context.fillText("بيان", amtDivider + (descMaxWidth + 28) / 2, y + 30);
    context.fillText("المبلغ", left + (amtColWidth / 2), y + 30);

    y += headerRowHeight;

    for (let i = 0; i < totalRows; i += 1) {
      const line = sheetLines[i] || null;
      const isFilled = Boolean(line);

      context.fillStyle = isFilled ? "#b7e4c7" : "#ffffff";
      context.fillRect(left, y, tableWidth, dataRowHeight);

      context.strokeStyle = "#111827";
      context.lineWidth = 1.5;
      context.strokeRect(left, y, tableWidth, dataRowHeight);

      context.beginPath();
      context.moveTo(numDivider, y);
      context.lineTo(numDivider, y + dataRowHeight);
      context.moveTo(amtDivider, y);
      context.lineTo(amtDivider, y + dataRowHeight);
      context.stroke();

      context.fillStyle = "#111827";
      context.font = "700 18px 'Segoe UI', Tahoma, sans-serif";
      context.textAlign = "center";
      context.fillText(String(i + 1), numDivider + (numColWidth / 2), y + 25);

      if (line) {
        context.textAlign = "center";
        context.font = "italic 700 19px 'Segoe UI', Tahoma, sans-serif";
        context.fillText(line.label, amtDivider + (descMaxWidth + 28) / 2, y + 25, descMaxWidth);

        context.textAlign = "center";
        context.font = "700 18px 'Segoe UI', Tahoma, sans-serif";
        context.fillText(line.value, left + (amtColWidth / 2), y + 25, amtColWidth - 16);
      }

      y += dataRowHeight;
    }

    y += summaryGap;

    const summaryRows = [
      { label: "المبلغ المستلم اليوم", value: formatMoney(settlement.receivedToday) },
      { label: "المبلغ المتبقي من رحلات سابقة", value: formatMoney(settlement.priorBalance) },
      { label: "إجمالي رصيد العهدة", value: formatMoney(totalCash) },
      { label: "اجمالي المصروفات", value: formatMoney(spent) },
      { label: "الرصيد المتبقي", value: formatMoney(remaining) }
    ];

    summaryRows.forEach((row) => {
      context.fillStyle = "#ffffff";
      context.fillRect(left, y, tableWidth, summaryRowHeight);

      context.strokeStyle = "#111827";
      context.lineWidth = 2;
      context.strokeRect(left, y, tableWidth, summaryRowHeight);

      context.beginPath();
      context.moveTo(amtDivider, y);
      context.lineTo(amtDivider, y + summaryRowHeight);
      context.stroke();

      context.fillStyle = "#111827";
      context.font = "800 20px 'Segoe UI', Tahoma, sans-serif";
      context.textAlign = "center";
      context.fillText(row.label, amtDivider + (right - amtDivider) / 2, y + 28, (right - amtDivider) - 24);
      context.fillText(row.value, left + (amtColWidth / 2), y + 28, amtColWidth - 16);

      y += summaryRowHeight;
    });

    context.direction = "ltr";
    context.textAlign = "center";
    context.fillStyle = "#6b7280";
    context.font = "700 16px 'Segoe UI', Tahoma, sans-serif";
    context.fillText("Structured by ALI M. RAGAB  •  TAGADDOD", width / 2, height - 18);

    const dataUrl = canvas.toDataURL("image/png");
    const blob = await new Promise((resolve, reject) => canvas.toBlob((result) =>
      result ? resolve(result) : reject(new Error("تعذر إنشاء ملف صورة للتسوية.")), "image/png"));
    const file = new File([blob], `تسوية_العهدة_${settlement.date}.png`, { type: "image/png" });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: "تسوية العهدة" });
        showToast("تمت مشاركة صورة التسوية.", "success");
        return;
      } catch (error) {
        if (error.name === "AbortError") return;
        throw error;
      }
    }
    const link = document.createElement("a");
    link.href = dataUrl;
    link.download = file.name;
    link.click();
    showToast("تم حفظ صورة التسوية على الجهاز.", "success");
  }

  function renderAll() {
    renderHeader();
    renderNotificationBadges();
    renderSmartAlerts();
    renderCloseDayRecords();
    renderCloseDayReport();
    renderPerformanceCharts();
    renderRepSelect();
    renderReps();
    renderDatalists();
    syncTripClientHint();
    renderLocations();
    window.refreshLabClientLocationAction?.();
    renderMonthlySummary();
    renderAdminKpis();
    renderCustodyRecords("pounds");
    renderCustodyRecords("cards");
    renderTrips();
    renderExtraDays();
    renderSettlements();
    if ($("tripAllowance")) {
      $("tripAllowance").value = Number(state.allowance).toFixed(2);
      $("tripAllowance").readOnly = true;
      $("tripAllowance").setAttribute("aria-readonly", "true");
    }
    if ($("defaultAllowanceInput")) $("defaultAllowanceInput").value = Number(state.allowance).toFixed(2);
  }

  function syncAuthFields() {
    const phone = normalizePhone($("loginPhoneInput")?.value);
    if (phone !== lastLoginPhone) {
      firstLoginMode = false;
      lastLoginPhone = phone;
      $("setupPasswordInput").value = "";
      $("confirmPasswordInput").value = "";
    }
    const account = state.accounts.find((item) => normalizePhone(item.phone) === phone);
    const accountNeedsSetup = Boolean(account && account.firstLogin);
    $("existingPasswordBox")?.classList.toggle("hidden", firstLoginMode);
    $("firstTimeSetupBox")?.classList.toggle("hidden", !firstLoginMode);
    $("authTitle").textContent = firstLoginMode ? "إنشاء الرقم السري" : accountNeedsSetup ? "تفعيل الحساب لأول مرة" : "تسجيل الدخول";
    $("authHint").textContent = firstLoginMode
      ? "أنشئ رقمًا سريًا من أرقام فقط، 4 أرقام على الأقل."
      : accountNeedsSetup
        ? "اكتب أي رقم سري للمتابعة، وبعدها أنشئ رقمك السري الخاص."
        : "أدخل رقم التليفون والرقم السري المسجل.";
    $("loginPasswordInput").placeholder = accountNeedsSetup && !firstLoginMode ? "اكتب أي رقم للمتابعة" : "الرقم السري";
    $("phoneAuthBtn").textContent = loginBusy
      ? "جاري تسجيل الدخول..."
      : firstLoginMode
        ? "حفظ الرقم السري والدخول"
        : accountNeedsSetup
          ? "متابعة"
          : "تسجيل الدخول";
  }

  function setLoginLoading(isLoading) {
    const section = $("authSection");
    const loginButton = $("phoneAuthBtn");
    section?.classList.toggle("login-in-progress", isLoading);
    section?.setAttribute("aria-busy", String(isLoading));
    $("loginProgressMessage")?.classList.toggle("hidden", !isLoading);
    loginButton?.classList.toggle("login-loading", isLoading);
    section?.querySelectorAll("input, button, select").forEach((control) => {
      if (isLoading) {
        control.dataset.loginPreviousDisabled = String(control.disabled);
        control.disabled = true;
      } else if (control.dataset.loginPreviousDisabled != null) {
        control.disabled = control.dataset.loginPreviousDisabled === "true";
        delete control.dataset.loginPreviousDisabled;
      }
    });
  }

  async function login() {
    if (loginBusy) return;
    if (!navigator.onLine) {
      showToast("النت فاصل. افتح النت الأول وبعد كده سجل الدخول.", "error", 6000);
      return;
    }
    const phone = normalizePhone($("loginPhoneInput").value);
    const password = $("loginPasswordInput").value;
    const newPassword = $("setupPasswordInput").value;
    const confirmPassword = $("confirmPasswordInput").value;
    if (phone.length < 10) return alert("من فضلك أدخل رقم تليفون صحيح.");
    if (!firstLoginMode && !password) return showToast("اكتب أي رقم سري للمتابعة.", "warning");
    if (firstLoginMode && (!/^[0-9]{4,}$/.test(newPassword) || newPassword !== confirmPassword)) {
      return showToast("الرقم السري يجب أن يتكون من 4 أرقام على الأقل، ويجب أن يتطابق مع التأكيد.", "warning", 6000);
    }
    loginBusy = true;
    const finishProgress = beginActionProgress("جاري تسجيل الدخول...");
    setLoginLoading(true);
    try {
      const result = await apiPost("login", { phone, password: firstLoginMode ? "" : password, newPassword: firstLoginMode ? newPassword : "" });
      localStorage.setItem(CONFIG.sessionKey, result.sessionToken);
      $("loginPasswordInput").value = "";
      $("setupPasswordInput").value = "";
      $("confirmPasswordInput").value = "";
      const loaded = await pullState(false);
      if (!loaded) throw new Error(`تم تسجيل الدخول، لكن تعذر تحميل بيانات الحساب: ${lastStateError || "خطأ غير معروف من الخادم."}`);
      setView("app");
      switchTab("homeTab");
      setStatus("تم تسجيل الدخول ومزامنة البيانات.", "success");
      await syncMutationQueue();
    } catch (error) {
      if (error.code === "FIRST_LOGIN") {
        firstLoginMode = true;
        $("loginPasswordInput").value = "";
        syncAuthFields();
        showToast("أول دخول للحساب. أنشئ رقمًا سريًا من 4 أرقام على الأقل.", "warning", 6500);
      } else if (error.code === "PASSWORD_REQUIRED") {
        firstLoginMode = false;
        syncAuthFields();
        showToast(error.message, "error", 6000);
      } else {
        showToast(error.message, "error", 6000);
      }
    } finally {
      finishProgress();
      loginBusy = false;
      setLoginLoading(false);
      syncAuthFields();
    }
  }

  function openLogin() {
    setView("auth");
    syncAuthFields();
  }

  async function readCompressedAvatar(file) {
    if (!file) return "";
    if (!file.type.startsWith("image/")) throw new Error("الملف المختار ليس صورة.");
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    const image = new Image();
    image.src = dataUrl;
    await image.decode();
    const scale = Math.min(1, 180 / Math.max(image.width, image.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.55);
  }

  async function saveProfile() {
    if (!navigator.onLine) return showToast("النت فاصل. افتح النت الأول وبعد كده احفظ التعديلات.", "error", 6000);
    try {
      const payload = {
        phone: normalizePhone($("updatePhoneInput").value),
        currentPassword: $("currentPassInput").value,
        newPassword: $("updatedPassInput").value,
        avatar: await readCompressedAvatar($("updateAvatarInput").files?.[0])
      };
      if (!payload.phone && !payload.newPassword && !payload.avatar) return showToast("أدخل تعديلًا واحدًا على الأقل.", "warning");
      if (payload.newPassword && payload.newPassword.length < 4) return showToast("كلمة السر الجديدة يجب أن تكون 4 خانات على الأقل.", "warning");
      const ok = await runMutation("update_profile", payload, "تم تحديث بيانات الحساب بنجاح.");
      if (ok) {
        ["updatePhoneInput", "currentPassInput", "updatedPassInput", "updateAvatarInput"].forEach((id) => { $(id).value = ""; });
        setView("app");
      }
    } catch (error) {
      showToast(error.message || "تعذر تجهيز التعديلات.", "error", 6000);
    }
  }

  function getVisibleExtraDays() {
    const from = isAdmin() ? ($("extraFromDate")?.value || "") : "";
    const to = isAdmin() ? ($("extraToDate")?.value || "") : "";
    const query = isAdmin() ? (($("extraSearchInput")?.value || "").trim().toLocaleLowerCase("ar-EG")) : "";
    const items = extraCurrentPage === 1 ? [...state.extraDays, ...queuedLocalRecords("add_extra_day")] : state.extraDays;
    return items.filter((item) => {
      if (!isAdmin() && normalizePhone(item.ownerPhone) !== normalizePhone(state.user?.phone)) return false;
      if (from && item.date < from) return false;
      if (to && item.date > to) return false;
      const text = `${item.repName || ""} ${item.reason || ""}`.toLocaleLowerCase("ar-EG");
      return !query || text.includes(query);
    });
  }

  function renderExtraDays() {
    const tbody = $("extraRecordsBody");
    if (!tbody) return;
    tbody.innerHTML = "";
    const visibleItems = getVisibleExtraDays();
    visibleItems.forEach((item) => {
      const tr = document.createElement("tr");
      [["الطابع الزمني",formatTimestamp(item.timestamp)],["التاريخ",item.date||""],["المندوب",item.repName||""],["السبب / الملاحظات",item.reason||""]].forEach((cell) => {
        const td = document.createElement("td");
        td.setAttribute("data-label",cell[0]);
        td.textContent = cell[1];
        tr.appendChild(td);
      });
      const proofCell = document.createElement("td");
      proofCell.setAttribute("data-label","صورة الإثبات");
      if (item.isLocalQueue && item.proofData) {
        proofCell.textContent = "مرفق محفوظ على الجهاز";
      } else if (item.proofUrl) {
        const link = document.createElement("a");
        link.className = "proof-link";
        link.href = item.proofUrl;
        link.target = "_blank";
        link.textContent = "عرض الصورة";
        proofCell.appendChild(link);
      } else {
        proofCell.textContent = "لا توجد صورة";
      }
      tr.appendChild(proofCell);
      const statusCell = document.createElement("td");
      statusCell.setAttribute("data-label","الحالة");
      statusCell.className = "extra-status-cell";
      const reviewQueueItem = !item.isLocalQueue ? queuedReview("extra", item.id) : null;
      const itemStatus = displayedReviewStatus("extra", item);
      if (isAdmin() || itemStatus === "approved" || itemStatus === "rejected") {
        statusCell.appendChild(createReviewStatus(itemStatus));
        if (reviewQueueItem) appendQueueControls(statusCell, reviewQueueItem);
      }
      if (isAdmin() && item.status === "pending" && !reviewQueueItem) {
        const controls = document.createElement("div");
        controls.className = "review-actions";
        [["approved","قبول"],["rejected","رفض"]].forEach(([status,label]) => {
          const button = document.createElement("button");
          button.type = "button";
          button.className = status === "approved" ? "btn btn-success btn-sm" : "btn btn-danger btn-sm";
          button.textContent = label;
          button.disabled = !recordsSyncReady;
          button.addEventListener("click", async () => {
            if (button.dataset.actionPending === "true") return;
            if (!confirm(status === "approved" ? "هل تريد قبول اليوم الإضافي؟" : "هل تريد رفض اليوم الإضافي؟")) return;
            await withButtonProgress(button, "جاري حفظ القرار...", () =>
              enqueueMutation("review_records", {type:"extra",ids:[item.id],status}));
          });
          controls.appendChild(button);
        });
        statusCell.appendChild(controls);
      }
      tr.appendChild(statusCell);
      if (isAdmin() || normalizePhone(item.ownerPhone) === normalizePhone(state.user?.phone)) {
        const cell = document.createElement("td");
        cell.setAttribute("data-label", "إجراء");
        cell.className = "extra-action-cell";
        if (item.isLocalQueue) {
          appendQueueControls(cell, queuedRecordFor("add_extra_day", item.id));
        } else {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "btn btn-danger btn-sm";
          button.textContent = "حذف";
          button.disabled = Boolean(reviewQueueItem) || !recordsSyncReady;
          button.title = reviewQueueItem ? "ألغِ قرار المراجعة المعلّق أولًا" : "حذف سجل اليوم الإضافي";
          button.addEventListener("click", async () => {
            if (button.dataset.actionPending === "true") return;
            if (!recordsSyncReady) return showToast("حدّث السجل أولًا.", "warning");
            if (confirm("حذف نهائي من Google Sheets. هل أنت متأكد؟")) {
              await withButtonProgress(button, "جاري الحذف...", () =>
                runMutation("delete_extra_day", { id: item.id }, "تم حذف اليوم الإضافي بنجاح."));
            }
          });
          cell.appendChild(button);
        }
        tr.appendChild(cell);
      }
      tbody.appendChild(tr);
    });
    const localExtraCount = queuedLocalRecords("add_extra_day").length;
    const pages = Math.max(1, Math.ceil((state.extraCount + localExtraCount) / CONFIG.pageSize));
    extraCurrentPage = Math.min(Math.max(1, extraCurrentPage), pages);
    const queuedReviewCount = state.pendingExtraIds.filter((id) => queuedReview("extra", id)).length;
    $("extraRecordsSummary").textContent = `إجمالي الأيام الإضافية: ${state.extraCount} | تحت المراجعة: ${state.pendingExtraCount}${localExtraCount ? ` | محفوظة على الجهاز: ${localExtraCount}` : ""}${queuedReviewCount ? ` | قرارات معلّقة للمزامنة: ${queuedReviewCount}` : ""}`;
    $("extraBulkReviewControls")?.classList.toggle("hidden", !isAdmin() || !(state.pendingExtraIds.length || state.pendingExtraCount));
    if ($("extraPendingReviewCount")) $("extraPendingReviewCount").textContent = `السجلات المعلّقة على الخادم: ${state.pendingExtraIds.length || state.pendingExtraCount}`;
    $("retryFailedExtraBtn")?.classList.toggle("hidden", !currentUserQueue().some((item) => item.action === "review_records" && item.payload.type === "extra" && item.status === "failed"));
    $("extraPageInfo").textContent = `صفحة ${extraCurrentPage} من ${pages}`;
    $("prevExtraPageBtn").disabled = extraCurrentPage <= 1;
    $("nextExtraPageBtn").disabled = extraCurrentPage >= pages;
  }

  async function exportExtraExcel() {
    if (!isAdmin()) return showToast("تصدير Excel متاح للمشرف فقط.", "error");
    const from = $("extraFromDate").value;
    const to = $("extraToDate").value;
    if (!from || !to) return showToast("حدد تاريخ البداية والنهاية.", "warning");
    try {
      await loadXlsxLibrary();
      const result = await apiPost("list_extra_days", { from, to });
      if (!result?.ok) throw new Error(result?.error || "تعذر تحميل السجلات.");
      const aoa = [
        ["تقرير الأيام الإضافية - TAGADDOD", "", "", "", "", ""],
        ["الطابع الزمني","التاريخ","المندوب","السبب / الملاحظات","صورة الإثبات","الحالة"],
        ...result.extraDays.map((item) => [formatTimestamp(item.timestamp),item.date,item.repName,item.reason,item.proofUrl,reviewLabel(item.status)])
      ];
      const ws = XLSX.utils.aoa_to_sheet(aoa);
      ws["!merges"] = [{s:{r:0,c:0},e:{r:0,c:5}}];
      ws["!cols"] = [{wch:24},{wch:15},{wch:22},{wch:35},{wch:45},{wch:18}];
      ws["!views"] = [{RTL:true}];
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb,ws,"الأيام الإضافية");
      XLSX.writeFile(wb,`الأيام_الإضافية_${from}_${to}.xlsx`);
      showToast("تم تصدير سجل الأيام الإضافية بنجاح.", "success");
    } catch (error) {
      showToast(error.message || "تعذر تصدير الأيام الإضافية.", "error", 6000);
    }
  }

  async function exportExcel() {
    if (!isAdmin()) return showToast("تصدير Excel متاح للمشرف فقط.", "error");
    const from = $("fromDate").value;
    const to = $("toDate").value;
    if (!from || !to) return showToast("حدد تاريخ البداية والنهاية قبل التصدير.", "warning");
    if (from > to) return showToast("تاريخ البداية يجب ألا يكون بعد تاريخ النهاية.", "warning");

    try {
      await loadXlsxLibrary();
      const listResult = await apiPost("list_trips", { from, to });
      if (!listResult?.ok) throw new Error(listResult?.error || "تعذر تحميل الرحلات للتصدير.");
      const rows = Array.isArray(listResult.trips) ? listResult.trips : [];
      const repNames = [...new Set(rows.map((trip) => trip.repName).filter(Boolean))].sort((a, b) => a.localeCompare(b, "ar"));
      const totalAllowance = rows.reduce((sum, trip) => sum + Number(trip.allowance || 0), 0);
      const aoa = [
        ["تقرير رحلات مشغلي الحركة - TAGADDOD", "", "", "", "", ""],
        ["الطابع الزمني", "تاريخ الرحلة", "اسم المندوب", "المكان / المحافظة", "اسم العميل", "بدل السفر (ج.م)"],
        ...rows.map((trip) => [formatTimestamp(trip.timestamp), trip.date || "", trip.repName || "", trip.place || "", trip.client || "", Number(trip.allowance || 0)])
      ];
      const summaryTitleRow = aoa.length + 2;
      aoa.push([], ["ملخص بدل السفر لكل الرحلات", "", ""]);
      const summaryHeaderRow = aoa.length + 1;
      aoa.push(["اسم المندوب", "عدد الرحلات", "إجمالي بدل السفر (ج.م)"]);
      repNames.forEach((name) => {
        const own = rows.filter((trip) => trip.repName === name);
        aoa.push([name, own.length, own.reduce((sum, trip) => sum + Number(trip.allowance || 0), 0)]);
      });
      const grandTotalRow = aoa.length + 1;
      aoa.push(["الإجمالي العام", rows.length, totalAllowance]);

      const ws = XLSX.utils.aoa_to_sheet(aoa);
      ws["!views"] = [{ RTL: true }];
      ws["!cols"] = [{ wch: 24 }, { wch: 15 }, { wch: 23 }, { wch: 23 }, { wch: 27 }, { wch: 19 }];
      ws["!rows"] = aoa.map((_, index) => ({ hpt: index === 0 || index + 1 === summaryTitleRow || index + 1 === summaryHeaderRow ? 26 : 22 }));
      ws["!merges"] = [
        { s: { r: 0, c: 0 }, e: { r: 0, c: 5 } },
        { s: { r: summaryTitleRow - 1, c: 0 }, e: { r: summaryTitleRow - 1, c: 2 } }
      ];

      const border = {
        top: { style: "thin", color: { rgb: "9CA3AF" } },
        bottom: { style: "thin", color: { rgb: "9CA3AF" } },
        left: { style: "thin", color: { rgb: "9CA3AF" } },
        right: { style: "thin", color: { rgb: "9CA3AF" } }
      };
      const setStyle = (r, c, style) => {
        const cell = ws[XLSX.utils.encode_cell({ r, c })];
        if (cell) cell.s = { ...style, border, alignment: { vertical: "center", horizontal: "center", wrapText: true, ...(style.alignment || {}) } };
      };
      const titleStyle = { font: { name: "Arial", sz: 15, bold: true, color: { rgb: "FFFFFF" } }, fill: { fgColor: { rgb: "991B1B" } } };
      const headerStyle = { font: { name: "Arial", sz: 11, bold: true, color: { rgb: "FFFFFF" } }, fill: { fgColor: { rgb: "1F2937" } } };
      const totalStyle = { font: { name: "Arial", sz: 11, bold: true, color: { rgb: "991B1B" } }, fill: { fgColor: { rgb: "FEE2E2" } } };
      const bodyStyle = { font: { name: "Arial", sz: 10, color: { rgb: "111827" } }, fill: { fgColor: { rgb: "FFFFFF" } } };
      for (let c = 0; c < 6; c += 1) setStyle(0, c, titleStyle);
      for (let c = 0; c < 6; c += 1) setStyle(1, c, headerStyle);
      for (let r = 2; r < rows.length + 2; r += 1) {
        for (let c = 0; c < 6; c += 1) {
          const style = { ...bodyStyle, fill: { fgColor: { rgb: r % 2 === 0 ? "F3F4F6" : "FFFFFF" } } };
          if (c === 5) style.numFmt = "#,##0.00";
          setStyle(r, c, style);
        }
      }
      for (let c = 0; c < 3; c += 1) setStyle(summaryTitleRow - 1, c, titleStyle);
      for (let c = 0; c < 3; c += 1) setStyle(summaryHeaderRow - 1, c, headerStyle);
      const summaryStart = summaryHeaderRow;
      for (let r = summaryStart; r < grandTotalRow - 1; r += 1) {
        for (let c = 0; c < 3; c += 1) {
          const style = { ...bodyStyle, fill: { fgColor: { rgb: r % 2 === 0 ? "F3F4F6" : "FFFFFF" } } };
          if (c === 2) style.numFmt = "#,##0.00";
          setStyle(r, c, style);
        }
      }
      for (let c = 0; c < 3; c += 1) {
        const style = { ...totalStyle };
        if (c === 2) style.numFmt = "#,##0.00";
        setStyle(grandTotalRow - 1, c, style);
      }
      ws["!autofilter"] = { ref: `A2:F${Math.max(2, rows.length + 2)}` };
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "تقرير الرحلات");
      XLSX.writeFile(wb, `تقرير_رحلات_المناديب_${from}_${to}.xlsx`);
      showToast(`تم تصدير ${rows.length} رحلة وإجمالي بدل السفر لكل الرحلات.`, "success");
    } catch (error) {
      showToast(`تعذر تصدير الملف: ${error.message || "خطأ غير معروف"}`, "error", 6000);
    }
  }

  async function exportBackup() {
    if (!isAdmin()) throw new Error("تصدير النسخة الاحتياطية متاح للمشرف فقط.");
    if (currentUserQueue().some((item) => item.status === "queued" || item.status === "failed")) {
      throw new Error("زامن الطلبات المعلّقة على هذا الجهاز قبل تصدير النسخة الاحتياطية.");
    }
    const prepared = await apiPost("prepare_backup", {});
    if (!prepared?.ok || !prepared.backupToken) throw new Error(prepared?.error || "تعذر تجهيز النسخة الاحتياطية.");
    const response = await apiGet({ action: "download_backup", backupToken: prepared.backupToken }, 60000);
    if (!response?.ok || !response.backup) throw new Error(response?.error || "تعذر تنزيل النسخة الاحتياطية.");

    const blob = new Blob([JSON.stringify(response.backup, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `TAGADDOD_backup_${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast("تم تنزيل النسخة الاحتياطية. احتفظ بها في مكان آمن.", "success", 5000);
  }

  async function importBackupFile(file) {
    if (!isAdmin()) throw new Error("استيراد النسخة الاحتياطية متاح للمشرف فقط.");
    let backup;
    try {
      backup = JSON.parse(await file.text());
    } catch {
      throw new Error("الملف ليس نسخة JSON سليمة.");
    }
    if (backup?.format !== "tagaddod-sheets-backup" || backup?.schemaVersion !== 1 || !backup.data) {
      throw new Error("صيغة النسخة الاحتياطية غير مدعومة.");
    }
    const recordCounts = Object.values(backup.data)
      .filter(Array.isArray)
      .reduce((sum, records) => sum + records.length, 0);
    if (!confirm(`سيتم دمج بيانات النسخة (${recordCounts} سجل). لن يتم استبدال البيانات الموجودة. متابعة؟`)) return false;
    const result = await apiPost("import_backup", backup);
    if (!result?.ok) throw new Error(result?.error || "تعذر استيراد النسخة الاحتياطية.");
    const refreshed = await pullState(false);
    const counts = result.counts || {};
    const imported = Object.values(counts).reduce((sum, item) => sum + Number(item?.imported || 0), 0);
    const skipped = Object.values(counts).reduce((sum, item) => sum + Number(item?.skipped || 0), 0);
    const updated = Object.values(counts).reduce((sum, item) => sum + Number(item?.updated || 0), 0);
    showToast(
      refreshed
        ? `اكتمل الدمج: أُضيف ${imported}، وحُدّث ${updated}، وتُرك ${skipped} موجودًا دون تغيير.`
        : `تم استيراد البيانات، لكن تعذر تحديث العرض الآن. أُضيف ${imported}، وحُدّث ${updated}، وتُرك ${skipped} دون تغيير.`,
      refreshed ? "success" : "warning",
      6000
    );
    return true;
  }

  function readProofImage(file) {
    if (!file) return Promise.resolve({ dataUrl: "", name: "", type: "" });
    if (!file.type.startsWith("image/")) return Promise.reject(new Error("صورة الإثبات يجب أن تكون ملف صورة."));
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const image = new Image();
          image.src = String(reader.result);
          await image.decode();
          const scale = Math.min(1, 1280 / Math.max(image.width, image.height));
          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.round(image.width * scale));
          canvas.height = Math.max(1, Math.round(image.height * scale));
          const context = canvas.getContext("2d");
          if (!context) throw new Error("تعذر تجهيز صورة الإثبات.");
          context.fillStyle = "#ffffff";
          context.fillRect(0, 0, canvas.width, canvas.height);
          context.drawImage(image, 0, 0, canvas.width, canvas.height);
          let quality = 0.72;
          let dataUrl = canvas.toDataURL("image/jpeg", quality);
          while (dataUrl.length > 600000 && quality > 0.42) {
            quality -= 0.08;
            dataUrl = canvas.toDataURL("image/jpeg", quality);
          }
          if (dataUrl.length > 600000) throw new Error("حجم صورة الإثبات كبير. اختر صورة أصغر ثم حاول مرة أخرى.");
          resolve({ dataUrl, name: `${file.name.replace(/\.[^.]+$/, "")}.jpg`, type: "image/jpeg" });
        } catch (error) {
          reject(new Error(error.message || "تعذر تجهيز صورة الإثبات."));
        }
      };
      reader.onerror = () => reject(new Error("تعذر قراءة صورة الإثبات."));
      reader.readAsDataURL(file);
    });
  }

  function getCurrentGpsCoordinates() {
    if (!navigator.geolocation) return Promise.reject(new Error("المتصفح أو الجهاز لا يدعم تحديد الموقع GPS."));
    if (!window.isSecureContext) return Promise.reject(new Error("تحديد الموقع يعمل فقط عبر HTTPS أو localhost. افتح التطبيق برابط آمن HTTPS."));
    return new Promise((resolve, reject) => {
      navigator.geolocation.getCurrentPosition(
        (position) => resolve({
          lat: Number(position.coords.latitude.toFixed(6)),
          lng: Number(position.coords.longitude.toFixed(6))
        }),
        (err) => {
          let message = "تعذر التقاط الموقع الآن. تأكد من تشغيل GPS أو الصق رابط الخريطة يدويًا.";
          if (err.code === 1) {
            message = "تم رفض إذن الموقع. افتح إعدادات التطبيق أو المتصفح للموقع، فعّل الأذونات واضبط الموقع على السماح.";
          } else if (err.code === 2) {
            message = "خدمة الموقع غير متاحة حاليًا. فعّل الموقع من إعدادات هاتفك واتصل بالإنترنت.";
          } else if (err.code === 3) {
            message = "استغرق تحديد الموقع وقتًا طويلًا. انتقل إلى مكان مفتوح أو فعّل الدقة العالية وحاول مرة أخرى.";
          }
          reject(new Error(message));
        },
        { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 }
      );
    });
  }

  async function captureGpsLocation() {
    try {
      const { lat, lng } = await getCurrentGpsCoordinates();
      if ($("locLat")) $("locLat").value = String(lat);
      if ($("locLng")) $("locLng").value = String(lng);
      if ($("locMapsUrl")) $("locMapsUrl").value = `https://www.google.com/maps?q=${lat},${lng}`;
      showToast("تم التقاط موقعك الحالي بنجاح.", "success");
      return true;
    } catch (error) {
      showToast(error.message || "تعذر التقاط الموقع الحالي.", "error", 7000);
      return false;
    }
  }

  async function shareCurrentLocation(clientName = "") {
    try {
      const { lat, lng } = await getCurrentGpsCoordinates();
      const mapsUrl = `https://www.google.com/maps?q=${lat},${lng}`;
      const name = String(clientName || "").trim();
      const title = name ? `موقع العميل ${name}` : "موقعي الحالي";
      const text = `${title}: ${mapsUrl}`;
      if (!navigator.share) {
        throw new Error("قائمة مشاركة الهاتف غير متاحة. أعد بناء التطبيق بأحدث إصدار من FreeWebToApk.");
      }
      try {
        await navigator.share({ title, text, url: mapsUrl });
        showToast("تم فتح قائمة مشاركة الموقع.", "success");
        return true;
      } catch (error) {
        if (error.name === "AbortError") return false;
        throw new Error(`تعذر فتح قائمة المشاركة: ${error.message || "خطأ غير معروف"}`);
      }
    } catch (error) {
      showToast(error.message || "تعذر التقاط الموقع الحالي.", "error", 7000);
      return false;
    }
  }

  window.shareCurrentLocation = shareCurrentLocation;
  window.hasSavedClientLocation = (clientName) => {
    const normalizeName = (value) => String(value || "").trim().replace(/\s+/g, " ").toLocaleLowerCase("ar-EG");
    const name = normalizeName(clientName);
    if (!name) return false;
    const locations = [...queuedLocalRecords("add_location"), ...(state.clientLocations || [])];
    return locations.some((location) =>
      normalizeName(location.clientName) === name && Boolean(String(location.mapsUrl || "").trim())
    );
  };
  window.registerCurrentClientLocation = async (clientName) => {
    const name = String(clientName || "").trim();
    if (!name) throw new Error("أدخل اسم العميل أولًا.");
    if (name.length > 150) throw new Error("اسم العميل أطول من المسموح.");
    if (!state.user) {
      openLogin();
      return false;
    }
    if (window.hasSavedClientLocation(name)) {
      window.refreshLabClientLocationAction?.();
      showToast("هذا العميل مسجل بالفعل في دليل المواقع.", "warning");
      return false;
    }
    const { lat, lng } = await getCurrentGpsCoordinates();
    if (!state.user) {
      openLogin();
      return false;
    }
    if (window.hasSavedClientLocation(name)) {
      window.refreshLabClientLocationAction?.();
      showToast("تم تسجيل موقع هذا العميل بالفعل.", "warning");
      return false;
    }
    const mapsUrl = `https://www.google.com/maps?q=${lat},${lng}`;
    return enqueueMutation("add_location", {
      clientName: name,
      place: "",
      mapsUrl,
      lat: String(lat),
      lng: String(lng),
      notes: ""
    });
  };

  function bindEvents() {
    bindClientAutocomplete();
    bindProgressClick($("checkUpdateBtn"), "جاري الفحص...", () => checkForAppUpdate(true));
    $("themeToggleBtn")?.addEventListener("click", toggleThemeMode);
    $("retryUpdateDownloadBtn").addEventListener("click", triggerUpdateApkDownload);
    $("closeUpdateDownloadBtn").addEventListener("click", () => {
      $("updateDownloadModal").classList.add("hidden");
    });
    $("retryFloatingSyncBtn").addEventListener("click", async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        await openRecordsAfterSync();
      } finally {
        button.disabled = false;
      }
    });
    $("loginPhoneInput").addEventListener("input", syncAuthFields);
    $("loginPhoneInput").addEventListener("change", syncAuthFields);
    $("loginForm").addEventListener("submit", (event) => { event.preventDefault(); login(); });
    $("openLoginFromSamplesBtn").addEventListener("click", openLogin);
    $("guestLoginBtn").addEventListener("click", openLogin);
    ["backToSamplesBtn", "cancelLoginBtn"].forEach((id) => $(id).addEventListener("click", () => { setView("app"); switchTab("homeTab"); }));
    $("openChangePassBtn").addEventListener("click", () => { $("updatePhoneInput").value = ""; $("updatePhoneInput").placeholder = state.user?.phone || "اتركه فارغًا دون تغيير"; setView("profile"); });
    $("closeProfileModalBtn").addEventListener("click", () => setView("app"));
    bindProgressClick($("saveProfileChangesBtn"), "جاري تجهيز التعديلات...", saveProfile);
    $("logoutBtn").addEventListener("click", () => {
      if (navigator.onLine && sessionToken()) apiPost("logout", {}).catch(() => {});
      localStorage.removeItem(CONFIG.sessionKey);
      firstLoginMode = false;
      state.user = null;
      state.accounts = [];
      state.trips = [];
      cacheState();
      renderHeader();
      setView("app");
      switchTab("homeTab");
      showToast("تم تسجيل الخروج.", "success");
    });
    document.querySelectorAll(".tab-btn").forEach((button) => button.addEventListener("click", () => switchTab(button.dataset.tab)));
    document.querySelectorAll("[data-open-tab]").forEach((tile) => tile.addEventListener("click", () => switchTab(tile.dataset.openTab)));
    document.querySelectorAll(".back-to-home-btn").forEach((button) => button.addEventListener("click", () => switchTab("homeTab")));
    document.querySelectorAll("[data-records-view]").forEach((button) => button.addEventListener("click", () => switchRecordsView(button.dataset.recordsView)));
    document.querySelectorAll("[data-records-back]").forEach((button) => button.addEventListener("click", () => switchRecordsView("home")));

    $("tripClient")?.addEventListener("input", syncTripClientHint);
    $("tripClient")?.addEventListener("change", syncTripClientHint);

    $("tripForm").addEventListener("submit", (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      withButtonProgress(event.submitter || form.querySelector('button[type="submit"]'), "جاري حفظ الرحلة...", async () => {
        if (!state.user) return openLogin();
        const date = $("tripDate").value;
        const place = $("tripPlace").value.trim();
        const client = $("tripClient").value.trim();
        const allowance = Number($("tripAllowance").value);
        if (!date || !place || !client || !Number.isFinite(allowance) || allowance < 0) return showToast("راجع بيانات الرحلة والبدل قبل التسجيل.", "warning");
        const repPhone = isAdmin() ? $("tripRepSelect").value : state.user.phone;
        const normalizedRepPhone = normalizePhone(repPhone);
        const hasQueuedTripForDate = currentUserQueue().some((item) =>
          item.action === "add_trip" &&
          (item.status === "queued" || item.status === "failed") &&
          item.payload?.date === date &&
          normalizePhone(item.payload.repPhone || item.userPhone) === normalizedRepPhone
        );
        const hasRecordedTripForDate = recordsSyncReady && state.trips.some((trip) =>
          trip.date === date &&
          normalizePhone(trip.ownerPhone || trip.repPhone) === normalizedRepPhone
        );
        if (hasQueuedTripForDate || hasRecordedTripForDate) {
          return showToast("تم تسجيل رحلة لهذا المندوب في هذا التاريخ بالفعل.", "warning", 6000);
        }
        const ok = await enqueueMutation("add_trip", { date, place, client, allowance, repPhone, timestamp: formatTimestamp(new Date()) });
        if (ok) { $("tripPlace").value = ""; $("tripClient").value = ""; syncTripClientHint(); currentPage = 1; renderTrips(); }
      });
    });

    $("extraDayForm").addEventListener("submit", (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      withButtonProgress(event.submitter || form.querySelector('button[type="submit"]'), "جاري تجهيز اليوم الإضافي...", async () => {
        if (!state.user) return openLogin();
        const date = $("extraDayDate").value;
        const reason = $("extraDayReason").value.trim();
        if (!date || !reason) return showToast("أدخل تاريخ اليوم وسبب التكليف.", "warning");
        try {
          const proof = await readProofImage($("extraDayProofInput").files?.[0]);
          const repPhone = isAdmin() ? $("extraDayRepSelect").value : state.user.phone;
          const ok = await enqueueMutation("add_extra_day", { date, reason, repPhone, proofData: proof.dataUrl, proofName: proof.name, proofType: proof.type });
          if (ok) { $("extraDayReason").value = ""; $("extraDayProofInput").value = ""; extraCurrentPage = 1; renderExtraDays(); }
        } catch (error) {
          showToast(error.message || "تعذر تجهيز صورة الإثبات.", "error", 6000);
        }
      });
    });

    bindProgressClick($("shareCurrentLocationBtn"), "جاري تحديد ومشاركة الموقع...", () => shareCurrentLocation());
    bindProgressClick($("captureGpsBtn"), "جاري تحديد الموقع...", captureGpsLocation);
    $("locationForm")?.addEventListener("submit", (event) => {
      event.preventDefault();
      withButtonProgress($("saveLocationBtn"), "جاري حفظ الموقع...", async () => {
        if (!state.user) return openLogin();
        const clientName = $("locClientName").value.trim();
        const place = $("locPlace").value.trim();
        const mapsUrl = $("locMapsUrl").value.trim();
        const notes = $("locNotes").value.trim();
        const lat = $("locLat").value;
        const lng = $("locLng").value;
        if (!clientName) return showToast("أدخل اسم العميل أولًا.", "warning");
        if (!mapsUrl && (!lat || !lng)) return showToast("اضغط تحديد موقعي الحالي (GPS) أو الصق رابط Google Maps.", "warning", 5000);
        if (mapsUrl && !/^https?:\/\//i.test(mapsUrl)) return showToast("رابط الخريطة يجب أن يبدأ بـ http:// أو https://", "warning");
        const ok = await enqueueMutation("add_location", { clientName, place, mapsUrl, lat, lng, notes });
        if (ok) {
          $("locClientName").value = "";
          $("locPlace").value = "";
          $("locMapsUrl").value = "";
          $("locNotes").value = "";
          $("locLat").value = "";
          $("locLng").value = "";
          renderLocations();
        }
      });
    });
    $("locationSearchInput")?.addEventListener("input", renderLocations);
    bindProgressClick($("syncLocationsNowBtn"), "جاري تحديث المواقع...", () => pullState(true));

    $("settlementForm").addEventListener("submit", (event) => event.preventDefault());
    $("settlementForm").addEventListener("input", updateSettlementTotals);
    $("addSettlementPoundsBtn")?.addEventListener("click", () => addCombinedCustodyRow("settlementPoundsItems", "pounds"));
    $("addSettlementCardsBtn")?.addEventListener("click", () => addCombinedCustodyRow("settlementCardsItems", "cards"));
    bindProgressClick($("addSettlementCashBtn"), "جاري إضافة مبلغ العهدة...", () => {
      const amount = Number($("settlementNewCashInput").value);
      if (!Number.isFinite(amount) || amount <= 0) return showToast("أدخل مبلغًا صحيحًا لإضافته للعهدة.", "warning");
      const current = Number($("settlementReceivedToday").value || 0);
      $("settlementReceivedToday").value = (current + amount).toFixed(2);
      $("settlementNewCashInput").value = "";
      updateSettlementTotals();
      showToast("تمت إضافة المبلغ؛ سيُحفظ الرصيد عند مشاركة التفاصيل.", "success");
    });
    $("settlementRepSelect")?.addEventListener("change", applyRememberedCustodyBalance);
    bindProgressClick($("shareSettlementBtn"), "جاري تجهيز مشاركة العهدة...", shareCombinedCustody);

    $("dailySettlementForm")?.addEventListener("input", updateDailySettlementTotals);
    $("dailySettlementForm")?.addEventListener("submit", (event) => {
      event.preventDefault();
      withButtonProgress($("saveDailySettlementBtn"), "جاري حفظ التسوية...", async () => {
        if (!state.user) return openLogin();
        try {
          const settlement = collectDailySettlementForm();
          if (!enqueueMutation("add_settlement", settlement)) return;
          $("dailySettlementExpenses").innerHTML = "";
          addSettlementExpenseRow("", "", "", "other", "dailySettlementExpenses");
          $("dailySettlementPriorBalance").value = "0";
          $("dailySettlementReceivedToday").value = "0";
          $("dailySettlementDate").value = todayDateString();
          updateDailySettlementTotals();
          renderSettlements();
        } catch (error) {
          showToast(error.message || "راجع بيانات التسوية.", "warning", 6000);
        }
      });
    });
    $("addDailySettlementExpenseBtn")?.addEventListener("click", () =>
      addSettlementExpenseRow("", "", "", "other", "dailySettlementExpenses"));
    bindProgressClick($("shareDailySettlementBtn"), "جاري تجهيز المشاركة...", shareDailySettlement);

    ["pounds", "cards"].forEach((type) => {
      $(`${type}Items`)?.addEventListener("input", () => updateCustodyTotals(type));
      $(`${type}PriorBalance`)?.addEventListener("input", () => updateCustodyTotals(type));
      $(`${type}RepSelect`)?.addEventListener("change", () => applyRememberedCustodyBalance(type));
      $(`add${type === "pounds" ? "Pounds" : "Cards"}ItemBtn`)?.addEventListener("click", () => addCustodyItemRow(type));
      $(`${type}Form`)?.addEventListener("submit", async (event) => {
        event.preventDefault();
        await withButtonProgress($(`save${type === "pounds" ? "Pounds" : "Cards"}Btn`), "جاري حفظ العهدة...", async () => {
          try {
            if (!state.user) return openLogin();
            const custody = collectCustodyForm(type);
            const settlementPayload = {
              date: custody.date,
              repPhone: custody.repPhone,
              repName: custody.repName,
              receivedToday: custody.priorBalance,
              priorBalance: 0,
              expenses: custody.items
            };
            const ok = await enqueueMutation("add_settlement", settlementPayload);
            if (ok) {
              const records = readCustodyRecords(type);
              records.unshift({ ...custody, createdAt: new Date().toISOString() });
              writeCustodyRecords(type, records);
              writeCustodyBalance(custody.repPhone, custody.remaining, type);
              $(`${type}PriorBalance`).value = custody.remaining.toFixed(2);
              $(`${type}Items`).innerHTML = "";
              addCustodyItemRow(type);
              updateCustodyTotals(type);
              renderCustodyRecords(type);
              renderSettlements();
              showToast(`تم حفظ عهدة ${type === "pounds" ? "البسكول" : "الكارتات"} محليًا والمزامنة عند توفر الإنترنت.`, "success");
            }
          } catch (error) {
            showToast(error.message || "تعذر حفظ العهدة.", "error", 7000);
          }
        });
      });
      bindProgressClick($(`share${type === "pounds" ? "Pounds" : "Cards"}Btn`), "جاري تجهيز المشاركة...", async () => {
        try {
          const custody = collectCustodyForm(type);
          await shareCustodyRecord(type, { ...custody, items: custody.items });
        } catch (error) {
          showToast(error.message || "تعذر تجهيز المشاركة.", "error", 7000);
        }
      });
    });

    $("closeDayForm")?.addEventListener("submit", (event) => event.preventDefault());
    bindProgressClick($("shareCloseDayBtn"), "جاري تسجيل التقفيل وتجهيز المشاركة...", async () => {
      if (!state.user) return openLogin();
      const record = collectCloseDayForm();
      const images = await prepareCloseDayImages($("closeDayImages")?.files);
      const previousRecords = readCloseDayRecords();
      if (!writeCloseDayRecords([record, ...previousRecords].slice(0, 100))) return;
      if (!enqueueMutation("add_close_day", record)) {
        writeCloseDayRecords(previousRecords);
        return;
      }
      $("closeDayForm").reset();
      $("closeDayDate").value = todayDateString();
      $("closeDayImages").value = "";
      renderCloseDayRecords();
      renderCloseDayReport();
      renderSmartAlerts();
      await shareCloseDayRecord({ ...record, images });
      showToast("تم تسجيل التقفيل. الصور للمشاركة فقط ولا تُحفظ في السجلات.", "success", 5000);
    });
    $("closeDayReportDate")?.addEventListener("change", renderCloseDayReport);
    $("clearCloseDaysBtn")?.addEventListener("click", () => {
      if (!confirm("مسح كل سجلات تقفيل اليوم المحفوظة على الجهاز؟")) return;
      localStorage.removeItem(CONFIG.closeDayKey);
      renderCloseDayRecords();
      renderSmartAlerts();
      showToast("تم مسح سجلات التقفيل.", "success");
    });
    $("performanceMonthInput")?.addEventListener("change", renderPerformanceCharts);

    $("addRepForm").addEventListener("submit", (event) => {
      event.preventDefault();
      if (!isAdmin()) return alert("غير مصرح.");
      const form = event.currentTarget;
      withButtonProgress(event.submitter || form.querySelector('button[type="submit"]'), "جاري إضافة الحساب...", async () => {
        const name = $("newRepName").value.trim();
        const phone = normalizePhone($("newRepPhone").value);
        const role = $("newRepRole").value;
        if (!name || phone.length < 10) return showToast("أدخل اسمًا ورقم تليفون صحيحًا.", "warning");
        const ok = await runMutation("add_account", { name, phone, role }, "تم إضافة الحساب بنجاح.");
        if (ok) { $("newRepName").value = ""; $("newRepPhone").value = ""; }
      });
    });
    bindProgressClick($("saveAllowanceBtn"), "جاري حفظ بدل السفر...", async () => {
      const allowance = Number($("defaultAllowanceInput").value);
      if (!Number.isFinite(allowance) || allowance < 0) return showToast("أدخل قيمة بدل صحيحة.", "warning");
      await runMutation("set_allowance", { allowance }, "تم حفظ بدل السفر الافتراضي بنجاح.");
    });
    $("kpiReviewExtraBtn")?.addEventListener("click", () => {
      switchTab("recordsTab");
      switchRecordsView("extra");
    });

    ["fromDate", "toDate"].forEach((id) => $(id).addEventListener("change", () => { currentPage = 1; renderTrips(); }));
    $("tripSearchInput").addEventListener("input", () => { currentPage = 1; renderTrips(); });
    bindProgressClick($("prevTripsPageBtn"), "جاري تحديث الرحلات...", async () => { currentPage -= 1; await pullState(true); });
    bindProgressClick($("nextTripsPageBtn"), "جاري تحديث الرحلات...", async () => { currentPage += 1; await pullState(true); });
    bindProgressClick($("exportExcelBtn"), "جاري تجهيز ملف Excel...", exportExcel);
    bindProgressClick($("exportBackupBtn"), "جاري تجهيز النسخة الاحتياطية...", exportBackup);
    $("importBackupBtn")?.addEventListener("click", () => $("importBackupInput")?.click());
    $("importBackupInput")?.addEventListener("change", (event) => {
      const input = event.currentTarget;
      const file = input.files?.[0];
      if (!file) return;
      withButtonProgress($("importBackupBtn"), "جاري استيراد البيانات...", () => importBackupFile(file))
        .finally(() => { input.value = ""; });
    });
    bindProgressClick($("syncNowBtn"), "جاري تحديث البيانات...", async () => { recordsSyncReady = false; const loaded = await pullState(true); if (loaded) await syncMutationQueue(); });
    bindProgressClick($("retryRecordsSyncBtn"), "جاري إعادة المحاولة...", async () => { await openRecordsAfterSync(); });
    ["extraFromDate","extraToDate"].forEach((id) => $(id).addEventListener("change", () => { extraCurrentPage = 1; renderExtraDays(); }));
    $("extraSearchInput").addEventListener("input", () => { extraCurrentPage = 1; renderExtraDays(); });
    bindProgressClick($("prevExtraPageBtn"), "جاري تحديث الأيام الإضافية...", async () => { extraCurrentPage -= 1; await pullState(true); });
    bindProgressClick($("nextExtraPageBtn"), "جاري تحديث الأيام الإضافية...", async () => { extraCurrentPage += 1; await pullState(true); });
    bindProgressClick($("exportExtraExcelBtn"), "جاري تجهيز ملف Excel...", exportExtraExcel);
    bindProgressClick($("syncExtraNowBtn"), "جاري تحديث البيانات...", async () => { recordsSyncReady = false; const loaded = await pullState(true); if (loaded) await syncMutationQueue(); });
    $("approveAllExtraBtn").addEventListener("click", (event) => bulkReview("extra", "approved", event.currentTarget));
    $("rejectAllExtraBtn").addEventListener("click", (event) => bulkReview("extra", "rejected", event.currentTarget));
    $("retryFailedExtraBtn").addEventListener("click", (event) => retryFailedReviews("extra", event.currentTarget));

    const today = new Date();
    const todayDate = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    $("tripDate").value = todayDate;
    $("extraDayDate").value = todayDate;
    $("settlementDate").value = todayDate;
    $("dailySettlementDate").value = todayDate;
    if ($("closeDayDate")) $("closeDayDate").value = todayDate;
    if ($("closeDayReportDate")) $("closeDayReportDate").value = todayDate;
    if ($("poundsDate")) $("poundsDate").value = todayDate;
    if ($("cardsDate")) $("cardsDate").value = todayDate;
    $("summaryMonthInput").value = todayDate.slice(0, 7);
    addSettlementExpenseRow("", "", "", "other", "dailySettlementExpenses");
    addCombinedCustodyRow("settlementPoundsItems", "pounds");
    addCombinedCustodyRow("settlementCardsItems", "cards");
    updateSettlementTotals();
    updateDailySettlementTotals();
    addCustodyItemRow("pounds");
    addCustodyItemRow("cards");
    $("summaryMonthInput").addEventListener("change", async () => {
      renderMonthlySummary();
      renderAdminKpis();
      await pullState(false);
    });
    window.addEventListener("online", async () => {
      setConnectionBadge();
      await pullState(true);
      await syncMutationQueue();
    });
    window.addEventListener("offline", () => {
      setConnectionBadge();
      showToast("الاتصال انقطع. الرحلات والتسويات والمواقع الجديدة ستُحفظ على الجهاز وتُزامَن عند عودة الإنترنت.", "warning", 7000);
    });
    window.setInterval(() => { if (navigator.onLine) syncMutationQueue(); }, 15000);
  }

  function init() {
    loadThemeMode();
    clearLegacySavedAnalyses();
    readCachedState();
    readMutationQueue();
    bindEvents();
    renderHeader();
    renderAll();
    setView("app");
    switchTab("homeTab");
    setConnectionBadge();

    if (sessionToken()) {
      if (navigator.onLine) {
        restoreSessionInBackground().catch((error) => {
          showToast(error.message || "تعذر تحديث البيانات الآن.", "error", 7000);
        });
      } else {
        setStatus("غير متصل. تظهر البيانات المحفوظة والطلبات المعلّقة حتى عودة الاتصال.", "warning");
      }
    } else {
      state.user = null;
      state.accounts = [];
      state.trips = [];
      renderHeader();
    }
    checkForAppUpdate(false);
  }

  document.addEventListener("DOMContentLoaded", init);
})();