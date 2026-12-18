(() => {
  const SHEET_KEY = "calculatingdays.sheet.v1";
  const LEGACY_SHEET_KEY = "staydays.sheet.v2";
  const THEME_KEY = "calculatingdays.theme.v1";
  const PASSCODE_HASH_KEY = "calculatingdays.passcodeHash.v2";
  const LEGACY_PASSCODE_HASH_KEY = "calculatingdays.passcodeHash.v1";
  const DEFAULT_PASSCODE = "99246";
  const SUPABASE_URL = "https://rsihrtkacqopkpbhlkbb.supabase.co";
  const SUPABASE_PUBLISHABLE_KEY =
    "sb_publishable_YlQhfm-dUKIBjFhb6QbV5g_e55OXZYl";
  const MS_PER_DAY = 86_400_000;
  const DEFAULT_ROW_COUNT = 3;

  // Lock screen & shell elements
  const lockScreen = document.getElementById("lock-screen");
  const appShell = document.getElementById("app-shell");
  const unlockForm = document.getElementById("unlock-form");
  const passcodeInput = document.getElementById("passcode-input");
  const lockError = document.getElementById("lock-error");

  // Main sheet elements
  const sheetTbody = document.getElementById("sheet-tbody");
  const docTitleInput = document.getElementById("doc-title");
  const docSubtitleInput = document.getElementById("doc-subtitle");
  const metaToday = document.getElementById("meta-today");
  const autosaveStatus = document.getElementById("autosave-status");
  const ribbonEl = document.querySelector(".ribbon");
  const mobileMenuBtn = document.getElementById("mobile-menu-btn");
  const ribbonControls = document.getElementById("ribbon-controls");

  const addRowBtn = document.getElementById("add-row-btn");
  const inlineAddRowBtn = document.getElementById("inline-add-row-btn");
  const downloadDocBtn = document.getElementById("download-doc-btn");
  const printBtn = document.getElementById("print-btn");
  const exportCsvBtn = document.getElementById("export-csv-btn");
  const changePasscodeBtn = document.getElementById("change-passcode-btn");
  const lockBtn = document.getElementById("lock-btn");
  const clearAllBtn = document.getElementById("clear-all-btn");
  const themeBtns = document.querySelectorAll(".theme-btn[data-theme-choice]");

  // Delete confirmation modal elements
  const confirmModal = document.getElementById("confirm-modal");
  const modalTitle = document.getElementById("confirm-modal-title");
  const modalDesc = document.getElementById("confirm-modal-desc");
  const modalPreview = document.getElementById("confirm-modal-preview");
  const modalCancelBtn = document.getElementById("modal-cancel-btn");
  const modalConfirmBtn = document.getElementById("modal-confirm-btn");

  // Change passcode modal elements
  const passcodeModal = document.getElementById("passcode-modal");
  const changePasscodeForm = document.getElementById("change-passcode-form");
  const currentPasscodeInput = document.getElementById("current-passcode");
  const newPasscodeInput = document.getElementById("new-passcode");
  const confirmNewPasscodeInput = document.getElementById("confirm-new-passcode");
  const passcodeModalError = document.getElementById("passcode-modal-error");
  const passcodeCancelBtn = document.getElementById("passcode-cancel-btn");

  const osDarkQuery = window.matchMedia("(prefers-color-scheme: dark)");
  let themeChoice = loadThemeChoice();
  let isUnlocked = false;
  let activePasscode = null;
  let state = loadSheetState();
  let pendingDeleteAction = null;
  let cloudSaveTimer = null;
  let cloudSaveInFlight = false;
  let cloudSyncQueue = Promise.resolve();

  /* ---------------- Theme Management ---------------- */
  function loadThemeChoice() {
    const saved = localStorage.getItem(THEME_KEY);
    return saved === "light" || saved === "dark" || saved === "auto"
      ? saved
      : "auto";
  }

  function applyTheme(choice) {
    themeChoice =
      choice === "light" || choice === "dark" || choice === "auto"
        ? choice
        : "auto";
    localStorage.setItem(THEME_KEY, themeChoice);

    const resolved =
      themeChoice === "auto"
        ? osDarkQuery.matches
          ? "dark"
          : "light"
        : themeChoice;

    document.documentElement.dataset.theme = themeChoice;
    document.documentElement.dataset.resolvedTheme = resolved;

    themeBtns.forEach((btn) => {
      const active = btn.dataset.themeChoice === themeChoice;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    });
  }

  osDarkQuery.addEventListener("change", () => {
    if (themeChoice === "auto") {
      applyTheme("auto");
    }
  });

  themeBtns.forEach((btn) => {
    btn.addEventListener("click", () => applyTheme(btn.dataset.themeChoice));
  });

  /* ---------------- Passcode Security ---------------- */
  async function hashPasscode(code) {
    const input = `calculating-days:${code}`;
    if (window.crypto && window.crypto.subtle) {
      const data = new TextEncoder().encode(input);
      const buf = await window.crypto.subtle.digest("SHA-256", data);
      return Array.from(new Uint8Array(buf))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    }
    // Simple fallback if Web Crypto is unavailable
    let h = 2166136261;
    for (let i = 0; i < input.length; i += 1) {
      h ^= input.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return String(h >>> 0);
  }

  let serverSyncQueue = Promise.resolve();

  async function supabaseRpc(fnName, params, keepalive = false) {
    const headers = {
      apikey: SUPABASE_PUBLISHABLE_KEY,
      "Content-Type": "application/json",
    };
    if (!SUPABASE_PUBLISHABLE_KEY.startsWith("sb_")) {
      headers.Authorization = `Bearer ${SUPABASE_PUBLISHABLE_KEY}`;
    }

    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fnName}`, {
      method: "POST",
      headers,
      body: JSON.stringify(params),
      keepalive,
    });

    if (!res.ok) {
      let msg = `Supabase error (${res.status})`;
      try {
        const errBody = await res.json();
        if (errBody && errBody.message) {
          msg = errBody.message;
        }
      } catch {
        // Ignore error payload parse failure
      }
      throw new Error(msg);
    }

    return res.json();
  }

  async function fetchServerStore() {
    try {
      const res = await fetch("/api/data", { cache: "no-store" });
      if (!res.ok) return null;
      const data = await res.json();
      return data && typeof data === "object" ? data : null;
    } catch {
      return null;
    }
  }

  function syncToServer(payload) {
    serverSyncQueue = serverSyncQueue
      .then(() =>
        fetch("/api/data", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        })
      )
      .catch(() => {
        // Ignore if running statically without local server.py
      });
    return serverSyncQueue;
  }

  async function getStoredPasscodeHash() {
    localStorage.removeItem(LEGACY_PASSCODE_HASH_KEY);
    let saved = localStorage.getItem(PASSCODE_HASH_KEY);
    if (!saved) {
      const store = await fetchServerStore();
      if (store && typeof store.passcodeHash === "string" && store.passcodeHash) {
        saved = store.passcodeHash;
      } else {
        saved = await hashPasscode(DEFAULT_PASSCODE);
      }
      localStorage.setItem(PASSCODE_HASH_KEY, saved);
    }
    return saved;
  }

  async function verifyPasscodeLocal(candidate) {
    const stored = await getStoredPasscodeHash();
    const candidateHash = await hashPasscode(candidate);
    return stored === candidateHash;
  }

  function setStatusPill(text, isOffline = false) {
    if (!autosaveStatus) return;
    autosaveStatus.textContent = text;
    autosaveStatus.style.opacity = isOffline ? "0.8" : "1";
  }

  function queueCloudSave(passcode, snapshot) {
    if (!passcode) return Promise.resolve();
    cloudSaveInFlight = true;
    setStatusPill("Syncing...");

    cloudSyncQueue = cloudSyncQueue
      .then(() =>
        supabaseRpc("save_tracker_sheet", {
          p_passcode: passcode,
          p_sheet: snapshot,
        })
      )
      .then(() => {
        setStatusPill("Cloud synced");
      })
      .catch(() => {
        setStatusPill("Saved locally", true);
      })
      .finally(() => {
        cloudSaveInFlight = false;
      });

    return cloudSyncQueue;
  }

  async function unlockApp(enteredPasscode) {
    isUnlocked = true;
    activePasscode = enteredPasscode;
    lockError.hidden = true;
    lockError.textContent = "";
    passcodeInput.value = "";
    lockScreen.hidden = true;
    appShell.hidden = false;
    setStatusPill("Loading...");

    // Check local backup first (in case migrating existing local rows to cloud)
    const localServerStore = await fetchServerStore();
    if (
      localServerStore &&
      localServerStore.sheet &&
      Array.isArray(localServerStore.sheet.rows) &&
      localServerStore.sheet.rows.length > 0 &&
      !state.rows.some(hasAnyRowData)
    ) {
      state = normalizeSheetData(localServerStore.sheet);
      localStorage.setItem(SHEET_KEY, JSON.stringify(state));
    }

    try {
      const cloudSheet = await supabaseRpc("get_tracker_sheet", {
        p_passcode: enteredPasscode,
      });

      const cloudValid =
        cloudSheet &&
        typeof cloudSheet === "object" &&
        Array.isArray(cloudSheet.rows) &&
        cloudSheet.rows.length > 0;

      if (cloudValid) {
        const cloudNormalized = normalizeSheetData(cloudSheet);
        const cloudHasData = cloudNormalized.rows.some(hasAnyRowData);
        const localHasData = state.rows.some(hasAnyRowData);

        if (cloudHasData || !localHasData) {
          state = cloudNormalized;
          localStorage.setItem(SHEET_KEY, JSON.stringify(state));
          syncToServer({ sheet: state });
        } else {
          await queueCloudSave(enteredPasscode, state);
        }
      } else {
        await queueCloudSave(enteredPasscode, state);
      }

      setStatusPill("Cloud synced");
    } catch {
      setStatusPill("Saved locally", true);
    }

    docTitleInput.textContent = state.title;
    docSubtitleInput.textContent = state.subtitle;
    metaToday.textContent = formatDisplayDate(todayIsoLocal());
    renderTable();
  }

  function lockApp() {
    isUnlocked = false;
    activePasscode = null;
    clearTimeout(cloudSaveTimer);
    cloudSaveTimer = null;
    closeModal();
    closePasscodeModal();
    sheetTbody.innerHTML = "";
    appShell.hidden = true;
    lockScreen.hidden = false;
    passcodeInput.value = "";
    lockError.hidden = true;
    passcodeInput.focus();
  }

  /* ---------------- Data & Persistence ---------------- */
  function createEmptyRow() {
    return {
      id:
        typeof crypto !== "undefined" && crypto.randomUUID
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      name: "",
      comeDate: "",
    };
  }

  function hasAnyRowData(row) {
    return Boolean(row.name.trim() || row.comeDate);
  }

  function normalizeSheetData(parsed) {
    const rawTitle =
      typeof parsed.title === "string" &&
      parsed.title !== "Day Calculation Record" &&
      parsed.title !== "Calculating Days"
        ? parsed.title
        : "Leave & Return Tracker";
    const oldSubtitles = new Set([
      "Side-by-side schedule for Name, Coming Date, Going Date, and Calculated Days",
      "",
    ]);
    const rawSubtitle =
      typeof parsed.subtitle === "string" && !oldSubtitles.has(parsed.subtitle)
        ? parsed.subtitle
        : "Side-by-side schedule for Name, Coming Date, and Days Until Today";
    return {
      title: rawTitle,
      subtitle: rawSubtitle,
      rows: parsed.rows.map((r) => ({
        id: r.id || createEmptyRow().id,
        name: String(r.name ?? ""),
        comeDate: String(r.comeDate ?? ""),
      })),
    };
  }

  function loadSheetState() {
    try {
      const raw =
        localStorage.getItem(SHEET_KEY) ||
        localStorage.getItem(LEGACY_SHEET_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.rows) && parsed.rows.length > 0) {
          return normalizeSheetData(parsed);
        }
      }
    } catch {
      // Ignore storage errors and fall back to fresh sheet
    }
    return {
      title: "Leave & Return Tracker",
      subtitle:
        "Side-by-side schedule for Name, Coming Date, and Days Until Today",
      rows: Array.from({ length: DEFAULT_ROW_COUNT }, () => createEmptyRow()),
    };
  }

  function saveSheetState(immediate = false) {
    localStorage.setItem(SHEET_KEY, JSON.stringify(state));
    syncToServer({ sheet: state });

    if (!isUnlocked || !activePasscode) return;

    setStatusPill("Syncing...");
    clearTimeout(cloudSaveTimer);

    const snapshot = JSON.parse(JSON.stringify(state));
    const passcodeSnapshot = activePasscode;

    if (immediate) {
      queueCloudSave(passcodeSnapshot, snapshot);
    } else {
      cloudSaveTimer = setTimeout(() => {
        cloudSaveTimer = null;
        queueCloudSave(passcodeSnapshot, snapshot);
      }, 250);
    }
  }

  /* ---------------- Date Calculations ---------------- */
  function parseUtcDate(isoDate) {
    if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return null;
    const [y, m, d] = isoDate.split("-").map(Number);
    const utc = Date.UTC(y, m - 1, d);
    const check = new Date(utc);
    if (
      check.getUTCFullYear() !== y ||
      check.getUTCMonth() !== m - 1 ||
      check.getUTCDate() !== d
    ) {
      return null;
    }
    return utc;
  }

  function todayIsoLocal() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function formatDisplayDate(isoDate) {
    const utc = parseUtcDate(isoDate);
    if (utc === null) return "";
    return new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      timeZone: "UTC",
    }).format(new Date(utc));
  }

  function calculateRowDays(comeDate) {
    const comeUtc = parseUtcDate(comeDate);
    const todayUtc = parseUtcDate(todayIsoLocal());
    if (comeUtc === null || todayUtc === null) {
      return { status: "empty" };
    }
    const days = Math.round((todayUtc - comeUtc) / MS_PER_DAY);
    if (days < 0) {
      return { status: "future", daysAhead: Math.abs(days) };
    }
    return { status: "valid", days };
  }

  function formatDayLabel(calc) {
    if (calc.status === "empty") return "—";
    if (calc.status === "future") {
      return `In ${calc.daysAhead} ${calc.daysAhead === 1 ? "day" : "days"}`;
    }
    return `${calc.days} ${calc.days === 1 ? "day" : "days"}`;
  }

  function updateDaysCell(cellEl, row) {
    const calc = calculateRowDays(row.comeDate);
    cellEl.innerHTML = "";

    const main = document.createElement("span");
    main.className = "days-main";

    if (calc.status === "empty") {
      main.classList.add("empty");
      main.textContent = "—";
    } else if (calc.status === "future") {
      main.classList.add("future");
      main.textContent = formatDayLabel(calc);
    } else {
      main.textContent = formatDayLabel(calc);
    }

    cellEl.appendChild(main);
  }

  /* ---------------- Modals ---------------- */
  function openDeleteRowPopup(row, rowNumber) {
    const calc = calculateRowDays(row.comeDate);
    const daySummary = formatDayLabel(calc);

    modalTitle.textContent = "Delete this whole line?";
    modalDesc.textContent =
      "Do you want to delete this whole line? This will permanently remove the row from your sheet.";
    modalConfirmBtn.textContent = "Yes, Delete Whole Line";

    modalPreview.innerHTML = "";
    const lineStrong = document.createElement("strong");
    lineStrong.textContent = `Line #${rowNumber}`;
    const details = document.createElement("div");
    details.textContent = `Name: ${row.name.trim() || "—"} | Coming: ${
      row.comeDate ? formatDisplayDate(row.comeDate) : "—"
    } | Days: ${daySummary}`;
    modalPreview.append(lineStrong, details);
    modalPreview.hidden = false;

    pendingDeleteAction = () => {
      if (state.rows.length === 1) {
        state.rows = [createEmptyRow()];
      } else {
        state.rows = state.rows.filter((r) => r.id !== row.id);
      }
      saveSheetState(true);
      renderTable();
    };

    confirmModal.hidden = false;
    modalConfirmBtn.focus();
  }

  function openClearAllPopup() {
    modalTitle.textContent = "Clear all lines?";
    modalDesc.textContent =
      "Do you want to delete all lines in this sheet and start fresh?";
    modalConfirmBtn.textContent = "Yes, Clear All";
    modalPreview.hidden = true;
    modalPreview.innerHTML = "";

    pendingDeleteAction = () => {
      state.rows = Array.from({ length: DEFAULT_ROW_COUNT }, () =>
        createEmptyRow()
      );
      saveSheetState(true);
      renderTable();
    };

    confirmModal.hidden = false;
    modalCancelBtn.focus();
  }

  function closeModal() {
    confirmModal.hidden = true;
    pendingDeleteAction = null;
  }

  function openPasscodeModal() {
    currentPasscodeInput.value = "";
    newPasscodeInput.value = "";
    confirmNewPasscodeInput.value = "";
    passcodeModalError.hidden = true;
    passcodeModalError.textContent = "";
    passcodeModal.hidden = false;
    currentPasscodeInput.focus();
  }

  function closePasscodeModal() {
    passcodeModal.hidden = true;
  }

  /* ---------------- Row Rendering & Auto-Save ---------------- */
  function focusRowForEdit(rowIndex) {
    const tr = sheetTbody.children[rowIndex];
    if (!tr) return;
    const nameInput = tr.querySelector("input[type='text']");
    if (nameInput) {
      nameInput.focus();
      nameInput.select();
    }
  }

  function renderTable() {
    if (!isUnlocked) return;
    sheetTbody.innerHTML = "";

    state.rows.forEach((row, index) => {
      const tr = document.createElement("tr");
      tr.dataset.rowId = row.id;

      const tdNum = document.createElement("td");
      tdNum.className = "row-num-cell";
      tdNum.dataset.label = "Line";
      tdNum.textContent = String(index + 1);

      const tdName = document.createElement("td");
      tdName.dataset.label = "Name";
      const nameInput = document.createElement("input");
      nameInput.type = "text";
      nameInput.className = "cell-input";
      nameInput.placeholder = "Enter name...";
      nameInput.value = row.name;
      nameInput.setAttribute("aria-label", `Row ${index + 1} Name`);
      tdName.appendChild(nameInput);

      const tdCome = document.createElement("td");
      tdCome.dataset.label = "Coming Date";
      const comeInput = document.createElement("input");
      comeInput.type = "date";
      comeInput.className = "cell-input";
      comeInput.value = row.comeDate;
      comeInput.setAttribute("aria-label", `Row ${index + 1} Coming Date`);
      tdCome.appendChild(comeInput);

      const tdDays = document.createElement("td");
      tdDays.className = "days-cell";
      tdDays.dataset.label = "Day Calculated";
      updateDaysCell(tdDays, row);

      nameInput.addEventListener("input", () => {
        row.name = nameInput.value;
        saveSheetState();
      });

      const handleDateChange = () => {
        row.comeDate = comeInput.value;
        updateDaysCell(tdDays, row);
        saveSheetState();
      };

      comeInput.addEventListener("input", handleDateChange);
      comeInput.addEventListener("change", handleDateChange);

      comeInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          if (index === state.rows.length - 1) {
            addRow(true);
          } else {
            focusRowForEdit(index + 1);
          }
        }
      });

      const tdAct = document.createElement("td");
      tdAct.className = "actions-cell no-print";
      tdAct.dataset.label = "Actions";
      const actWrap = document.createElement("div");
      actWrap.className = "row-actions-wrap";

      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "row-action-btn edit";
      editBtn.textContent = "Edit";
      editBtn.setAttribute("aria-label", `Edit line ${index + 1}`);
      editBtn.addEventListener("click", () => focusRowForEdit(index));

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "row-action-btn delete";
      delBtn.textContent = "Delete";
      delBtn.setAttribute("aria-label", `Delete line ${index + 1}`);
      delBtn.addEventListener("click", () => openDeleteRowPopup(row, index + 1));

      actWrap.append(editBtn, delBtn);
      tdAct.appendChild(actWrap);
      tr.append(tdNum, tdName, tdCome, tdDays, tdAct);
      sheetTbody.appendChild(tr);
    });
  }

  function addRow(focusNewRow = true) {
    state.rows.push(createEmptyRow());
    saveSheetState(true);
    renderTable();
    if (focusNewRow) {
      focusRowForEdit(state.rows.length - 1);
    }
  }

  /* ---------------- Export Helpers ---------------- */
  function escapeHtml(text) {
    return String(text ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function downloadWordDoc() {
    const activeRows = state.rows.filter(hasAnyRowData);
    const rowsToExport = activeRows.length > 0 ? activeRows : state.rows;

    const bodyRowsHtml = rowsToExport
      .map((row, idx) => {
        const calc = calculateRowDays(row.comeDate);
        const dayLabel = formatDayLabel(calc);

        return `
          <tr>
            <td style="text-align:center;">${idx + 1}</td>
            <td>${escapeHtml(row.name.trim() || "—")}</td>
            <td>${escapeHtml(row.comeDate ? formatDisplayDate(row.comeDate) : "—")}</td>
            <td style="text-align:right;font-weight:bold;">${escapeHtml(dayLabel)}</td>
          </tr>
        `;
      })
      .join("");

    const docHtml = `
      <html xmlns:o="urn:schemas-microsoft-com:office:office"
            xmlns:w="urn:schemas-microsoft-com:office:word"
            xmlns="http://www.w3.org/TR/REC-html40">
      <head>
        <meta charset="utf-8" />
        <title>${escapeHtml(state.title || "Leave & Return Tracker")}</title>
        <style>
          body { font-family: Calibri, Arial, sans-serif; color: #111827; margin: 28px; }
          h1 { color: #185abd; margin: 0 0 4px 0; font-size: 22pt; }
          p.sub { color: #4b5563; margin: 0 0 12px 0; font-size: 11pt; }
          p.meta { color: #4b5563; margin: 0 0 16px 0; font-size: 10pt; }
          table { width: 100%; border-collapse: collapse; font-size: 11pt; }
          th { background-color: #edf2f7; text-align: left; font-weight: bold; }
          th, td { border: 1px solid #94a3b8; padding: 8px 10px; }
        </style>
      </head>
      <body>
        <h1>${escapeHtml(state.title || "Leave & Return Tracker")}</h1>
        <p class="sub">${escapeHtml(state.subtitle || "")}</p>
        <p class="meta">Generated: ${escapeHtml(formatDisplayDate(todayIsoLocal()))}</p>
        <table>
          <thead>
            <tr>
              <th style="width:40px;text-align:center;">#</th>
              <th>Name</th>
              <th>Coming Date</th>
              <th style="text-align:right;">Day Calculated</th>
            </tr>
          </thead>
          <tbody>
            ${bodyRowsHtml}
          </tbody>
        </table>
      </body>
      </html>
    `;

    const blob = new Blob(["\ufeff", docHtml], {
      type: "application/msword;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `leave-return-tracker-${todayIsoLocal()}.doc`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  function csvEscape(value) {
    const str = String(value ?? "");
    if (/[",\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  }

  function exportCsv() {
    const activeRows = state.rows.filter(hasAnyRowData);
    if (activeRows.length === 0) return;

    const headers = ["Name", "Coming Date", "Day Calculated"];
    const lines = activeRows.map((row) => {
      const calc = calculateRowDays(row.comeDate);
      return [
        csvEscape(row.name.trim()),
        csvEscape(row.comeDate),
        csvEscape(calc.status === "empty" ? "" : formatDayLabel(calc)),
      ].join(",");
    });

    const blob = new Blob([[headers.join(","), ...lines].join("\n")], {
      type: "text/csv;charset=utf-8;",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `leave-return-tracker-${todayIsoLocal()}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  /* ---------------- Event Listeners ---------------- */
  unlockForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const entered = passcodeInput.value;
    if (!entered) {
      lockError.textContent = "Please enter your passcode.";
      lockError.hidden = false;
      passcodeInput.focus();
      return;
    }

    const submitBtn = unlockForm.querySelector("button[type='submit']");
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = "Unlocking...";
    }

    let ok = false;
    try {
      ok = Boolean(
        await supabaseRpc("verify_tracker_passcode", { p_passcode: entered })
      );
    } catch {
      ok = await verifyPasscodeLocal(entered);
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = "Unlock";
      }
    }

    if (ok) {
      const localHash = await hashPasscode(entered);
      localStorage.setItem(PASSCODE_HASH_KEY, localHash);
      await unlockApp(entered);
    } else {
      lockError.textContent = "Incorrect passcode. Please try again.";
      lockError.hidden = false;
      passcodeInput.value = "";
      passcodeInput.focus();
    }
  });

  docTitleInput.addEventListener("input", () => {
    state.title = docTitleInput.textContent.trim() || "Leave & Return Tracker";
    saveSheetState();
  });

  docSubtitleInput.addEventListener("input", () => {
    state.subtitle = docSubtitleInput.textContent.trim();
    saveSheetState();
  });

  function closeMobileMenu() {
    if (!ribbonEl || !mobileMenuBtn) return;
    ribbonEl.classList.remove("menu-open");
    mobileMenuBtn.setAttribute("aria-expanded", "false");
  }

  if (mobileMenuBtn && ribbonEl) {
    mobileMenuBtn.addEventListener("click", () => {
      const open = ribbonEl.classList.toggle("menu-open");
      mobileMenuBtn.setAttribute("aria-expanded", String(open));
    });
  }

  if (ribbonControls) {
    ribbonControls.addEventListener("click", (e) => {
      if (e.target.closest(".tool-btn")) {
        closeMobileMenu();
      }
    });
  }

  addRowBtn.addEventListener("click", () => addRow(true));
  inlineAddRowBtn.addEventListener("click", () => addRow(true));
  downloadDocBtn.addEventListener("click", downloadWordDoc);
  printBtn.addEventListener("click", () => window.print());
  exportCsvBtn.addEventListener("click", exportCsv);
  clearAllBtn.addEventListener("click", openClearAllPopup);
  changePasscodeBtn.addEventListener("click", openPasscodeModal);
  lockBtn.addEventListener("click", () => {
    closeMobileMenu();
    lockApp();
  });

  modalCancelBtn.addEventListener("click", closeModal);
  modalConfirmBtn.addEventListener("click", () => {
    const action = pendingDeleteAction;
    closeModal();
    if (typeof action === "function") {
      action();
    }
  });

  confirmModal.addEventListener("click", (e) => {
    if (e.target === confirmModal) {
      closeModal();
    }
  });

  passcodeCancelBtn.addEventListener("click", closePasscodeModal);
  passcodeModal.addEventListener("click", (e) => {
    if (e.target === passcodeModal) {
      closePasscodeModal();
    }
  });

  changePasscodeForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const current = currentPasscodeInput.value;
    const next = newPasscodeInput.value;
    const confirm = confirmNewPasscodeInput.value;

    if (next.length < 4) {
      passcodeModalError.textContent =
        "New passcode must be at least 4 characters.";
      passcodeModalError.hidden = false;
      newPasscodeInput.focus();
      return;
    }

    if (next !== confirm) {
      passcodeModalError.textContent = "New passcodes do not match.";
      passcodeModalError.hidden = false;
      confirmNewPasscodeInput.focus();
      return;
    }

    try {
      await supabaseRpc("update_tracker_passcode", {
        p_current_passcode: current,
        p_new_passcode: next,
      });
    } catch (err) {
      const message = err && err.message ? err.message : "";
      if (message.toLowerCase().includes("incorrect")) {
        passcodeModalError.textContent = "Current passcode is incorrect.";
        passcodeModalError.hidden = false;
        currentPasscodeInput.focus();
        return;
      }
      // Fallback if offline
      if (!(await verifyPasscodeLocal(current))) {
        passcodeModalError.textContent = "Current passcode is incorrect.";
        passcodeModalError.hidden = false;
        currentPasscodeInput.focus();
        return;
      }
    }

    activePasscode = next;
    const nextHash = await hashPasscode(next);
    localStorage.setItem(PASSCODE_HASH_KEY, nextHash);
    syncToServer({ passcodeHash: nextHash });
    closePasscodeModal();
  });

  window.addEventListener("pagehide", () => {
    if (!isUnlocked || !activePasscode) return;
    if (cloudSaveTimer) {
      clearTimeout(cloudSaveTimer);
      cloudSaveTimer = null;
      supabaseRpc(
        "save_tracker_sheet",
        { p_passcode: activePasscode, p_sheet: state },
        true
      ).catch(() => {});
    }
    if (navigator.sendBeacon) {
      const blob = new Blob([JSON.stringify({ sheet: state })], {
        type: "application/json",
      });
      navigator.sendBeacon("/api/data", blob);
    }
  });

  document.addEventListener("click", (e) => {
    if (
      ribbonEl &&
      ribbonEl.classList.contains("menu-open") &&
      !ribbonEl.contains(e.target)
    ) {
      closeMobileMenu();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeMobileMenu();
      if (!confirmModal.hidden) closeModal();
      if (!passcodeModal.hidden) closePasscodeModal();
    }
  });

  // Keep day counts synced with current date if day rolls over or tab regains focus
  let currentTrackedDate = todayIsoLocal();
  function refreshIfDateChanged() {
    const latest = todayIsoLocal();
    if (latest !== currentTrackedDate) {
      currentTrackedDate = latest;
      if (isUnlocked) {
        metaToday.textContent = formatDisplayDate(latest);
        Array.from(sheetTbody.children).forEach((tr, idx) => {
          const tdDays = tr.querySelector(".days-cell");
          if (tdDays && state.rows[idx]) {
            updateDaysCell(tdDays, state.rows[idx]);
          }
        });
      }
    }
  }

  async function syncFromCloudOnFocus() {
    if (
      !isUnlocked ||
      !activePasscode ||
      cloudSaveTimer ||
      cloudSaveInFlight ||
      document.activeElement?.closest("#sheet-tbody")
    ) {
      return;
    }
    try {
      const cloudSheet = await supabaseRpc("get_tracker_sheet", {
        p_passcode: activePasscode,
      });
      if (
        cloudSheet &&
        typeof cloudSheet === "object" &&
        Array.isArray(cloudSheet.rows) &&
        cloudSheet.rows.length > 0
      ) {
        const normalized = normalizeSheetData(cloudSheet);
        if (JSON.stringify(normalized) !== JSON.stringify(state)) {
          state = normalized;
          localStorage.setItem(SHEET_KEY, JSON.stringify(state));
          docTitleInput.textContent = state.title;
          docSubtitleInput.textContent = state.subtitle;
          renderTable();
        }
        setStatusPill("Cloud synced");
      }
    } catch {
      // Ignore transient offline focus refreshes
    }
  }

  window.addEventListener("focus", () => {
    refreshIfDateChanged();
    syncFromCloudOnFocus();
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      refreshIfDateChanged();
      syncFromCloudOnFocus();
    }
  });
  setInterval(refreshIfDateChanged, 60_000);

  // Initialize theme and keep app locked until passcode is entered
  applyTheme(themeChoice);
  getStoredPasscodeHash();
  passcodeInput.focus();
})();
