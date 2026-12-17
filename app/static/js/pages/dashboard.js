const DASHBOARD_SECTION_ORDER_DEFAULT = [
  "first_followups",
  "normal_followups",
  "recently_worked",
  "cooling",
  "resting_suggestions",
  "expiring_soon",
  "ready_for_campaign",
];
let dashboardSectionOrder = null;
const dashboardTableSortState = {};
let dashboardRefreshInProgress = false;
let todayBoardReorderInProgress = false;
let todayBoardRenderVersion = 0;
let todayBoardDragPreview = null;
let todayBoardDragState = null;
const todayBoardDrafts = new Map();
let todayBoardCsrfToken = null;
let todayBoardActivityPreviewToken = null;
let todayBoardActivityPreviewRows = [];
let todayBoardActivityInProgress = false;

function normalizeDashboardSectionOrder(order, availableSectionIds = null) {
  const knownSectionIds = Array.from(
    new Set(availableSectionIds || DASHBOARD_SECTION_ORDER_DEFAULT),
  );
  const normalized = [];
  if (Array.isArray(order)) {
    order.forEach((sectionId) => {
      if (
        typeof sectionId === "string" &&
        knownSectionIds.includes(sectionId) &&
        !normalized.includes(sectionId)
      ) {
        normalized.push(sectionId);
      }
    });
  }
  return normalized.concat(
    knownSectionIds.filter(
      (sectionId) => !normalized.includes(sectionId),
    ),
  );
}

function getDashboardSectionElements() {
  return Array.from(
    document.querySelectorAll(
      ".suggested-work .dashboard-section[data-dashboard-section]",
    ),
  );
}

function getCurrentDashboardSectionOrder() {
  const sectionIds = getDashboardSectionElements().map(
    (section) => section.dataset.dashboardSection,
  );
  return normalizeDashboardSectionOrder(sectionIds, sectionIds);
}

function applyDashboardSectionOrder(order) {
  const container = document.querySelector(".suggested-work");
  if (!container) return;

  const sections = new Map(
    getDashboardSectionElements().map((section) => [
      section.dataset.dashboardSection,
      section,
    ]),
  );
  normalizeDashboardSectionOrder(order, Array.from(sections.keys())).forEach(
    (sectionId) => {
      const section = sections.get(sectionId);
      if (section) container.appendChild(section);
    },
  );
}

function setDashboardSectionOrderStatus(message, isError = false) {
  const status = document.getElementById("dashboard-section-order-status");
  if (!status) return;
  status.textContent = message;
  status.style.color = isError ? "#b00020" : "#28632d";
}

async function moveDashboardSectionByKeyboard(section, offset) {
  const sections = getDashboardSectionElements();
  const currentIndex = sections.indexOf(section);
  const nextIndex = currentIndex + offset;
  if (currentIndex < 0 || nextIndex < 0 || nextIndex >= sections.length) return;

  const previousOrder = normalizeDashboardSectionOrder(
    dashboardSectionOrder || getCurrentDashboardSectionOrder(),
  );
  const nextSection = sections[nextIndex];
  const container = section.parentElement;
  if (offset < 0) container.insertBefore(section, nextSection);
  else container.insertBefore(section, nextSection.nextSibling);

  const nextOrder = getCurrentDashboardSectionOrder();
  dashboardSectionOrder = nextOrder;
  const label = section.querySelector(".accordion-toggle")?.textContent.trim() || "Section";
  setDashboardSectionOrderStatus(`Moving ${label} to position ${nextIndex + 1}.`);
  await saveDashboardSectionOrder(nextOrder, previousOrder);
}

async function saveDashboardSectionOrder(order, previousOrder) {
  try {
    const response = await fetch("/api/settings/dashboard-section-order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ order }),
    });
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error || "Unable to save dashboard section order.");
    }
    dashboardSectionOrder = normalizeDashboardSectionOrder(
      data.order || order,
      getDashboardSectionElements().map(
        (section) => section.dataset.dashboardSection,
      ),
    );
    applyDashboardSectionOrder(dashboardSectionOrder);
    setDashboardSectionOrderStatus("Section order saved.");
  } catch (error) {
    dashboardSectionOrder = normalizeDashboardSectionOrder(
      previousOrder,
      getDashboardSectionElements().map(
        (section) => section.dataset.dashboardSection,
      ),
    );
    applyDashboardSectionOrder(dashboardSectionOrder);
    setDashboardSectionOrderStatus(
      "Unable to save section order; previous order restored.",
      true,
    );
  }
}

function initializeDashboardSectionSorting() {
  const container = document.querySelector(".suggested-work");
  if (!container || container.dataset.sectionSortingInitialized === "true") {
    return;
  }
  container.dataset.sectionSortingInitialized = "true";

  getDashboardSectionElements().forEach((section) => {
    const handle = section.querySelector(".dashboard-section-drag-handle");
    if (!handle) return;

    handle.addEventListener("dragstart", (event) => {
      section.classList.add("dragging");
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(
          "text/plain",
          section.dataset.dashboardSection,
        );
      }
      event.stopPropagation();
    });

    handle.addEventListener("dragend", () => {
      section.classList.remove("dragging");
    });

    handle.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });

    handle.addEventListener("keydown", async (event) => {
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      event.preventDefault();
      const offset = event.key === "ArrowUp" ? -1 : 1;
      await moveDashboardSectionByKeyboard(section, offset);
    });

    section.addEventListener("dragover", (event) => {
      const dragging = container.querySelector(".dashboard-section.dragging");
      if (!dragging || dragging === section) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";

      const bounds = section.getBoundingClientRect();
      const insertBefore = event.clientY < bounds.top + bounds.height / 2;
      if (insertBefore) {
        container.insertBefore(dragging, section);
      } else {
        container.insertBefore(dragging, section.nextSibling);
      }
    });

    section.addEventListener("drop", async (event) => {
      event.preventDefault();
      const dragging = container.querySelector(".dashboard-section.dragging");
      if (!dragging) return;

      const previousOrder = normalizeDashboardSectionOrder(
        dashboardSectionOrder || getCurrentDashboardSectionOrder(),
      );
      const nextOrder = getCurrentDashboardSectionOrder();
      if (nextOrder.join("|") === previousOrder.join("|")) return;
      dashboardSectionOrder = nextOrder;
      await saveDashboardSectionOrder(nextOrder, previousOrder);
    });
  });
}

async function loadDashboardSectionOrder() {
  if (dashboardSectionOrder) {
    applyDashboardSectionOrder(dashboardSectionOrder);
    initializeDashboardSectionSorting();
    return;
  }

  let order = DASHBOARD_SECTION_ORDER_DEFAULT;
  try {
    const response = await fetch("/api/settings/dashboard-section-order");
    const data = await response.json();
    if (response.ok) order = data.order;
  } catch (error) {
    // The default order keeps the dashboard usable if settings are unavailable.
  }
  dashboardSectionOrder = normalizeDashboardSectionOrder(
    order,
    getDashboardSectionElements().map(
      (section) => section.dataset.dashboardSection,
    ),
  );
  applyDashboardSectionOrder(dashboardSectionOrder);
  initializeDashboardSectionSorting();
}

function dashboardSortIsUnknown(value, type) {
  if (
    value == null ||
    value === "" ||
    ["n/a", "—", "unknown", "null"].includes(String(value).trim().toLowerCase())
  ) {
    return true;
  }
  if (type === "number") return !Number.isFinite(Number(value));
  if (type === "date") return Number.isNaN(Date.parse(value));
  return false;
}

function compareDashboardSortValues(left, right, type, direction) {
  const leftUnknown = dashboardSortIsUnknown(left, type);
  const rightUnknown = dashboardSortIsUnknown(right, type);
  if (leftUnknown || rightUnknown) {
    if (leftUnknown && rightUnknown) return 0;
    return leftUnknown ? 1 : -1;
  }

  let comparison;
  if (type === "number") {
    comparison = Number(left) - Number(right);
  } else if (type === "date") {
    comparison = Date.parse(left) - Date.parse(right);
  } else {
    comparison = String(left).localeCompare(String(right), undefined, {
      sensitivity: "base",
    });
  }
  return comparison * direction;
}

function dashboardSortAttribute(key) {
  return `data-sort-${key.replace(/_/g, "-")}`;
}

function updateDashboardSortIndicators(table, sortKey, direction) {
  table.querySelectorAll("[data-sort-indicator]").forEach((indicator) => {
    indicator.textContent = "↕";
  });
  const activeIndicator = table.querySelector(
    `[data-sort-indicator="${sortKey}"]`,
  );
  if (activeIndicator) activeIndicator.textContent = direction === 1 ? "▲" : "▼";
  table.querySelectorAll("th[data-sort-column]").forEach((header) => {
    header.removeAttribute("aria-sort");
  });
  const activeHeader = table.querySelector(`th[data-sort-column="${sortKey}"]`);
  if (activeHeader) {
    activeHeader.setAttribute("aria-sort", direction === 1 ? "ascending" : "descending");
  }
}

function sortDashboardTable(table, tableId, column) {
  if (!table) return;
  const previous = dashboardTableSortState[tableId];
  const direction =
    previous && previous.key === column.key
      ? previous.direction * -1
      : column.defaultDirection === "desc"
        ? -1
        : 1;
  dashboardTableSortState[tableId] = { key: column.key, direction };

  const body = table.tBodies[0];
  if (!body) return;
  const rows = Array.from(body.rows);
  rows
    .map((row, index) => ({ row, index }))
    .sort((left, right) => {
      const attribute = dashboardSortAttribute(column.key);
      const comparison = compareDashboardSortValues(
        left.row.getAttribute(attribute),
        right.row.getAttribute(attribute),
        column.type,
        direction,
      );
      return comparison || left.index - right.index;
    })
    .forEach(({ row }) => body.appendChild(row));
  updateDashboardSortIndicators(table, column.key, direction);
  if (tableId === "todays_campaigns") {
    updateTodayBoardSortControls(table);
  }
}

function setupDashboardSortableTable(table, tableId, columns) {
  if (!table) return;
  delete dashboardTableSortState[tableId];
  table.querySelectorAll("button[data-sort-key]").forEach((button) => {
    button.addEventListener("click", () => {
      const column = columns.find((item) => item.key === button.dataset.sortKey);
      if (column) sortDashboardTable(table, tableId, column);
    });
  });
}

function renderDashboardSortHeaders(columns) {
  return columns
    .map(
      (column) => {
        const sortLabel = column.sortLabel || `Sort by ${column.label}`;
        return `<th${column.className ? ` class="${column.className}"` : ""} data-sort-column="${column.key}"><button type="button" class="dashboard-sort-button" data-sort-key="${column.key}" title="${sortLabel}" aria-label="${sortLabel}">${column.label} <span data-sort-indicator="${column.key}">↕</span></button></th>`;
      },
    )
    .join("");
}

function syncCampaignStates() {
  mockCampaigns.forEach((c) => {
    const blocks = c.suggestedBlock;
    const allReserved = blocks.every((code) => {
      const acc = mockEmailAccounts.find((a) => a.code === code);
      return acc && acc.state === "Reserved" && acc.reservedFor === c.domain;
    });
    c.isReserved = allReserved;
  });
}

function getFollowupResultCount(data) {
  if (Number.isInteger(data.count)) return data.count;
  return (data.due || []).length + (data.past_due || []).length;
}

async function refreshDashboard() {
  if (dashboardRefreshInProgress) return;
  dashboardRefreshInProgress = true;
  const refreshButton = document.getElementById("dashboard-refresh-button");
  if (refreshButton) {
    refreshButton.disabled = true;
    refreshButton.textContent = "Refreshing…";
  }

  try {
    const res = await fetch("/api/dashboard/overview");
    const data = await res.json();

    document.getElementById("total-domains").textContent = data.total_domains;
    document.getElementById("active-campaigns").textContent =
      data.active_campaigns;
    document.getElementById("resting-campaigns").textContent =
      data.resting_campaigns;
    document.getElementById("dormant-campaigns").textContent =
      data.dormant_campaigns;
    document.getElementById("expiring-count").textContent = data.expiring_count;

    // Preserve mock logic for the rest of the board
    syncCampaignStates();
    await updateReservationBoard();
    await loadDashboardSectionOrder();
    await renderSuggestedWork();
    await renderTodaysCampaigns();
  } finally {
    dashboardRefreshInProgress = false;
    if (refreshButton) {
      refreshButton.disabled = false;
      refreshButton.textContent = "Refresh";
    }
  }
}

const TODAY_BOARD_SORT_COLUMNS = [
  { key: "domain", label: "Domain", type: "text" },
  { key: "status", label: "Status", type: "text" },
  { key: "sequence", label: "Sequence", type: "number" },
  { key: "current_price", label: "Current Price", type: "number" },
  { key: "emails", label: "Email", type: "text" },
  { key: "shared_emails", label: "Shared Email", type: "text" },
];

function escapeDashboardHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

function updateTodayBoardDragHandles(table) {
  if (!table) return;
  const sorted = Boolean(dashboardTableSortState.todays_campaigns);
  const disabled = sorted || todayBoardReorderInProgress;
  const rows = getTodayBoardRows(table);
  rows.forEach((row) => {
    const handle = row.querySelector(".today-board-drag-handle");
    if (!handle) return;
    row.draggable = false;
    handle.draggable = !disabled;
    handle.disabled = disabled;
    handle.tabIndex = disabled ? -1 : 0;
    handle.setAttribute("aria-disabled", disabled ? "true" : "false");
    handle.classList.toggle("is-disabled", disabled);
  });
}

function getTodayBoardRows(table) {
  return Array.from(table?.tBodies[0]?.rows || []).filter(
    (row) => row.dataset.campaignId,
  );
}

function getTodayBoardCampaignIds(table) {
  return getTodayBoardRows(table).map((row) => Number(row.dataset.campaignId));
}

function calculateTodayBoardDropOrder(
  baseOrder,
  draggedCampaignId,
  targetCampaignId,
  insertBefore,
) {
  const order = Array.from(baseOrder || [], (campaignId) => Number(campaignId));
  const draggedId = Number(draggedCampaignId);
  const targetId = Number(targetCampaignId);
  const sourceIndex = order.indexOf(draggedId);
  if (sourceIndex < 0 || draggedId === targetId) return null;

  order.splice(sourceIndex, 1);
  const targetIndex = order.indexOf(targetId);
  if (targetIndex < 0) return null;

  const destinationIndex = targetIndex + (insertBefore ? 0 : 1);
  order.splice(destinationIndex, 0, draggedId);
  return { order, sourceIndex, targetIndex, destinationIndex };
}

function applyTodayBoardRowOrder(table, campaignIds) {
  const body = table?.tBodies[0];
  if (!body) return;
  const rowsByCampaignId = new Map(
    getTodayBoardRows(table).map((row) => [Number(row.dataset.campaignId), row]),
  );
  campaignIds.forEach((campaignId) => {
    const row = rowsByCampaignId.get(Number(campaignId));
    if (row) body.appendChild(row);
  });
}

function getTodayBoardSelectedCampaignId(table) {
  return table?.querySelector(".today-board-select:checked")?.value || null;
}

function clearTodayBoardDropIndicators(table) {
  table?.querySelectorAll(
    ".today-board-drop-before, .today-board-drop-after",
  ).forEach((row) => {
    row.classList.remove("today-board-drop-before", "today-board-drop-after");
  });
}

function clearTodayBoardDragPreview() {
  if (todayBoardDragPreview) todayBoardDragPreview.remove();
  todayBoardDragPreview = null;
}

function createTodayBoardDragPreview(row) {
  clearTodayBoardDragPreview();
  const previewTable = document.createElement("table");
  previewTable.className = "today-board-drag-preview";
  previewTable.setAttribute("aria-hidden", "true");
  previewTable.style.width = `${row.getBoundingClientRect().width}px`;
  const previewBody = document.createElement("tbody");
  const previewRow = row.cloneNode(true);
  previewRow.removeAttribute("draggable");
  previewRow.classList.remove(
    "today-board-dragging",
    "today-board-drop-before",
    "today-board-drop-after",
  );
  previewRow.querySelectorAll("button, input").forEach((control) => {
    control.disabled = true;
  });
  previewBody.appendChild(previewRow);
  previewTable.appendChild(previewBody);
  document.body.appendChild(previewTable);
  todayBoardDragPreview = previewTable;
  return previewTable;
}

function updateTodayBoardSortControls(table) {
  const sorted = Boolean(dashboardTableSortState.todays_campaigns);
  const customOrderButton = document.getElementById("today-board-custom-order");
  if (customOrderButton) {
    customOrderButton.hidden = !sorted;
  }
  updateTodayBoardDragHandles(table);
  updateTodayBoardMoveControls(table);
}

function updateTodayBoardMoveControls(table) {
  const moveUpButton = document.getElementById("today-board-move-up");
  const moveDownButton = document.getElementById("today-board-move-down");
  const status = document.getElementById("today-board-status");
  const rows = getTodayBoardRows(table);
  const selectedCampaignId = getTodayBoardSelectedCampaignId(table);
  const selectedIndex = rows.findIndex(
    (row) => row.dataset.campaignId === selectedCampaignId,
  );
  const sorted = Boolean(dashboardTableSortState.todays_campaigns);
  const disabled = sorted || todayBoardReorderInProgress || selectedIndex < 0;

  if (moveUpButton) moveUpButton.disabled = disabled || selectedIndex === 0;
  if (moveDownButton) {
    moveDownButton.disabled = disabled || selectedIndex === rows.length - 1;
  }

  if (!status) return;
  if (todayBoardReorderInProgress) {
    status.textContent = "Saving custom order…";
  } else if (sorted) {
    status.textContent = "Column sort is temporary. Choose Custom order to reorder Today.";
  } else if (selectedIndex < 0) {
    status.textContent = "Select one row to enable Move Up and Move Down.";
  } else if (selectedIndex === 0) {
    status.textContent = "First row selected. Move Up is unavailable.";
  } else if (selectedIndex === rows.length - 1) {
    status.textContent = "Last row selected. Move Down is unavailable.";
  } else {
    status.textContent = "";
  }
}

function resetTodayBoardSort(table) {
  delete dashboardTableSortState.todays_campaigns;
  table.querySelectorAll("[data-sort-indicator]").forEach((indicator) => {
    indicator.textContent = "↕";
  });
  table.querySelectorAll("th[aria-sort]").forEach((header) => {
    header.removeAttribute("aria-sort");
  });
  updateTodayBoardSortControls(table);
}

function initializeTodayBoardTable() {
  const table = document.getElementById("todays-campaigns-table");
  if (!table || table.dataset.todayBoardInitialized === "true") return table;
  table.dataset.todayBoardInitialized = "true";

  setupDashboardSortableTable(table, "todays_campaigns", TODAY_BOARD_SORT_COLUMNS);
  table.addEventListener("change", async (event) => {
    const checkbox = event.target?.closest?.(".today-board-done-checkbox");
    if (checkbox) await updateTodayBoardDone(checkbox);
    if (event.target?.closest?.(".today-board-select")) {
      updateTodayBoardMoveControls(table);
    }
    const dateInput = event.target?.closest?.(".today-board-action-date");
    if (dateInput) updateTodayBoardDraftFromRow(dateInput.closest("tr"));
  });
  table.addEventListener("input", (event) => {
    const input = event.target?.closest?.(".today-board-new-price");
    if (input) updateTodayBoardDraftFromRow(input.closest("tr"));
  });
  table.addEventListener("click", async (event) => {
    const saveButton = event.target?.closest?.(".today-board-save");
    if (saveButton) {
      await saveTodayBoardRow(saveButton);
      return;
    }
    const unreserveButton = event.target?.closest?.(".today-board-unreserve");
    if (unreserveButton) {
      await unreserveTodayBoardEntry(unreserveButton);
      return;
    }
    const removeButton = event.target?.closest?.(".today-board-remove");
    if (removeButton) await removeTodayBoardEntry(removeButton);
  });
  table.addEventListener("keydown", async (event) => {
    const handle = event.target?.closest?.(".today-board-drag-handle");
    if (!handle || dashboardTableSortState.todays_campaigns) return;
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    await moveTodayBoardCampaign(
      table,
      handle.closest("tr")?.dataset.campaignId,
      event.key === "ArrowUp" ? -1 : 1,
    );
  });
  table.addEventListener("dragstart", (event) => {
    const handle = event.target?.closest?.(".today-board-drag-handle");
    const row = handle?.closest("tr.today-board-row");
    if (
      !row ||
      !handle ||
      dashboardTableSortState.todays_campaigns ||
      todayBoardReorderInProgress ||
      handle.disabled
    ) {
      event.preventDefault();
      return;
    }
    clearTodayBoardDropIndicators(table);
    row.classList.add("today-board-dragging");
    table.dataset.todayBoardDropHandled = "false";
    const baseOrder = getTodayBoardCampaignIds(table);
    todayBoardDragState = {
      campaignId: Number(row.dataset.campaignId),
      baseOrder,
      lastOrder: baseOrder.slice(),
      sourceIndex: baseOrder.indexOf(Number(row.dataset.campaignId)),
      destinationIndex: baseOrder.indexOf(Number(row.dataset.campaignId)),
    };
    handle.setAttribute("aria-grabbed", "true");
    const preview = createTodayBoardDragPreview(row);
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", row.dataset.campaignId);
      const bounds = row.getBoundingClientRect();
      if (typeof event.dataTransfer.setDragImage === "function") {
        event.dataTransfer.setDragImage(
          preview,
          Math.max(0, event.clientX - bounds.left),
          Math.max(0, Math.min(bounds.height / 2, event.clientY - bounds.top)),
        );
      }
    }
    event.stopPropagation();
  });
  table.addEventListener("dragover", (event) => {
    const targetRow = event.target?.closest?.("tbody tr.today-board-row");
    const draggingRow = table.querySelector("tbody tr.today-board-dragging");
    if (
      !draggingRow ||
      dashboardTableSortState.todays_campaigns ||
      todayBoardReorderInProgress
    ) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    // Keep the drop valid even after the dragged row has been moved under the
    // pointer. The last valid before/after destination remains authoritative.
    if (!targetRow || targetRow === draggingRow || !todayBoardDragState) return;
    const bounds = targetRow.getBoundingClientRect();
    const insertBefore = event.clientY < bounds.top + bounds.height / 2;
    const calculated = calculateTodayBoardDropOrder(
      todayBoardDragState.baseOrder,
      todayBoardDragState.campaignId,
      targetRow.dataset.campaignId,
      insertBefore,
    );
    if (!calculated) return;
    todayBoardDragState.lastOrder = calculated.order;
    todayBoardDragState.destinationIndex = calculated.destinationIndex;
    clearTodayBoardDropIndicators(table);
    targetRow.classList.add(
      insertBefore ? "today-board-drop-before" : "today-board-drop-after",
    );
    applyTodayBoardRowOrder(table, calculated.order);
  });
  table.addEventListener("drop", async (event) => {
    const draggingRow = table.querySelector("tbody tr.today-board-dragging");
    if (!draggingRow) return;
    event.preventDefault();
    event.stopPropagation();
    table.dataset.todayBoardDropHandled = "true";
    const campaignId = draggingRow.dataset.campaignId;
    const campaignIds = todayBoardDragState?.campaignId === Number(campaignId)
      ? todayBoardDragState.lastOrder.slice()
      : getTodayBoardCampaignIds(table);
    clearTodayBoardDropIndicators(table);
    draggingRow.querySelector(".today-board-drag-handle")?.setAttribute("aria-grabbed", "false");
    draggingRow.classList.remove("today-board-dragging");
    await persistTodayBoardOrder(campaignIds, campaignId);
  });
  table.addEventListener("dragend", (event) => {
    const handle = event.target?.closest?.(".today-board-drag-handle")
      || table.querySelector("tr.today-board-dragging .today-board-drag-handle");
    if (handle) handle.setAttribute("aria-grabbed", "false");
    table.querySelector("tbody tr.today-board-dragging")?.classList.remove("today-board-dragging");
    clearTodayBoardDropIndicators(table);
    clearTodayBoardDragPreview();
    delete table.dataset.todayBoardDragArmed;
    todayBoardDragState = null;
    const dropped = table.dataset.todayBoardDropHandled === "true";
    delete table.dataset.todayBoardDropHandled;
    if (!dropped) renderTodaysCampaigns();
  });

  document.getElementById("today-board-custom-order")?.addEventListener(
    "click",
    () => renderTodaysCampaigns(),
  );
  document.getElementById("today-board-move-up")?.addEventListener(
    "click",
    () => moveSelectedTodayBoardCampaign(table, -1),
  );
  document.getElementById("today-board-move-down")?.addEventListener(
    "click",
    () => moveSelectedTodayBoardCampaign(table, 1),
  );
  document.getElementById("today-board-reset")?.addEventListener(
    "click",
    resetTodayBoard,
  );
  document.getElementById("today-board-review-save")?.addEventListener(
    "click",
    reviewTodayBoardActivity,
  );
  document.getElementById("today-board-set-all-dates")?.addEventListener(
    "click",
    setAllTodayBoardDates,
  );
  document.getElementById("today-board-activity-close")?.addEventListener(
    "click",
    closeTodayBoardActivityModal,
  );
  document.getElementById("today-board-activity-cancel")?.addEventListener(
    "click",
    closeTodayBoardActivityModal,
  );
  document.getElementById("today-board-activity-confirm")?.addEventListener(
    "click",
    confirmTodayBoardActivity,
  );
  return table;
}

async function postTodayBoardRequest(url, payload = {}) {
  const csrfToken = await getTodayBoardCsrfToken();
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": csrfToken,
    },
    body: JSON.stringify(payload),
  });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || "Today board update failed.");
    error.status = response.status;
    error.preview = data.preview;
    throw error;
  }
  return data;
}

async function moveSelectedTodayBoardCampaign(table, offset) {
  const campaignId = getTodayBoardSelectedCampaignId(table);
  if (!campaignId) {
    updateTodayBoardMoveControls(table);
    return;
  }
  await moveTodayBoardCampaign(table, campaignId, offset);
}

async function moveTodayBoardCampaign(table, campaignId, offset) {
  if (
    !table ||
    !campaignId ||
    dashboardTableSortState.todays_campaigns ||
    todayBoardReorderInProgress
  ) {
    updateTodayBoardMoveControls(table);
    return;
  }

  const rows = getTodayBoardRows(table);
  const row = rows.find((item) => item.dataset.campaignId === String(campaignId));
  const currentIndex = rows.indexOf(row);
  const nextIndex = currentIndex + offset;
  if (currentIndex < 0 || nextIndex < 0 || nextIndex >= rows.length) {
    updateTodayBoardMoveControls(table);
    return;
  }

  if (offset < 0) row.parentElement.insertBefore(row, rows[nextIndex]);
  else row.parentElement.insertBefore(rows[nextIndex], row);

  const selected = row.querySelector(".today-board-select");
  if (selected) selected.checked = true;
  await persistTodayBoardOrder(
    getTodayBoardRows(table).map((item) => Number(item.dataset.campaignId)),
    String(campaignId),
  );
}

function todayBoardDraftIsBlank(draft) {
  return !draft || (!String(draft.price || "").trim() && !String(draft.action_date || "").trim());
}

function todayBoardPriceValue(value) {
  const normalized = String(value ?? "").trim();
  if (!/^\d+$/.test(normalized)) return null;
  const price = Number(normalized);
  return Number.isSafeInteger(price) && price > 0 ? price : null;
}

function renderTodayBoardActionHint(sequence, currentPrice, enteredPrice) {
  const rawPrice = String(enteredPrice ?? "").trim();
  if (!rawPrice) return "";
  const price = todayBoardPriceValue(rawPrice);
  if (price === null) {
    return '<span class="today-board-action-error" title="Enter a positive whole-number price">Invalid</span>';
  }
  const current = Number(currentPrice);
  if (price > current) {
    return '<span class="today-board-action-error" title="New price must not be higher than the current price">Invalid</span>';
  }
  if (price < current) {
    return '<span class="today-board-action-label" title="Price Reduction">PR</span>';
  }
  if (Number(sequence) === 1) {
    return '<span class="today-board-action-label" title="First Follow-up">FFU</span>';
  }
  return '<span class="today-board-action-label" title="Follow-up">FU</span>';
}

function todayBoardDraftIsComplete(row) {
  const priceInput = row?.querySelector(".today-board-new-price");
  const dateInput = row?.querySelector(".today-board-action-date");
  if (!priceInput || !dateInput) return false;
  const price = todayBoardPriceValue(priceInput.value);
  const actionDate = String(dateInput.value || "").trim();
  if (price === null || !actionDate) return false;
  if (dateInput.min && actionDate < dateInput.min) return false;
  if (dateInput.max && actionDate > dateInput.max) return false;
  return true;
}

function updateTodayBoardDraftFromRow(row) {
  if (!row?.dataset.campaignId) return;
  const price = row.querySelector(".today-board-new-price")?.value || "";
  const actionDate = row.querySelector(".today-board-action-date")?.value || "";
  const draft = { price: price.trim(), action_date: actionDate.trim() };
  if (todayBoardDraftIsBlank(draft)) {
    todayBoardDrafts.delete(String(row.dataset.campaignId));
  } else {
    todayBoardDrafts.set(String(row.dataset.campaignId), draft);
  }
  updateTodayBoardDraftControls(document.getElementById("todays-campaigns-table"));
}

function updateTodayBoardDraftControls(table) {
  const rows = getTodayBoardRows(table);
  rows.forEach((row) => {
    const priceInput = row.querySelector(".today-board-new-price");
    const dateInput = row.querySelector(".today-board-action-date");
    const actionHint = row.querySelector(".today-board-action-hint");
    const saveButton = row.querySelector(".today-board-save");
    if (!priceInput || !dateInput) return;
    if (actionHint) {
      actionHint.innerHTML = renderTodayBoardActionHint(
        row.dataset.sortSequence,
        row.dataset.sortCurrentPrice,
        priceInput.value,
      );
    }
    const priceValid = todayBoardPriceValue(priceInput.value) !== null;
    const dateValue = String(dateInput.value || "").trim();
    const dateValid = Boolean(
      dateValue &&
      (!dateInput.min || dateValue >= dateInput.min) &&
      (!dateInput.max || dateValue <= dateInput.max),
    );
    priceInput.setAttribute("aria-invalid", priceValueIsInvalid(priceInput.value) ? "true" : "false");
    dateInput.setAttribute("aria-invalid", dateValue && !dateValid ? "true" : "false");
    if (saveButton) {
      saveButton.disabled = todayBoardActivityInProgress || !priceValid || !dateValid;
    }
  });

  const draftCount = todayBoardDrafts.size;
  const draftCountElement = document.getElementById("today-board-draft-count");
  if (draftCountElement) draftCountElement.textContent = String(draftCount);
  const reviewButton = document.getElementById("today-board-review-save");
  if (reviewButton) {
    reviewButton.disabled = todayBoardActivityInProgress || draftCount === 0;
  }
}

function priceValueIsInvalid(value) {
  const raw = String(value || "").trim();
  return Boolean(raw) && todayBoardPriceValue(raw) === null;
}

function todayBoardDraftPayload() {
  return Array.from(todayBoardDrafts.entries()).map(([campaignId, draft]) => ({
    campaign_id: Number(campaignId),
    price: draft.price,
    action_date: draft.action_date,
  }));
}

async function getTodayBoardCsrfToken() {
  if (todayBoardCsrfToken) return todayBoardCsrfToken;
  const response = await fetch("/api/csrf-token", { cache: "no-store" });
  const data = await response.json();
  if (!response.ok || !data.csrf_token) {
    throw new Error(data.error || "Unable to prepare the activity update.");
  }
  todayBoardCsrfToken = data.csrf_token;
  return todayBoardCsrfToken;
}

function todayBoardActivityPreviewRowMarkup(row) {
  const errors = Array.isArray(row.errors) ? row.errors : [];
  const validation = row.ready
    ? '<span class="today-board-preview-ready">Ready</span>'
    : `<span class="today-board-preview-error">${errors.map(escapeDashboardHtml).join(" ") || "Needs attention"}</span>`;
  const sequence = row.sequence_before == null
    ? "—"
    : `S${escapeDashboardHtml(row.sequence_before)} → S${escapeDashboardHtml(row.sequence_after)}`;
  const price = row.current_price == null
    ? "—"
    : `$${escapeDashboardHtml(row.current_price)} → $${escapeDashboardHtml(row.new_price)}`;
  return `<tr class="${row.ready ? "today-board-preview-row-ready" : "today-board-preview-row-error"}">
    <td>${escapeDashboardHtml(row.domain)}</td>
    <td title="${escapeDashboardHtml(row.action_label)}">${escapeDashboardHtml(row.action_short_label || "—")}</td>
    <td>${escapeDashboardHtml(row.action_date || "—")}</td>
    <td>${sequence}</td>
    <td>${price}</td>
    <td>${validation}</td>
  </tr>`;
}

function showTodayBoardActivityPreview(data, messageOverride = "") {
  todayBoardActivityPreviewToken = data.preview_token || null;
  todayBoardActivityPreviewRows = Array.isArray(data.rows) ? data.rows : [];
  const body = document.getElementById("today-board-activity-preview-body");
  if (body) {
    body.innerHTML = todayBoardActivityPreviewRows.length
      ? todayBoardActivityPreviewRows.map(todayBoardActivityPreviewRowMarkup).join("")
      : '<tr><td colspan="6">No drafted rows.</td></tr>';
  }
  const message = document.getElementById("today-board-activity-message");
  if (message) message.textContent = messageOverride || data.message || "";
  const confirmButton = document.getElementById("today-board-activity-confirm");
  if (confirmButton) confirmButton.disabled = !data.can_update || todayBoardActivityInProgress;
  const modal = document.getElementById("today-board-activity-modal");
  if (modal) modal.hidden = false;
  if (confirmButton && data.can_update) confirmButton.focus();
}

function closeTodayBoardActivityModal() {
  const modal = document.getElementById("today-board-activity-modal");
  if (modal) modal.hidden = true;
  todayBoardActivityPreviewToken = null;
  todayBoardActivityPreviewRows = [];
  const reviewButton = document.getElementById("today-board-review-save");
  if (reviewButton) reviewButton.focus();
}

async function reviewTodayBoardActivity() {
  const rows = todayBoardDraftPayload();
  if (!rows.length || todayBoardActivityInProgress) return;
  todayBoardActivityInProgress = true;
  updateTodayBoardDraftControls(document.getElementById("todays-campaigns-table"));
  try {
    const data = await postTodayBoardRequest(
      "/api/dashboard/todays-campaigns/activity/preview",
      { rows },
    );
    showTodayBoardActivityPreview(data);
  } catch (error) {
    if (typeof showToast === "function") showToast(error.message, "error");
  } finally {
    todayBoardActivityInProgress = false;
    updateTodayBoardDraftControls(document.getElementById("todays-campaigns-table"));
    const confirmButton = document.getElementById("today-board-activity-confirm");
    if (confirmButton && todayBoardActivityPreviewToken) {
      confirmButton.disabled = false;
    }
  }
}

async function confirmTodayBoardActivity() {
  if (!todayBoardActivityPreviewToken || todayBoardActivityInProgress) return;
  todayBoardActivityInProgress = true;
  const confirmButton = document.getElementById("today-board-activity-confirm");
  if (confirmButton) {
    confirmButton.disabled = true;
    confirmButton.textContent = "Saving…";
  }
  try {
    const result = await postTodayBoardRequest(
      "/api/dashboard/todays-campaigns/activity",
      { preview_token: todayBoardActivityPreviewToken },
    );
    const savedIds = Array.isArray(result.campaign_ids)
      ? result.campaign_ids
      : todayBoardActivityPreviewRows.map((row) => row.campaign_id);
    savedIds.forEach((campaignId) => todayBoardDrafts.delete(String(campaignId)));
    closeTodayBoardActivityModal();
    if (typeof showToast === "function") {
      showToast(`${result.updated_count} campaign${result.updated_count === 1 ? "" : "s"} updated.`);
    }
    await refreshDashboard();
  } catch (error) {
    if (error?.status === 409 && error.preview) {
      showTodayBoardActivityPreview(error.preview, error.message);
    } else if (typeof showToast === "function") {
      showToast(error.message, "error");
    }
  } finally {
    todayBoardActivityInProgress = false;
    if (confirmButton) {
      confirmButton.textContent = "Confirm Updates";
      confirmButton.disabled = !todayBoardActivityPreviewToken;
    }
    updateTodayBoardDraftControls(document.getElementById("todays-campaigns-table"));
  }
}

async function saveTodayBoardRow(button) {
  const row = button.closest("tr.today-board-row");
  if (!row || todayBoardActivityInProgress) return;
  updateTodayBoardDraftFromRow(row);
  if (!todayBoardDraftIsComplete(row)) return;
  const status = row.querySelector(".today-board-save-status");
  todayBoardActivityInProgress = true;
  button.disabled = true;
  if (status) status.textContent = "Saving…";
  try {
    const preview = await postTodayBoardRequest(
      "/api/dashboard/todays-campaigns/activity/preview",
      { rows: todayBoardDraftPayload().filter((item) => String(item.campaign_id) === String(row.dataset.campaignId)) },
    );
    if (!preview.can_update || !preview.preview_token) {
      throw new Error(preview.rows?.[0]?.errors?.join(" ") || preview.message || "This activity is not ready to save.");
    }
    const result = await postTodayBoardRequest(
      "/api/dashboard/todays-campaigns/activity",
      { preview_token: preview.preview_token },
    );
    todayBoardDrafts.delete(String(row.dataset.campaignId));
    if (status) status.textContent = "Saved";
    if (typeof showToast === "function") showToast("Campaign activity recorded.");
    await refreshDashboard();
  } catch (error) {
    if (status) status.textContent = "Not saved";
    if (typeof showToast === "function") showToast(error.message, "error");
  } finally {
    todayBoardActivityInProgress = false;
    updateTodayBoardDraftControls(document.getElementById("todays-campaigns-table"));
  }
}

function setAllTodayBoardDates() {
  const dateInput = document.getElementById("today-board-all-date");
  const value = dateInput?.value || "";
  if (!value) {
    if (typeof showToast === "function") showToast("Choose a date first.", "error");
    return;
  }
  let updated = 0;
  getTodayBoardRows(document.getElementById("todays-campaigns-table")).forEach((row) => {
    const input = row.querySelector(".today-board-action-date");
    if (!input || input.value) return;
    if (input.min && value < input.min || input.max && value > input.max) return;
    input.value = value;
    updateTodayBoardDraftFromRow(row);
    updated += 1;
  });
  updateTodayBoardDraftControls(document.getElementById("todays-campaigns-table"));
  if (typeof showToast === "function") {
    showToast(updated ? `Set ${updated} blank action date${updated === 1 ? "" : "s"}.` : "No blank dates were changed.", updated ? "success" : "error");
  }
}

function todayBoardHasDrafts() {
  return todayBoardDrafts.size > 0;
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("beforeunload", (event) => {
    if (!todayBoardHasDrafts()) return;
    event.preventDefault();
    event.returnValue = "You have unsaved Today Board activity drafts.";
  });
}

async function renderTodaysCampaigns() {
  const table = initializeTodayBoardTable();
  const container = table?.querySelector("tbody");
  if (!container) return;
  const renderVersion = ++todayBoardRenderVersion;

  try {
    const response = await fetch("/api/dashboard/todays-campaigns", {
      cache: "no-store",
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Unable to load Today board.");
    if (renderVersion !== todayBoardRenderVersion) return;

    resetTodayBoardSort(table);
    container.innerHTML = data.map((campaign) => {
      const domain = escapeDashboardHtml(campaign.domain);
      const emails = campaign.emails || [];
      const sharedEmails = campaign.shared_emails || [];
      const encodedDomain = encodeURIComponent(campaign.domain || "");
      const checked = campaign.is_done ? " checked" : "";
      const doneClass = campaign.is_done ? " today-board-done" : "";
      const draft = todayBoardDrafts.get(String(campaign.campaign_id)) || {
        price: "",
        action_date: "",
      };
      const price = escapeDashboardHtml(draft.price);
      const actionDate = escapeDashboardHtml(draft.action_date);
      const actionHint = renderTodayBoardActionHint(
        campaign.sequence,
        campaign.current_price,
        draft.price,
      );
      const dateMin = escapeDashboardHtml(campaign.action_date_min || "");
      const dateMax = escapeDashboardHtml(campaign.action_date_max || "");
      const emailMarkup = emails.length
        ? Array.from({ length: Math.ceil(emails.length / 6) }, (_, lineIndex) => {
            const line = emails
              .slice(lineIndex * 6, lineIndex * 6 + 6)
              .map((code) => `<span class="today-board-email-code">${escapeDashboardHtml(code)}</span>`)
              .join(", ");
            return `${line}${lineIndex < Math.ceil(emails.length / 6) - 1 ? ", <br>" : ""}`;
          }).join("")
        : "—";
      const sharedEmailMarkup = sharedEmails.length
        ? `<span class="today-board-shared-email-summary" title="Shared email accounts: ${escapeDashboardHtml(sharedEmails.join(", "))}" aria-label="${escapeDashboardHtml(`${sharedEmails.length} shared email accounts: ${sharedEmails.join(", ")}`)}">${sharedEmails.length}</span>`
        : "—";
      return `
        <tr class="today-board-row${doneClass}"
          data-campaign-id="${campaign.campaign_id}"
          data-sort-domain="${domain}"
          data-sort-status="${escapeDashboardHtml(campaign.status)}"
          data-sort-sequence="${campaign.sequence ?? ""}"
          data-sort-current-price="${campaign.current_price ?? ""}"
          data-sort-emails="${escapeDashboardHtml(emails.join(", "))}"
          data-sort-shared-emails="${escapeDashboardHtml(sharedEmails.join(", "))}"
        >
          <td class="today-board-drag-cell">
          <button type="button" class="today-board-drag-handle" tabindex="0" aria-label="Drag to reorder ${domain}" aria-keyshortcuts="ArrowUp ArrowDown" aria-grabbed="false" title="Drag to reorder">⠿</button>
          </td>
          <td class="today-board-select-cell"><input class="today-board-select" type="radio" name="today-board-selection" value="${campaign.campaign_id}" aria-label="Select ${domain} for reordering"></td>
          <td><input class="today-board-done-checkbox" type="checkbox"${checked} aria-label="Mark ${domain} as done"></td>
          <td class="dashboard-domain-cell"><a class="today-board-domain" href="/domains?history_id=${campaign.campaign_id}&domain=${encodedDomain}" target="_blank" rel="noopener noreferrer">${domain}</a></td>
          <td class="today-board-status-cell">${renderDashboardStatus(campaign.status)}</td>
          <td class="today-board-sequence-cell">${escapeDashboardHtml(campaign.sequence)}</td>
          <td class="today-board-current-price-cell">$${escapeDashboardHtml(campaign.current_price)}</td>
          <td class="today-board-new-price-cell">
            <label class="sr-only" for="today-board-price-${campaign.campaign_id}">New price for ${domain}</label>
            <input id="today-board-price-${campaign.campaign_id}" class="today-board-new-price" type="number" inputmode="numeric" min="1" step="1" value="${price}" placeholder="Price" aria-describedby="today-board-action-${campaign.campaign_id}">
          </td>
          <td class="today-board-action-date-cell">
            <label class="sr-only" for="today-board-date-${campaign.campaign_id}">Action date for ${domain}</label>
            <input id="today-board-date-${campaign.campaign_id}" class="today-board-action-date" type="date" min="${dateMin}" max="${dateMax}" value="${actionDate}">
          </td>
          <td class="today-board-action-cell"><span id="today-board-action-${campaign.campaign_id}" class="today-board-action-hint">${actionHint}</span></td>
          <td class="today-board-email-cell" data-email-count="${emails.length}">${emailMarkup}</td>
          <td class="today-board-shared-email-cell">${sharedEmailMarkup}</td>
          <td class="today-board-actions-cell"><div class="today-board-row-actions"><button type="button" class="btn btn-primary btn-compact today-board-save" disabled>Save</button><button type="button" class="today-board-unreserve" aria-label="Unreserve" title="Unreserve">↩</button><button type="button" class="today-board-remove" aria-label="Remove ${domain} from Today board" title="Remove from Today board">×</button><span class="today-board-save-status" role="status" aria-live="polite"></span></div></td>
        </tr>`;
    }).join("");
    updateTodayBoardDraftControls(table);
    updateTodayBoardSortControls(table);
  } catch (error) {
    if (renderVersion !== todayBoardRenderVersion) return;
    container.innerHTML = `<tr><td colspan="13" class="dashboard-error">${escapeDashboardHtml(error.message)}</td></tr>`;
  }
}

async function updateTodayBoardDone(checkbox) {
  const campaignId = checkbox.closest("tr")?.dataset.campaignId;
  if (!campaignId) return;
  const done = checkbox.checked;
  checkbox.disabled = true;
  try {
    await postTodayBoardRequest(
      `/api/dashboard/todays-campaigns/${campaignId}/done`,
      { is_done: done },
    );
    checkbox.closest("tr")?.classList.toggle("today-board-done", done);
    if (typeof showToast === "function") {
      showToast(done ? "Marked done for today." : "Done mark cleared.");
    }
  } catch (error) {
    checkbox.checked = !done;
    if (typeof showToast === "function") showToast(error.message, "error");
  } finally {
    checkbox.disabled = false;
  }
}

async function persistTodayBoardOrder(campaignIds, focusCampaignId = null) {
  const focusHandle = () => {
    if (!focusCampaignId) return;
    document
      .querySelector(`#todays-campaigns-table tr[data-campaign-id="${focusCampaignId}"] .today-board-drag-handle`)
      ?.focus();
  };
  if (todayBoardReorderInProgress) return;
  todayBoardReorderInProgress = true;
  // Invalidate any GET that began before the user committed this new order.
  todayBoardRenderVersion += 1;
  updateTodayBoardSortControls(document.getElementById("todays-campaigns-table"));
  try {
    const responseData = await postTodayBoardRequest(
      "/api/dashboard/todays-campaigns/reorder",
      { campaign_ids: campaignIds },
    );
    const confirmedOrder = Array.isArray(responseData.entries)
      ? responseData.entries.map((entry) => Number(entry.campaign_id))
      : [];
    if (confirmedOrder.join(",") !== campaignIds.join(",")) {
      throw new Error("Today board reorder was not confirmed by the server.");
    }
    await renderTodaysCampaigns();
    const selected = document.querySelector(
      `#todays-campaigns-table .today-board-select[value="${focusCampaignId}"]`,
    );
    if (selected) selected.checked = true;
    focusHandle();
  } catch (error) {
    if (typeof showToast === "function") showToast(error.message, "error");
    await renderTodaysCampaigns();
    const selected = document.querySelector(
      `#todays-campaigns-table .today-board-select[value="${focusCampaignId}"]`,
    );
    if (selected) selected.checked = true;
    focusHandle();
  } finally {
    todayBoardReorderInProgress = false;
    updateTodayBoardSortControls(document.getElementById("todays-campaigns-table"));
  }
}

async function removeTodayBoardEntry(button) {
  const row = button.closest("tr");
  const campaignId = row?.dataset.campaignId;
  const domain = row?.querySelector(".today-board-domain")?.textContent || "this campaign";
  const draftWarning = todayBoardDrafts.has(String(campaignId))
    ? " Any unsaved activity for this campaign will be discarded."
    : "";
  if (!campaignId || !window.confirm(`Remove ${domain} from today's board only? Its reservation will remain unchanged.${draftWarning}`)) return;

  row.remove();
  const table = document.getElementById("todays-campaigns-table");
  updateTodayBoardDragHandles(table);
  try {
    await postTodayBoardRequest(
      `/api/dashboard/todays-campaigns/${campaignId}/remove`,
    );
    todayBoardDrafts.delete(String(campaignId));
    updateTodayBoardDraftControls(table);
    if (typeof showToast === "function") showToast("Removed from Today board. Reservation unchanged.");
  } catch (error) {
    if (typeof showToast === "function") showToast(error.message, "error");
    await renderTodaysCampaigns();
  }
}

async function unreserveTodayBoardEntry(button) {
  const row = button.closest("tr");
  const campaignId = row?.dataset.campaignId;
  const domain = row?.querySelector(".today-board-domain")?.textContent || "this campaign";
  const draftWarning = todayBoardDrafts.has(String(campaignId))
    ? " Any unsaved activity for this campaign will be discarded."
    : "";
  if (!campaignId || !window.confirm(`Unreserve ${domain}? This will remove its current reservation and free the reserved email allocation.${draftWarning}`)) return;

  button.disabled = true;
  try {
    await unreserveCampaign(campaignId);
    todayBoardDrafts.delete(String(campaignId));
    row.remove();
    const table = document.getElementById("todays-campaigns-table");
    updateTodayBoardSortControls(table);
    await Promise.all([renderTodaysCampaigns(), updateReservationBoard()]);
    if (typeof showToast === "function") showToast("Unreserved. Reservation board updated.");
  } catch (error) {
    if (typeof showToast === "function") showToast(error.message || "Unable to unreserve campaign.", "error");
    await renderTodaysCampaigns();
  } finally {
    button.disabled = false;
  }
}

async function resetTodayBoard() {
  const draftWarning = todayBoardHasDrafts()
    ? " Unsaved activity drafts will be discarded."
    : "";
  const confirmation = `This resets only today's board order, Done state, and Today-only removals. Campaigns and reservations are not changed.${draftWarning}`;
  if (!window.confirm(confirmation)) return;

  const button = document.getElementById("today-board-reset");
  if (button) button.disabled = true;
  try {
    await postTodayBoardRequest("/api/dashboard/todays-campaigns/reset");
    todayBoardDrafts.clear();
    await renderTodaysCampaigns();
    if (typeof showToast === "function") showToast("Today board reset.");
  } catch (error) {
    if (typeof showToast === "function") showToast(error.message, "error");
  } finally {
    if (button) button.disabled = false;
  }
}

function reservationBoardStatePresentation(state) {
  if (state === "AVAILABLE") return { className: "available", label: "Unreserved" };
  if (state === "RESERVED") return { className: "reserved", label: state };
  if (state === "USED") return { className: "used", label: state };
  if (state === "COMPLETED_TODAY") return { className: "completed-today", label: state.replace("_", " ") };
  if (state === "DISABLED") return { className: "disabled", label: state };
  return { className: "", label: String(state || "").replace("_", " ") };
}

async function updateReservationBoard() {
  const res = await fetch("/api/dashboard/reservation-board");
  const data = await res.json();
  const list = document.getElementById("email-accounts-list");
  if (!list) return;
  list.innerHTML = data
    .map((acc) => {
      const presentation = reservationBoardStatePresentation(acc.state);
      const code = escapeDashboardHtml(acc.code);
      const stateLabel = escapeDashboardHtml(presentation.label);
      const count = escapeDashboardHtml(acc.count ?? 0);
      const limit = escapeDashboardHtml(acc.limit ?? 0);
      const reservedDomains = acc.state === "RESERVED" && Array.isArray(acc.reserved_domains)
        ? acc.reserved_domains.map((domain) => String(domain ?? ""))
        : [];
      const visibleDomains = reservedDomains.slice(0, 2);
      const additionalDomains = reservedDomains.slice(2);
      const reservedDomainNames = escapeDashboardHtml(reservedDomains.join(", "));
      const domainMarkup = visibleDomains.length
        ? `<div class="reservation-board-domains" role="list" aria-label="Reserved domains" title="Reserved domains: ${reservedDomainNames}">
            ${visibleDomains.map((domain) => {
              const fullDomain = escapeDashboardHtml(domain);
              return `<span class="reservation-board-domain" role="listitem" title="${fullDomain}" aria-label="${fullDomain}">${fullDomain}</span>`;
            }).join("")}
            ${additionalDomains.length ? (() => {
              const additionalNames = escapeDashboardHtml(additionalDomains.join(", "));
              const additionalLabel = `${additionalDomains.length} more domains: ${additionalNames}`;
              return `<span class="reservation-board-domain reservation-board-more" title="Additional domains: ${additionalNames}" aria-label="${escapeDashboardHtml(additionalLabel)}">+${additionalDomains.length} more</span>`;
            })() : ""}
          </div>`
        : `<div class="reservation-board-domains" aria-hidden="true"></div>`;
      const cardAriaLabel = `${code}: ${stateLabel}, capacity ${count} of ${limit}${reservedDomains.length ? `, reserved domains: ${reservedDomainNames}` : ""}`;
      const cardTitle = `${stateLabel}${reservedDomains.length ? ` — ${reservedDomainNames}` : ""}`;

      return `
        <div class="acc-item ${presentation.className}" role="group" aria-label="${cardAriaLabel}" title="${cardTitle}">
          <div class="reservation-board-header">
            <strong class="reservation-board-code" title="${code}">${code}</strong>
            <div class="reservation-board-meta">
              <span class="reservation-board-state sr-only" title="${stateLabel}">${stateLabel}</span>
              <span class="reservation-board-count" title="Capacity: ${count} of ${limit}" aria-label="Capacity ${count} of ${limit}">${count}/${limit}</span>
            </div>
          </div>
          ${domainMarkup}
        </div>`;
    })
    .join("");
}

async function reserveFromDashboardButton(button, campaignId) {
  const originalText = button.textContent;
  const originalDisabled = button.disabled;
  button.disabled = true;
  button.textContent = "Reserving...";

  try {
    const response = await fetch(`/api/campaigns/${campaignId}/reservation`, {
      method: "POST",
    });
    let payload = {};
    try {
      payload = await response.json();
    } catch (_error) {
      // Keep the user-facing error useful when the server returned HTML/text.
    }
    if (!response.ok) {
      const details = Array.isArray(payload.details)
        ? payload.details.join("\n")
        : payload.error;
      throw new Error(details || `Unable to reserve campaign (${response.status}).`);
    }

    // The refreshed server response is authoritative for the new button state.
    await refreshDashboard();
  } catch (error) {
    button.disabled = originalDisabled;
    button.textContent = originalText;
    alert(error && error.message ? error.message : "Unable to reserve campaign.");
  }
}

async function unreserveCampaign(campaignId) {
  const response = await fetch(`/api/campaigns/${campaignId}/reservation`, {
    method: "DELETE",
  });
  const result = await response.json();
  if (!response.ok) {
    throw new Error(result.error || "Unable to unreserve campaign.");
  }
  return result;
}

function attachDashboardReservationActions(container) {
  if (!container) return;
  container.querySelectorAll("button.dashboard-reservation-button[data-action]").forEach((button) => {
    button.onclick = async (event) => {
      const clicked = event.currentTarget;
      const action = clicked.dataset.action;
      const campaignId = clicked.dataset.campaignId;
      if (action === "reserve") {
        await reserveFromDashboardButton(clicked, campaignId);
        return;
      }
      if (action !== "unreserve") return;

      clicked.disabled = true;
      try {
        await unreserveCampaign(campaignId);
        await refreshDashboard();
      } catch (error) {
        alert(error.message || "Unable to unreserve campaign.");
        clicked.disabled = false;
      }
    };
  });
}

function escapeDashboardHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderDashboardDomain(domain) {
  const value = domain == null || domain === "" ? "—" : String(domain);
  const escapedValue = escapeDashboardHtml(value);
  return `<span class="dashboard-domain-value" title="${escapedValue}" aria-label="${escapedValue}">${escapedValue}</span>`;
}

function renderDashboardEmailSummary(codes) {
  const values = Array.isArray(codes) ? codes.filter(Boolean) : [];
  if (values.length === 0) return '<span class="compact-email-list">—</span>';
  const full = values.join(", ");
  return `<span class="compact-email-list" title="${full}" aria-label="Operational emails: ${full}">${full}</span>`;
}

function renderDashboardLastContact(campaign) {
  const days = campaign.days_since_last_contact;
  const date = campaign.last_contact_date;
  if (days == null) return '<span class="dashboard-muted">—</span>';
  const title = date ? ` title="${date}"` : "";
  return `<span class="last-contact"${title}>${days}d</span>`;
}

function renderDashboardActionAge(campaign) {
  const days = campaign.days_since_action;
  const date = campaign.latest_action_date;
  if (days == null) return '<span class="dashboard-muted">—</span>';
  const title = date
    ? ` title="Last worked ${escapeDashboardHtml(date)}"`
    : "";
  const label = days === 0 ? "Today" : `${days}d ago`;
  return `<span class="last-contact"${title}>${label}</span>`;
}

function renderDashboardExpiry(campaign) {
  const days = campaign.days_until_expiry;
  const expiry = campaign.expiry_date;
  const severity = campaign.expiry_severity || "neutral";
  if (days == null) return '<span class="expiry-neutral">—</span>';
  const title = expiry ? ` title="${expiry}"` : "";
  return `<span class="expiry-${severity}"${title}>${days}d</span>`;
}

function renderDashboardDays(value, label = "") {
  if (value == null) return '<span class="dashboard-muted">—</span>';
  const title = label
    ? ` title="${escapeDashboardHtml(`${label}: ${value} days`)}"`
    : "";
  return `<span class="dashboard-day-value"${title}>${value}d</span>`;
}

function renderDashboardStatus(status) {
  const normalized = String(status || "").toUpperCase();
  const labels = {
    ACTIVE: "Active",
    RESTING: "Resting",
    DORMANT: "Dormant",
  };
  const fullLabel = labels[normalized];
  if (!fullLabel) return '<span class="dashboard-muted">—</span>';
  const abbreviation = normalized.charAt(0);
  return `<span class="dashboard-status-badge" title="${fullLabel}" aria-label="${fullLabel}">${abbreviation}</span>`;
}

function renderDashboardTemperature(temperature, label, emoji, symbolOnly = false) {
  const normalized = String(temperature || "NOT_STARTED").toUpperCase();
  const fallbackLabels = {
    HOT: "Hot",
    TEPID: "Tepid",
    COOLING: "Cooling",
    READY: "Ready",
    NOT_STARTED: "Not started",
  };
  const text = label || fallbackLabels[normalized] || "Not started";
  const icon = emoji || "";
  const display = symbolOnly ? icon : `${icon} ${text}`;
  return `<span class="dashboard-temperature temperature-${normalized.toLowerCase()}" title="${text}" aria-label="${text}">${display}</span>`;
}

function renderDashboardSequence(sequence) {
  if (sequence == null) return '<span class="dashboard-muted">—</span>';
  return `<span class="sequence-badge">S${sequence}</span>`;
}

function renderDashboardPriceProgression(progression, progressionItems = []) {
  const items = Array.isArray(progressionItems) ? progressionItems : [];
  const rawValue = progression || "";
  if (!rawValue && items.length === 0) {
    return '<span class="compact-price-progression">—</span>';
  }

  const value = items.length > 0
    ? items.map((item) => (item.price == null ? "—" : item.price)).join(" › ")
    : String(rawValue)
        .split(" › ")
        .map((item) => item.replace(/^[NP](?=\d)/, ""))
        .join(" › ");
  const tooltip = items.length > 0
    ? items
        .map((item) => {
          const sequence = item.sequence == null ? "Unsequenced" : `S${item.sequence}`;
          const action = item.action_type || "Unknown action";
          const price = item.price == null ? "—" : `$${item.price}`;
          const date = item.action_date ? ` (${item.action_date})` : "";
          return `${sequence}: ${price} — ${action}${date}`;
        })
        .join("\n")
    : `Price progression: ${rawValue}`;
  return `<span class="compact-price-progression" title="${tooltip}" aria-label="Price progression: ${value}">${value}</span>`;
}

function renderDashboardRowActions(actions) {
  return `<div class="dashboard-row-actions">${actions || ""}</div>`;
}

function renderSuggestedWork() {
  const categories = [
    { id: "first-followup", action: "First Follow-up" },
    { id: "normal-followup", action: "Normal Follow-up" },
  ];

  // Custom renderer for first-followup to use API data
  const renderFirstFollowups = async () => {
    const container = document.getElementById("first-followup");
    const count = document.getElementById("first-followup-count");
    if (!container) return;

    const res = await fetch("/api/dashboard/first-follow-ups");
    const data = await res.json();
    if (count) count.textContent = getFollowupResultCount(data);

    container.innerHTML = `
      <h4>Due</h4>
      <div class="table-container">${renderTable(data.due, false, "first_followup_due")}</div>
      <h4>Past Due</h4>
      <div class="table-container">${renderTable(data.past_due, false, "first_followup_past_due")}</div>
    `;
    setupDashboardSortableTable(
      container.querySelector('table[data-sort-table="first_followup_due"]'),
      "first_followup_due",
      followupSortColumns(),
    );
    setupDashboardSortableTable(
      container.querySelector('table[data-sort-table="first_followup_past_due"]'),
      "first_followup_past_due",
      followupSortColumns(),
    );

    attachDashboardReservationActions(container);
  };

  const getResButtons = (c) => {
    const res = c.reservation || { state: "Unreserved", reserved_by: null };
    const status = String(c.campaign_status || c.status || "").toUpperCase();
    let buttons = "";

    if (res.state === "Reserved" && res.reserved_by === c.domain) {
      buttons = `<button type="button" class="dashboard-reservation-button" data-action="reserve" data-campaign-id="${c.campaign_id}" title="Reserve campaign" aria-label="Reserve campaign" disabled>+</button><button type="button" class="dashboard-reservation-button" data-action="unreserve" data-campaign-id="${c.campaign_id}" title="Unreserve campaign" aria-label="Unreserve campaign">×</button>`;
    } else if (res.state === "Reserved") {
      buttons = `<button type="button" class="dashboard-reservation-button" data-action="reserve" data-campaign-id="${c.campaign_id}" title="Reserve campaign" aria-label="Reserve campaign" disabled>+</button><button type="button" class="dashboard-reservation-button" data-action="unreserve" data-campaign-id="${c.campaign_id}" title="Unreserve campaign" aria-label="Unreserve campaign" disabled>×</button><span aria-label="Reserved by another campaign" title="Reserved by another campaign">⚠</span>`;
    } else if (status === "DORMANT") {
      buttons = '<span class="dashboard-reservation-unavailable" title="Start the campaign before reserving it">Start first</span>';
    } else {
      buttons = `<button type="button" class="dashboard-reservation-button" data-action="reserve" data-campaign-id="${c.campaign_id}" title="Reserve campaign" aria-label="Reserve campaign">+</button><button type="button" class="dashboard-reservation-button" data-action="unreserve" data-campaign-id="${c.campaign_id}" title="Unreserve campaign" aria-label="Unreserve campaign" disabled>×</button>`;
    }

    return buttons;
  };

  const followupSortColumns = () => [
    { key: "domain", label: "Domain", type: "text", defaultDirection: "asc" },
    { key: "last_contact", label: "LC", sortLabel: "Sort by Last Contact", type: "date", defaultDirection: "desc", className: "dashboard-metric-column" },
    { key: "expiry", label: "Expiry", type: "number", defaultDirection: "asc", className: "dashboard-metric-column" },
    { key: "sequence", label: "Seq", type: "number", defaultDirection: "asc", className: "dashboard-metric-column" },
  ];

  const renderTable = (list, isNormal = false, tableId = "followup") => `
    <table class="dashboard-suggested-table dashboard-followup-table" data-sort-table="${tableId}">
      <thead>
        <tr>
          ${renderDashboardSortHeaders([followupSortColumns()[0]])}
          <th>Email Used</th>
          ${renderDashboardSortHeaders([followupSortColumns()[1], followupSortColumns()[2], followupSortColumns()[3]])}
          <th>Price Progression</th><th>Reserve</th><th>Rest</th>
        </tr>
      </thead>
      <tbody>
        ${list
          .map(
            (c) => `
        <tr data-sort-domain="${c.domain}" data-sort-days="${isNormal ? c.days_since_contact ?? "" : c.days_since_outreach ?? ""}"
          data-sort-last-contact="${c.last_contact_date || ""}"
          data-sort-expiry="${c.days_until_expiry ?? ""}"
          data-sort-sequence="${c.current_sequence ?? ""}">
          <td class="dashboard-domain-cell">${renderDashboardDomain(c.domain)}</td>
          <td class="dashboard-email-cell">${renderDashboardEmailSummary(c.operational_emails || c.emails_used)}</td>
          <td class="dashboard-metric-column">${renderDashboardLastContact(c)}</td>
          <td class="dashboard-metric-column">${renderDashboardExpiry(c)}</td>
          <td class="dashboard-metric-column">${renderDashboardSequence(c.current_sequence)}</td>
          <td class="dashboard-price-cell">${renderDashboardPriceProgression(c.price_progression, c.price_progression_items)}</td>
          <td class="dashboard-reservation-cell">${renderDashboardRowActions(getResButtons(c))}</td>
          <td class="dashboard-rest-cell">${c.resting_suggested ? '<span class="rest-suggested rest-indicator" title="Rest suggested" aria-label="Rest suggested">R</span>' : ""}</td>
        </tr>`,
          )
          .join("")}
      </tbody>
    </table>
  `;

  const renderRestingSuggestions = async () => {
    const container = document.getElementById("resting-suggestions");
    const count = document.getElementById("resting-suggestions-count");
    if (!container) return;

    container.innerHTML = "<p>Loading Resting suggestions...</p>";
    try {
      const response = await fetch("/api/dashboard/resting-suggestions");
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || "Unable to load Resting suggestions.");
      }

      const suggestions = data.suggestions || [];
      if (count) count.textContent = data.count ?? suggestions.length;
      if (suggestions.length === 0) {
        container.innerHTML =
          "<p>No active campaigns currently meet the Resting rules.</p>";
        return;
      }

      const columns = [
        { key: "domain", label: "Domain", type: "text", defaultDirection: "asc" },
        { key: "status", label: "Status", type: "text", defaultDirection: "asc", className: "dashboard-status-cell" },
        { key: "last_contact", label: "LC", sortLabel: "Sort by Last Contact", type: "date", defaultDirection: "asc", className: "dashboard-metric-column" },
        { key: "known_activity_age", label: "Known Activity", type: "number", defaultDirection: "desc", className: "dashboard-metric-column" },
        { key: "expiry", label: "Expiry", type: "date", defaultDirection: "asc", className: "dashboard-metric-column" },
        { key: "sequence", label: "Seq", type: "number", defaultDirection: "asc", className: "dashboard-metric-column" },
      ];

      container.innerHTML = `
        <div class="table-container">
          <table class="dashboard-suggested-table dashboard-resting-table" data-sort-table="resting_suggestions">
            <thead>
              <tr>
                ${renderDashboardSortHeaders(columns.slice(0, 2))}
                <th>Email Used</th>
                ${renderDashboardSortHeaders(columns.slice(2))}
                <th>Price Progression</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              ${suggestions
                .map(
                  (campaign) => `
                <tr
                  data-sort-domain="${campaign.domain}"
                  data-sort-status="${campaign.status || ""}"
                  data-sort-sequence="${campaign.eligibility_metrics.current_sequence ?? ""}"
                  data-sort-last-contact="${campaign.last_contact_date || ""}"
                  data-sort-known-activity-age="${campaign.eligibility_metrics.known_activity_age_days ?? ""}"
                  data-sort-expiry="${campaign.expiry_date || ""}"
                >
                  <td class="dashboard-domain-cell">${renderDashboardDomain(campaign.domain)}</td>
                  <td class="dashboard-status-cell">${renderDashboardStatus(campaign.status || "ACTIVE")}</td>
                  <td class="dashboard-email-cell">${renderDashboardEmailSummary(campaign.operational_emails)}</td>
                  <td class="dashboard-metric-column">${renderDashboardLastContact({
                    last_contact_date: campaign.last_contact_date,
                    days_since_last_contact: campaign.eligibility_metrics.days_since_last_contact,
                  })}</td>
                  <td class="dashboard-metric-column">${renderDashboardDays(campaign.eligibility_metrics.known_activity_age_days, "Known activity age")}</td>
                  <td class="dashboard-metric-column">${renderDashboardExpiry(campaign)}</td>
                  <td class="dashboard-metric-column">${renderDashboardSequence(campaign.current_sequence)}</td>
                  <td class="dashboard-price-cell">${renderDashboardPriceProgression(campaign.price_progression, campaign.price_progression_items)}</td>
                  <td class="dashboard-actions-cell">${renderDashboardRowActions(`${getResButtons(campaign)}<button type="button" class="dashboard-rest-action" data-action="rest" data-campaign-id="${campaign.campaign_id}" data-domain="${campaign.domain}" title="Move to Resting" aria-label="Move to Resting">R</button>`)}</td>
                </tr>`,
                )
                .join("")}
            </tbody>
          </table>
        </div>
      `;

      setupDashboardSortableTable(
        container.querySelector('table[data-sort-table="resting_suggestions"]'),
        "resting_suggestions",
        columns,
      );
      attachDashboardReservationActions(container);

      container.querySelectorAll("button[data-action='rest']").forEach((button) => {
        button.onclick = async () => {
          const domain = button.dataset.domain;
          const campaignId = button.dataset.campaignId;
          if (!window.confirm(`Move ${domain} to Resting?`)) return;

          button.disabled = true;
          try {
            const response = await fetch(`/api/campaigns/${campaignId}/rest`, {
              method: "POST",
            });
            const result = await response.json();
            if (!response.ok) {
              throw new Error(result.error || "Unable to move campaign to Resting.");
            }
            await refreshDashboard();
            showToast(`${domain} moved to Resting.`);
          } catch (error) {
            alert(error.message);
            try {
              await refreshDashboard();
            } catch (refreshError) {
              // Keep the dashboard usable even if a refresh also fails.
            }
          }
        };
      });
    } catch (error) {
      if (count) count.textContent = "—";
      container.innerHTML = `<p class="dashboard-error">${error.message}</p>`;
    }
  };

  const renderCooling = async () => {
    const container = document.getElementById("cooling");
    const count = document.getElementById("cooling-count");
    if (!container) return;

    container.innerHTML = "<p>Loading Cooling...</p>";
    try {
      const response = await fetch("/api/dashboard/cooling");
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || "Unable to load Cooling.");
      }

      const domains = data.domains || [];
      if (count) count.textContent = data.count ?? domains.length;
      if (domains.length === 0) {
        container.innerHTML = "<p>No campaigns are currently Cooling.</p>";
        return;
      }

      const columns = [
        { key: "domain", label: "Domain", type: "text", defaultDirection: "asc" },
        { key: "temperature", label: "Temperature", type: "text", defaultDirection: "asc" },
        { key: "status", label: "Status", type: "text", defaultDirection: "asc", className: "dashboard-status-cell" },
        { key: "last_contact", label: "LC", sortLabel: "Sort by Last Contact", type: "date", defaultDirection: "asc", className: "dashboard-metric-column" },
        { key: "expiry", label: "Expiry", type: "number", defaultDirection: "asc", className: "dashboard-metric-column" },
        { key: "sequence", label: "Seq", type: "number", defaultDirection: "asc", className: "dashboard-metric-column" },
      ];

      container.innerHTML = `
        <div class="table-container">
          <table class="dashboard-suggested-table dashboard-cooling-table" data-sort-table="cooling">
            <thead>
              <tr>
                ${renderDashboardSortHeaders(columns.slice(0, 3))}
                <th>Email Used</th>
                ${renderDashboardSortHeaders(columns.slice(3))}
                <th>Price Progression</th><th>Actions</th>
              </tr>
            </thead>
            <tbody>
              ${domains.map((campaign) => `
                <tr
                  data-sort-domain="${campaign.domain || ""}"
                  data-sort-temperature="${campaign.temperature || ""}"
                  data-sort-status="${campaign.status || ""}"
                  data-sort-last-contact="${campaign.last_contact_date || ""}"
                  data-sort-expiry="${campaign.days_until_expiry ?? ""}"
                  data-sort-sequence="${campaign.current_sequence ?? ""}"
                >
                  <td class="dashboard-domain-cell">${renderDashboardDomain(campaign.domain)}</td>
                  <td>${renderDashboardTemperature(campaign.temperature, campaign.temperature_label, campaign.temperature_emoji, true)}</td>
                  <td class="dashboard-status-cell">${renderDashboardStatus(campaign.status)}</td>
                  <td class="dashboard-email-cell">${renderDashboardEmailSummary(campaign.operational_emails)}</td>
                  <td class="dashboard-metric-column">${renderDashboardLastContact(campaign)}</td>
                  <td class="dashboard-metric-column">${renderDashboardExpiry(campaign)}</td>
                  <td class="dashboard-metric-column">${renderDashboardSequence(campaign.current_sequence)}</td>
                  <td class="dashboard-price-cell">${renderDashboardPriceProgression(campaign.price_progression, campaign.price_progression_items)}</td>
                  <td class="dashboard-actions-cell">${renderDashboardRowActions(`${getResButtons(campaign)}${campaign.can_rest ? `<button type="button" class="dashboard-rest-action" data-action="rest" data-campaign-id="${campaign.campaign_id}" data-domain="${campaign.domain}" title="Move to Resting" aria-label="Move to Resting">R</button>` : ""}`)}</td>
                </tr>`).join("")}
            </tbody>
          </table>
        </div>
      `;

      const table = container.querySelector('table[data-sort-table="cooling"]');
      setupDashboardSortableTable(table, "cooling", columns);
      attachDashboardReservationActions(container);
      container.querySelectorAll("button[data-action='rest']").forEach((button) => {
        button.onclick = async () => {
          const domain = button.dataset.domain;
          const campaignId = button.dataset.campaignId;
          if (!window.confirm(`Move ${domain} to Resting?`)) return;
          button.disabled = true;
          try {
            const response = await fetch(`/api/campaigns/${campaignId}/rest`, { method: "POST" });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || "Unable to move campaign to Resting.");
            await refreshDashboard();
            showToast(`${domain} moved to Resting.`);
          } catch (error) {
            showToast(error.message || "Unable to move campaign to Resting.", "error");
            button.disabled = false;
          }
        };
      });
    } catch (error) {
      if (count) count.textContent = "—";
      container.innerHTML = `<p class="dashboard-error">${error.message}</p>`;
    }
  };

  const renderExpiringSoon = async () => {
    const container = document.getElementById("expiring-soon");
    const count = document.getElementById("expiring-soon-count");
    if (!container) return;

    container.innerHTML = "<p>Loading Expiring Soon...</p>";
    try {
      const response = await fetch("/api/dashboard/expiring-soon");
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || "Unable to load Expiring Soon.");
      }

      const domains = data.domains || [];
      if (count) count.textContent = data.count ?? domains.length;
      if (domains.length === 0) {
        container.innerHTML =
          "<p>No domains are currently expiring within the configured window.</p>";
        return;
      }

      const columns = [
        { key: "domain", label: "Domain", type: "text", defaultDirection: "asc" },
        { key: "status", label: "Status", type: "text", defaultDirection: "asc", className: "dashboard-status-cell" },
        { key: "last_contact", label: "LC", sortLabel: "Sort by Last Contact", type: "date", defaultDirection: "asc", className: "dashboard-metric-column" },
        { key: "expiry", label: "Expiry", type: "date", defaultDirection: "asc", className: "dashboard-metric-column" },
        { key: "sequence", label: "Seq", type: "number", defaultDirection: "asc", className: "dashboard-metric-column" },
      ];
      container.innerHTML = `
        <div class="table-container">
          <table class="dashboard-suggested-table dashboard-expiring-table" data-sort-table="expiring_soon">
            <thead>
              <tr>
                ${renderDashboardSortHeaders(columns.slice(0, 2))}
                <th>Email Used</th>
                ${renderDashboardSortHeaders(columns.slice(2))}
                <th>Price Progression</th>
              </tr>
            </thead>
            <tbody>
              ${domains
                .map(
                  (domain) => `
                <tr
                  data-sort-domain="${domain.domain_name || ""}"
                  data-sort-days-left="${domain.days_until_expiry ?? ""}"
                  data-sort-campaign="${domain.campaign_status || ""}"
                  data-sort-sequence="${domain.current_sequence ?? ""}"
                  data-sort-last-contact="${domain.last_contact_date || ""}"
                  data-sort-days-since-last-contact="${domain.days_since_last_contact ?? ""}"
                  data-sort-expiry="${domain.expiry_date || ""}"
                >
                  <td class="dashboard-domain-cell">${renderDashboardDomain(domain.domain_name)}</td>
                  <td class="dashboard-status-cell">${renderDashboardStatus(domain.campaign_status)}</td>
                  <td class="dashboard-email-cell">${renderDashboardEmailSummary(domain.operational_emails)}</td>
                  <td class="dashboard-metric-column">${renderDashboardLastContact(domain)}</td>
                  <td class="dashboard-metric-column">${renderDashboardExpiry(domain)}</td>
                  <td class="dashboard-metric-column">${renderDashboardSequence(domain.current_sequence)}</td>
                  <td class="dashboard-price-cell">${renderDashboardPriceProgression(domain.price_progression, domain.price_progression_items)}</td>
                </tr>`,
                )
                .join("")}
            </tbody>
          </table>
        </div>
      `;
      setupDashboardSortableTable(
        container.querySelector('table[data-sort-table="expiring_soon"]'),
        "expiring_soon",
        columns,
      );
    } catch (error) {
      if (count) count.textContent = "—";
      container.innerHTML = `<p class="dashboard-error">${error.message}</p>`;
    }
  };

  const renderReadyForCampaign = async () => {
    const container = document.getElementById("ready-for-campaign");
    const count = document.getElementById("ready-for-campaign-count");
    if (!container) return;

    container.innerHTML = "<p>Loading Ready for Campaign...</p>";
    try {
      const response = await fetch("/api/dashboard/ready-for-campaign");
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || "Unable to load Ready for Campaign.");
      }

      const domains = data.domains || [];
      if (count) count.textContent = data.count ?? domains.length;
      if (domains.length === 0) {
        container.innerHTML =
          "<p>No domains are currently ready for a campaign.</p>";
        return;
      }

      const columns = [
        { key: "domain", label: "Domain", type: "text", defaultDirection: "asc" },
        { key: "status", label: "Status", type: "text", defaultDirection: "asc", className: "dashboard-status-cell" },
        { key: "last_contact", label: "LC", sortLabel: "Sort by Last Contact", type: "date", defaultDirection: "asc", className: "dashboard-metric-column" },
        { key: "expiry", label: "Expiry", type: "date", defaultDirection: "asc", className: "dashboard-metric-column" },
        { key: "sequence", label: "Seq", type: "number", defaultDirection: "asc", className: "dashboard-metric-column" },
      ];
      container.innerHTML = `
        <div class="table-container">
          <table class="dashboard-suggested-table dashboard-ready-table" data-sort-table="ready_for_campaign">
            <thead>
              <tr>
                ${renderDashboardSortHeaders(columns.slice(0, 2))}
                <th>Email Used</th>
                ${renderDashboardSortHeaders(columns.slice(2))}
                <th>Price Progression</th><th>Reserve</th>
              </tr>
            </thead>
            <tbody>
              ${domains
                .map(
                  (domain) => `
                <tr
                  data-sort-domain="${domain.domain_name || ""}"
                  data-sort-status="${domain.campaign_status || ""}"
                  data-sort-last-contact="${domain.last_contact_date || ""}"
                  data-sort-days-since="${domain.days_since_last_contact ?? ""}"
                  data-sort-sequence="${domain.current_sequence ?? ""}"
                  data-sort-expiry="${domain.expiry_date || ""}"
                  data-sort-days-left="${domain.days_until_expiry ?? ""}"
                >
                  <td class="dashboard-domain-cell">${renderDashboardDomain(domain.domain_name)}</td>
                  <td class="dashboard-status-cell">${renderDashboardStatus(domain.campaign_status)}</td>
                  <td class="dashboard-email-cell">${renderDashboardEmailSummary(domain.operational_emails)}</td>
                  <td class="dashboard-metric-column">${renderDashboardLastContact(domain)}</td>
                  <td class="dashboard-metric-column">${renderDashboardExpiry(domain)}</td>
                  <td class="dashboard-metric-column">${renderDashboardSequence(domain.current_sequence)}</td>
                  <td class="dashboard-price-cell">${renderDashboardPriceProgression(domain.price_progression, domain.price_progression_items)}</td>
                  <td class="dashboard-reservation-cell">${renderDashboardRowActions(getResButtons({
                    ...domain,
                    domain: domain.domain_name,
                    status: domain.campaign_status,
                  }))}</td>
                </tr>`,
                )
                .join("")}
            </tbody>
          </table>
        </div>
      `;
      setupDashboardSortableTable(
        container.querySelector('table[data-sort-table="ready_for_campaign"]'),
        "ready_for_campaign",
        columns,
      );
      attachDashboardReservationActions(container);
    } catch (error) {
      if (count) count.textContent = "—";
      container.innerHTML = `<p class="dashboard-error">${error.message}</p>`;
    }
  };

  // Render Normal Follow-ups
  const renderNormalFollowups = async () => {
    const container = document.getElementById("normal-followup");
    const count = document.getElementById("normal-followup-count");
    if (!container) return;

    const res = await fetch("/api/dashboard/normal-follow-ups");
    const data = await res.json();
    if (count) count.textContent = getFollowupResultCount(data);
    container.innerHTML = `
      <h4>Due</h4>
      <div class="table-container">${renderTable(data.due, true, "normal_followup_due")}</div>
      <h4>Past Due</h4>
      <div class="table-container">${renderTable(data.past_due, true, "normal_followup_past_due")}</div>
    `;
    setupDashboardSortableTable(
      container.querySelector('table[data-sort-table="normal_followup_due"]'),
      "normal_followup_due",
      followupSortColumns(),
    );
    setupDashboardSortableTable(
      container.querySelector('table[data-sort-table="normal_followup_past_due"]'),
      "normal_followup_past_due",
      followupSortColumns(),
    );

    attachDashboardReservationActions(container);
  };

  const renderRecentlyWorked = async () => {
    const container = document.getElementById("recently-worked");
    const count = document.getElementById("recently-worked-count");
    if (!container) return;

    container.innerHTML = "<p>Loading Recently Worked...</p>";
    try {
      const response = await fetch("/api/dashboard/recently-worked");
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || "Unable to load Recently Worked.");
      }

      const domains = data.domains || [];
      if (count) count.textContent = data.count ?? domains.length;
      if (domains.length === 0) {
        container.innerHTML = "<p>No campaigns were worked recently.</p>";
        return;
      }

      const columns = [
        { key: "domain", label: "Domain", type: "text", defaultDirection: "asc" },
        { key: "temperature", label: "Temp", type: "text", defaultDirection: "asc" },
        { key: "days_since_action", label: "Worked", sortLabel: "Sort by Recent Action", type: "number", defaultDirection: "asc", className: "dashboard-metric-column" },
        { key: "expiry", label: "Expiry", type: "number", defaultDirection: "asc", className: "dashboard-metric-column" },
        { key: "sequence", label: "Seq", type: "number", defaultDirection: "asc", className: "dashboard-metric-column" },
      ];

      container.innerHTML = `
        <div class="table-container">
          <table class="dashboard-suggested-table dashboard-followup-table dashboard-recently-worked-table" data-sort-table="recently_worked">
            <thead>
              <tr>
                ${renderDashboardSortHeaders(columns.slice(0, 2))}
                <th>Email Used</th>
                ${renderDashboardSortHeaders(columns.slice(2))}
                <th>Reserve</th>
              </tr>
            </thead>
            <tbody>
              ${domains.map((campaign) => `
                <tr
                  data-sort-domain="${campaign.domain || ""}"
                  data-sort-temperature="${campaign.temperature || ""}"
                  data-sort-days-since-action="${campaign.days_since_action ?? ""}"
                  data-sort-expiry="${campaign.days_until_expiry ?? ""}"
                  data-sort-sequence="${campaign.current_sequence ?? ""}"
                >
                  <td class="dashboard-domain-cell">${renderDashboardDomain(campaign.domain)}</td>
                  <td>${renderDashboardTemperature(campaign.temperature, campaign.label, campaign.emoji)}</td>
                  <td class="dashboard-email-cell">${renderDashboardEmailSummary(campaign.operational_emails)}</td>
                  <td class="dashboard-metric-column">${renderDashboardActionAge(campaign)}</td>
                  <td class="dashboard-metric-column">${renderDashboardExpiry(campaign)}</td>
                  <td class="dashboard-metric-column">${renderDashboardSequence(campaign.current_sequence)}</td>
                  <td class="dashboard-reservation-cell">${renderDashboardRowActions(getResButtons(campaign))}</td>
                </tr>`).join("")}
            </tbody>
          </table>
        </div>
      `;
      setupDashboardSortableTable(
        container.querySelector('table[data-sort-table="recently_worked"]'),
        "recently_worked",
        columns,
      );
      attachDashboardReservationActions(container);
    } catch (error) {
      if (count) count.textContent = "—";
      container.innerHTML = `<p class="dashboard-error">${error.message}</p>`;
    }
  };

  return Promise.all([
    renderFirstFollowups(),
    renderNormalFollowups(),
    renderRecentlyWorked(),
    renderCooling(),
    renderRestingSuggestions(),
    renderExpiringSoon(),
    renderReadyForCampaign(),
  ]);
}

function reserveBlock(domain) {
  const campaign = mockCampaigns.find((c) => c.domain === domain);
  if (campaign.isReserved) {
    campaign.suggestedBlock.forEach((code) => {
      const acc = mockEmailAccounts.find((a) => a.code === code);
      acc.state = "Available";
      acc.reservedFor = null;
    });
    campaign.isReserved = false;
  } else {
    const conflicts = campaign.suggestedBlock.filter(
      (code) =>
        mockEmailAccounts.find((a) => a.code === code).state === "Reserved",
    );
    if (conflicts.length > 0) {
      alert(`Conflict: ${conflicts.join(", ")} already reserved!`);
      return;
    }
    campaign.suggestedBlock.forEach((code) => {
      const acc = mockEmailAccounts.find((a) => a.code === code);
      acc.state = "Reserved";
      acc.reservedFor = domain;
    });
    campaign.isReserved = true;
  }
  refreshDashboard();
}

// Fix Dashboard: Add missing toggleAccordion
function toggleAccordion(id) {
  const el = document.getElementById(id);
  if (!el) return;
  const expanded = el.style.display === "block";
  el.style.display = expanded ? "none" : "block";
  const toggle = document.querySelector(`.accordion-toggle[aria-controls="${id}"]`);
  if (toggle) toggle.setAttribute("aria-expanded", String(!expanded));
}

document.addEventListener("DOMContentLoaded", refreshDashboard);
