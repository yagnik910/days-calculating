(() => {
  const SHEET_KEY = "calculatingdays.sheet.v1";
  const LEGACY_SHEET_KEY = "staydays.sheet.v2";
  const THEME_KEY = "calculatingdays.theme.v1";
  const PASSCODE_HASH_KEY = "calculatingdays.passcodeHash.v2";
  const LEGACY_PASSCODE_HASH_KEY = "calculatingdays.passcodeHash.v1";
  const DEFAULT_PASSCODE = "99246";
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
  let state = loadSheetState();
  const editSnapshots = new Map();
  let pendingDeleteAction = null;
  let autosaveTimer = null;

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
        // Keep localStorage intact if server is temporarily unavailable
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
        syncToServer({ passcodeHash: saved });
      }
      localStorage.setItem(PASSCODE_HASH_KEY, saved);
    }
    return saved;
  }

  async function verifyPasscode(candidate) {
    const stored = await getStoredPasscodeHash();
    const candidateHash = await hashPasscode(candidate);
    return stored === candidateHash;
  }

  async function unlockApp() {
    isUnlocked = true;
    lockError.hidden = true;
    lockError.textContent = "";
    passcodeInput.value = "";
    lockScreen.hidden = true;
    appShell.hidden = false;

    const store = await fetchServerStore();
    if (store && store.sheet && Array.isArray(store.sheet.rows) && store.sheet.rows.length > 0) {
      const serverNormalized = normalizeSheetData(store.sheet);
      const serverHasData = serverNormalized.rows.some(hasAnyRowData);
      const localHasData = state.rows.some(hasAnyRowData);
      if (serverHasData || !localHasData) {
        state = serverNormalized;
        localStorage.setItem(SHEET_KEY, JSON.stringify(state));
      } else {
        syncToServer({ sheet: state });
      }
    } else {
      syncToServer({ sheet: state });
    }

    docTitleInput.textContent = state.title;
    docSubtitleInput.textContent = state.subtitle;
    metaToday.textContent = formatDisplayDate(todayIsoLocal());
    renderTable();
  }

  function lockApp() {
    isUnlocked = false;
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
  function createEmptyRow(editing = true) {
    return {
      id:
        typeof crypto !== "undefined" && crypto.randomUUID
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      name: "",
      comeDate: "",
      goingDate: "",
      editing,
    };
  }

  function isRowComplete(row) {
    return Boolean(row.name.trim() && row.comeDate && row.goingDate);
  }

  function hasAnyRowData(row) {
    return Boolean(row.name.trim() || row.comeDate || row.goingDate);
  }

  function normalizeSheetData(parsed) {
    const rawTitle =
      typeof parsed.title === "string" &&
      parsed.title !== "Day Calculation Record" &&
      parsed.title !== "Calculating Days"
        ? parsed.title
        : "Leave & Return Tracker";
    return {
      title: rawTitle,
      subtitle:
        typeof parsed.subtitle === "string"
          ? parsed.subtitle
          : "Side-by-side schedule for Name, Coming Date, Going Date, and Calculated Days",
      rows: parsed.rows.map((r) => {
        const normalized = {
          id: r.id || createEmptyRow().id,
          name: String(r.name ?? ""),
          comeDate: String(r.comeDate ?? ""),
          goingDate: String(r.goingDate ?? ""),
          editing: false,
        };
        // Keep incomplete rows editable; complete rows auto-saved in display mode
        normalized.editing =
          !isRowComplete(normalized) && !hasAnyRowData(normalized)
            ? Boolean(r.editing)
            : !isRowComplete(normalized);
        return normalized;
      }),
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
        "Side-by-side schedule for Name, Coming Date, Going Date, and Calculated Days",
      rows: Array.from({ length: DEFAULT_ROW_COUNT }, (_, i) =>
        createEmptyRow(i === 0)
      ),
    };
  }

  function showAutosaveIndicator() {
    if (!autosaveStatus) return;
    autosaveStatus.textContent = "Saving...";
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(() => {
      autosaveStatus.textContent = "Auto-saved";
    }, 350);
  }

  function saveSheetState() {
    localStorage.setItem(SHEET_KEY, JSON.stringify(state));
    showAutosaveIndicator();
    syncToServer({ sheet: state });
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

  function calculateRowDays(comeDate, goingDate) {
    const comeUtc = parseUtcDate(comeDate);
    const goingUtc = parseUtcDate(goingDate);
    if (comeUtc === null || goingUtc === null) {
      return { status: "empty" };
    }
    const days = Math.round((goingUtc - comeUtc) / MS_PER_DAY);
    if (days < 0) {
      return { status: "invalid" };
    }
    return { status: "valid", days };
  }

  function updateDaysCell(cellEl, row) {
    const calc = calculateRowDays(row.comeDate, row.goingDate);
    cellEl.innerHTML = "";

    const main = document.createElement("span");
    main.className = "days-main";

    if (calc.status === "empty") {
      main.classList.add("empty");
      main.textContent = "—";
    } else if (calc.status === "invalid") {
      main.classList.add("invalid");
      main.textContent = "Going < Coming";
    } else {
      main.textContent = `${calc.days} ${calc.days === 1 ? "day" : "days"}`;
    }

    cellEl.appendChild(main);
  }

  /* ---------------- Modals ---------------- */
  function openDeleteRowPopup(row, rowNumber) {
    const calc = calculateRowDays(row.comeDate, row.goingDate);
    const daySummary =
      calc.status === "valid"
        ? `${calc.days} ${calc.days === 1 ? "day" : "days"}`
        : calc.status === "invalid"
          ? "Invalid dates"
          : "—";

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
    } | Going: ${row.goingDate ? formatDisplayDate(row.goingDate) : "—"} | Days: ${daySummary}`;
    modalPreview.append(lineStrong, details);
    modalPreview.hidden = false;

    pendingDeleteAction = () => {
      editSnapshots.delete(row.id);
      if (state.rows.length === 1) {
        state.rows = [createEmptyRow(true)];
      } else {
        state.rows = state.rows.filter((r) => r.id !== row.id);
      }
      saveSheetState();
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
      editSnapshots.clear();
      state.rows = Array.from({ length: DEFAULT_ROW_COUNT }, (_, i) =>
        createEmptyRow(i === 0)
      );
      saveSheetState();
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

  /* ---------------- Row Editing & Auto-Save ---------------- */
  function startRowEdit(row, rowIndex) {
    editSnapshots.set(row.id, {
      name: row.name,
      comeDate: row.comeDate,
      goingDate: row.goingDate,
    });
    row.editing = true;
    saveSheetState();
    renderTable();

    const tr = sheetTbody.children[rowIndex];
    const firstInput = tr?.querySelector("input");
    firstInput?.focus();
  }

  function saveRowEdit(row) {
    editSnapshots.delete(row.id);
    row.editing = false;
    saveSheetState();
    renderTable();
  }

  function cancelRowEdit(row) {
    const snapshot = editSnapshots.get(row.id);
    if (snapshot) {
      row.name = snapshot.name;
      row.comeDate = snapshot.comeDate;
      row.goingDate = snapshot.goingDate;
      editSnapshots.delete(row.id);
    }
    row.editing = false;
    saveSheetState();
    renderTable();
  }

  function renderTable() {
    if (!isUnlocked) return;
    sheetTbody.innerHTML = "";

    state.rows.forEach((row, index) => {
      const tr = document.createElement("tr");
      tr.dataset.rowId = row.id;
      if (row.editing) {
        tr.classList.add("row-editing");
      }

      const tdNum = document.createElement("td");
      tdNum.className = "row-num-cell";
      tdNum.dataset.label = "Line";
      tdNum.textContent = String(index + 1);

      const tdName = document.createElement("td");
      tdName.dataset.label = "Name";
      const tdCome = document.createElement("td");
      tdCome.dataset.label = "Coming Date";
      const tdGoing = document.createElement("td");
      tdGoing.dataset.label = "Going Date";

      const tdDays = document.createElement("td");
      tdDays.className = "days-cell";
      tdDays.dataset.label = "Day Calculated";
      updateDaysCell(tdDays, row);

      const tdAct = document.createElement("td");
      tdAct.className = "actions-cell no-print";
      tdAct.dataset.label = "Actions";
      const actWrap = document.createElement("div");
      actWrap.className = "row-actions-wrap";

      if (row.editing) {
        let suppressAutoSave = false;

        const nameInput = document.createElement("input");
        nameInput.type = "text";
        nameInput.className = "cell-input";
        nameInput.placeholder = "Enter name...";
        nameInput.value = row.name;
        nameInput.setAttribute("aria-label", `Row ${index + 1} Name`);
        tdName.appendChild(nameInput);

        const comeInput = document.createElement("input");
        comeInput.type = "date";
        comeInput.className = "cell-input";
        comeInput.value = row.comeDate;
        comeInput.setAttribute("aria-label", `Row ${index + 1} Coming Date`);
        tdCome.appendChild(comeInput);

        const goingInput = document.createElement("input");
        goingInput.type = "date";
        goingInput.className = "cell-input";
        goingInput.value = row.goingDate;
        goingInput.setAttribute("aria-label", `Row ${index + 1} Going Date`);
        tdGoing.appendChild(goingInput);

        nameInput.addEventListener("input", () => {
          row.name = nameInput.value;
          saveSheetState();
        });

        const handleDateChange = () => {
          row.comeDate = comeInput.value;
          row.goingDate = goingInput.value;
          updateDaysCell(tdDays, row);
          saveSheetState();
        };

        comeInput.addEventListener("input", handleDateChange);
        comeInput.addEventListener("change", handleDateChange);
        goingInput.addEventListener("input", handleDateChange);
        goingInput.addEventListener("change", handleDateChange);

        const handleKeyDown = (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            saveRowEdit(row);
          } else if (e.key === "Escape" && editSnapshots.has(row.id)) {
            e.preventDefault();
            cancelRowEdit(row);
          }
        };

        nameInput.addEventListener("keydown", handleKeyDown);
        goingInput.addEventListener("keydown", handleKeyDown);

        // Auto-save when focus leaves this row once all 3 fields are filled
        tr.addEventListener("focusout", () => {
          setTimeout(() => {
            if (
              suppressAutoSave ||
              !isUnlocked ||
              !row.editing ||
              !confirmModal.hidden ||
              !passcodeModal.hidden
            ) {
              return;
            }
            if (
              document.activeElement &&
              tr.contains(document.activeElement)
            ) {
              return;
            }
            if (isRowComplete(row)) {
              saveRowEdit(row);
            }
          }, 120);
        });

        const saveBtn = document.createElement("button");
        saveBtn.type = "button";
        saveBtn.className = "row-action-btn save";
        saveBtn.textContent = "Save";
        saveBtn.addEventListener("mousedown", () => {
          suppressAutoSave = true;
        });
        saveBtn.addEventListener("click", () => saveRowEdit(row));
        actWrap.appendChild(saveBtn);

        if (editSnapshots.has(row.id)) {
          const cancelBtn = document.createElement("button");
          cancelBtn.type = "button";
          cancelBtn.className = "row-action-btn";
          cancelBtn.textContent = "Cancel";
          cancelBtn.addEventListener("mousedown", () => {
            suppressAutoSave = true;
          });
          cancelBtn.addEventListener("click", () => cancelRowEdit(row));
          actWrap.appendChild(cancelBtn);
        }

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "row-action-btn delete";
        delBtn.textContent = "Delete";
        delBtn.setAttribute("aria-label", `Delete line ${index + 1}`);
        delBtn.addEventListener("mousedown", () => {
          suppressAutoSave = true;
        });
        delBtn.addEventListener("click", () => {
          suppressAutoSave = false;
          openDeleteRowPopup(row, index + 1);
        });
        actWrap.appendChild(delBtn);
      } else {
        const nameDiv = document.createElement("div");
        nameDiv.className = "cell-display";
        if (row.name.trim()) {
          nameDiv.textContent = row.name;
        } else {
          nameDiv.classList.add("muted");
          nameDiv.textContent = "—";
        }
        tdName.appendChild(nameDiv);

        const comeDiv = document.createElement("div");
        comeDiv.className = "cell-display";
        if (row.comeDate) {
          comeDiv.textContent = formatDisplayDate(row.comeDate);
        } else {
          comeDiv.classList.add("muted");
          comeDiv.textContent = "—";
        }
        tdCome.appendChild(comeDiv);

        const goingDiv = document.createElement("div");
        goingDiv.className = "cell-display";
        if (row.goingDate) {
          goingDiv.textContent = formatDisplayDate(row.goingDate);
        } else {
          goingDiv.classList.add("muted");
          goingDiv.textContent = "—";
        }
        tdGoing.appendChild(goingDiv);

        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "row-action-btn edit";
        editBtn.textContent = "Edit";
        editBtn.setAttribute("aria-label", `Edit line ${index + 1}`);
        editBtn.addEventListener("click", () => startRowEdit(row, index));

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "row-action-btn delete";
        delBtn.textContent = "Delete";
        delBtn.setAttribute("aria-label", `Delete line ${index + 1}`);
        delBtn.addEventListener("click", () => openDeleteRowPopup(row, index + 1));

        actWrap.append(editBtn, delBtn);
      }

      tdAct.appendChild(actWrap);
      tr.append(tdNum, tdName, tdCome, tdGoing, tdDays, tdAct);
      sheetTbody.appendChild(tr);
    });
  }

  function addRow(focusNewRow = true) {
    state.rows.push(createEmptyRow(true));
    saveSheetState();
    renderTable();
    if (focusNewRow) {
      const lastRow = sheetTbody.lastElementChild;
      const firstInput = lastRow?.querySelector("input");
      firstInput?.focus();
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
        const calc = calculateRowDays(row.comeDate, row.goingDate);
        let dayLabel = "—";
        if (calc.status === "invalid") {
          dayLabel = "Invalid (Going < Coming)";
        } else if (calc.status === "valid") {
          dayLabel = `${calc.days} ${calc.days === 1 ? "day" : "days"}`;
        }

        return `
          <tr>
            <td style="text-align:center;">${idx + 1}</td>
            <td>${escapeHtml(row.name.trim() || "—")}</td>
            <td>${escapeHtml(row.comeDate ? formatDisplayDate(row.comeDate) : "—")}</td>
            <td>${escapeHtml(row.goingDate ? formatDisplayDate(row.goingDate) : "—")}</td>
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
              <th>Going Date</th>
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

    const headers = ["Name", "Coming Date", "Going Date", "Day Calculated"];
    const lines = activeRows.map((row) => {
      const calc = calculateRowDays(row.comeDate, row.goingDate);
      return [
        csvEscape(row.name.trim()),
        csvEscape(row.comeDate),
        csvEscape(row.goingDate),
        calc.status === "valid" ? calc.days : "",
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

    const ok = await verifyPasscode(entered);
    if (ok) {
      await unlockApp();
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

  addRowBtn.addEventListener("click", () => addRow(true));
  inlineAddRowBtn.addEventListener("click", () => addRow(true));
  downloadDocBtn.addEventListener("click", downloadWordDoc);
  printBtn.addEventListener("click", () => window.print());
  exportCsvBtn.addEventListener("click", exportCsv);
  clearAllBtn.addEventListener("click", openClearAllPopup);
  changePasscodeBtn.addEventListener("click", openPasscodeModal);
  lockBtn.addEventListener("click", lockApp);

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

    if (!(await verifyPasscode(current))) {
      passcodeModalError.textContent = "Current passcode is incorrect.";
      passcodeModalError.hidden = false;
      currentPasscodeInput.focus();
      return;
    }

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

    const nextHash = await hashPasscode(next);
    localStorage.setItem(PASSCODE_HASH_KEY, nextHash);
    syncToServer({ passcodeHash: nextHash });
    closePasscodeModal();
  });

  window.addEventListener("pagehide", () => {
    if (isUnlocked && navigator.sendBeacon) {
      const blob = new Blob([JSON.stringify({ sheet: state })], {
        type: "application/json",
      });
      navigator.sendBeacon("/api/data", blob);
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!confirmModal.hidden) closeModal();
      if (!passcodeModal.hidden) closePasscodeModal();
    }
  });

  // Initialize theme and keep app locked until passcode is entered
  applyTheme(themeChoice);
  getStoredPasscodeHash();
  passcodeInput.focus();
})();
