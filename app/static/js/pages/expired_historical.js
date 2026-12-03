(() => {
  "use strict";

  const state = {
    expired: [],
    historical: [],
    retentionDays: 60,
    autoArchiveDays: 90,
    selectedDomainIds: new Set(),
    management: null,
    csrfToken: null,
  };

  const byId = (id) => document.getElementById(id);

  function escapeHtml(value) {
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }

  function formatDate(value) {
    if (!value) return "—";
    return new Date(`${value}T00:00:00`).toLocaleDateString();
  }

  function formatDateTime(value) {
    if (!value) return "—";
    return new Date(value).toLocaleDateString();
  }

  async function fetchJson(url, options) {
    const requestOptions = { ...(options || {}) };
    const method = (requestOptions.method || "GET").toUpperCase();
    const headers = { ...(requestOptions.headers || {}) };
    if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
      if (!state.csrfToken) {
        throw new Error("Security token unavailable. Refresh the page and try again.");
      }
      headers["X-CSRF-Token"] = state.csrfToken;
      requestOptions.headers = headers;
    }
    const response = await fetch(url, requestOptions);
    const data = await response.json();
    if (!response.ok) {
      const error = new Error(data.error || "Unable to complete the request.");
      error.code = data.code;
      error.warning = data.warning;
      throw error;
    }
    return data;
  }

  function filteredRows(rows, inputId) {
    const search = byId(inputId).value.trim().toLowerCase();
    return rows.filter((row) => !search || row.domain_name.toLowerCase().includes(search));
  }

  function updateArchiveButton() {
    const button = byId("archive-eligible-button");
    const selected = [...state.selectedDomainIds].filter((id) =>
      state.expired.some((row) => row.domain_id === id),
    );
    state.selectedDomainIds = new Set(selected);
    const eligibleCount = state.expired.filter((row) => row.eligible).length;
    button.disabled = eligibleCount === 0;
    button.textContent = selected.length
      ? `Archive Selected (${selected.length})`
      : "Move Eligible to Historical";
  }

  function archiveStatusMarkup(row) {
    if (!row.eligible) {
      return '<span title="Manual archive is available after the retention threshold.">Not yet eligible</span>';
    }
    if (row.days_until_auto_archive > 0) {
      return `<span>Eligible</span><small>Auto in ${row.days_until_auto_archive}d</small>`;
    }
    return '<span class="expired-historical-auto" title="Automatic archival is due on the next scheduler run.">Auto pending</span>';
  }

  function renderExpiredDomains() {
    const rows = filteredRows(state.expired, "expired-domain-search");
    byId("expired-domain-count").textContent = `${rows.length} domain${rows.length === 1 ? "" : "s"}`;
    byId("expired-domain-empty").hidden = rows.length !== 0;
    byId("expired-domain-table-body").innerHTML = rows.map((row) => `
      <tr>
        <td><input type="checkbox" data-expired-domain-id="${row.domain_id}" aria-label="Select ${escapeHtml(row.domain_name)} for Historical" title="${row.eligible ? "Select for manual archive" : "Not yet eligible for manual archive"}" ${row.eligible ? "" : "disabled"} ${state.selectedDomainIds.has(row.domain_id) ? "checked" : ""} /></td>
        <td>${escapeHtml(row.domain_name)}</td>
        <td>${escapeHtml(formatDate(row.expiry_date))}</td>
        <td>${row.days_expired ?? "—"}d</td>
        <td>${archiveStatusMarkup(row)}</td>
        <td>${escapeHtml(formatDate(row.last_contact_date))}</td>
        <td>${row.sequence == null ? "—" : `S${row.sequence}`}</td>
        <td>${escapeHtml(row.email_used || "—")}</td>
        <td>${row.last_price == null ? "—" : `$${row.last_price}`}</td>
        <td><div class="expired-domain-action-group">
          <button class="btn btn-subtle btn-compact" type="button" data-expired-action="edit" data-expired-domain-id="${row.domain_id}">Edit / Renew</button>
          <button class="btn btn-subtle btn-compact" type="button" data-expired-action="delete" data-expired-domain-id="${row.domain_id}" ${row.delete_eligible ? "" : "disabled"}>Delete</button>
        </div></td>
      </tr>`).join("");
    updateArchiveButton();
  }

  function renderHistoricalDomains() {
    const rows = filteredRows(state.historical, "historical-domain-search");
    byId("historical-domain-count").textContent = `${rows.length} domain${rows.length === 1 ? "" : "s"}`;
    byId("historical-domain-empty").hidden = rows.length !== 0;
    byId("historical-domain-table-body").innerHTML = rows.map((row) => `
      <tr>
        <td>${escapeHtml(row.domain_name)}</td>
        <td>${escapeHtml(formatDate(row.expiry_date))}</td>
        <td>${escapeHtml(row.last_email_used || "—")}</td>
        <td>${escapeHtml(formatDateTime(row.retired_at))}</td>
        <td><div class="expired-domain-action-group">
          <button class="btn btn-subtle btn-compact" type="button" data-historical-action="edit" data-historical-id="${row.id}">Edit Expiry</button>
          <button class="btn btn-subtle btn-compact" type="button" data-historical-action="delete" data-historical-id="${row.id}">Delete Snapshot</button>
        </div></td>
      </tr>`).join("");
  }

  async function loadExpiredHistorical() {
    try {
      const data = await fetchJson("/api/expired-historical");
      state.csrfToken = data.csrf_token || state.csrfToken;
      state.expired = data.expired || [];
      state.historical = data.historical || [];
      state.retentionDays = data.retention_days;
      state.autoArchiveDays = data.auto_archive_days;
      byId("expired-retention-note").textContent =
        `Manual archive after ${state.retentionDays} days; automatic archive after ${state.autoArchiveDays} days.`;
      renderExpiredDomains();
      renderHistoricalDomains();
    } catch (error) {
      showToast(error.message, "error");
    }
  }

  async function archiveEligible() {
    const selected = [...state.selectedDomainIds];
    const message = selected.length
      ? `Move ${selected.length} selected domain${selected.length === 1 ? "" : "s"} to Historical?`
      : "Move all eligible domains to Historical?";
    if (!window.confirm(message)) return;
    try {
      const result = await fetchJson("/api/expired-historical/archive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(selected.length ? { domain_ids: selected } : {}),
      });
      state.selectedDomainIds.clear();
      showToast(`${result.archived_count} domain${result.archived_count === 1 ? "" : "s"} moved to Historical.`);
      await loadExpiredHistorical();
    } catch (error) {
      showToast(error.message, "error");
    }
  }

  function managementElements() {
    return {
      modal: byId("expired-domain-management-modal"),
      title: byId("expired-domain-management-title"),
      description: byId("expired-domain-management-description"),
      editFields: byId("expired-domain-edit-fields"),
      deleteFields: byId("expired-domain-delete-fields"),
      deleteScope: byId("expired-domain-delete-scope"),
      deleteNameLabel: byId("expired-domain-delete-name-label"),
      deleteNameInput: byId("expired-domain-delete-name-input"),
      expiryInput: byId("expired-domain-expiry-input"),
      error: byId("expired-domain-management-error"),
      save: byId("expired-domain-management-save"),
    };
  }

  function closeManagementModal() {
    const elements = managementElements();
    if (!elements.modal) return;
    elements.modal.hidden = true;
    document.removeEventListener("keydown", handleManagementModalKeydown);
    const returnTarget = state.management?.returnTarget;
    state.management = null;
    elements.error.hidden = true;
    elements.error.textContent = "";
    elements.deleteNameInput.value = "";
    elements.save.classList.remove("btn-danger");
    if (returnTarget && document.contains(returnTarget)) returnTarget.focus();
  }

  function managementFocusableElements(modal) {
    return Array.from(
      modal.querySelectorAll(
        'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((element) => !element.hidden && !element.closest("[hidden]"));
  }

  function handleManagementModalKeydown(event) {
    const modal = byId("expired-domain-management-modal");
    if (!modal || modal.hidden) return;

    if (event.key === "Escape") {
      event.preventDefault();
      if (!byId("expired-domain-management-save").disabled) closeManagementModal();
      return;
    }

    if (event.key !== "Tab") return;
    const focusable = managementFocusableElements(modal);
    if (!focusable.length) {
      event.preventDefault();
      modal.focus();
      return;
    }

    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && (document.activeElement === first || !modal.contains(document.activeElement))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (document.activeElement === last || !modal.contains(document.activeElement))) {
      event.preventDefault();
      first.focus();
    }
  }

  function openEditModal(kind, row) {
    const elements = managementElements();
    state.management = { kind, row, mode: "edit", returnTarget: document.activeElement };
    elements.title.textContent = kind === "expired" ? "Edit Expiry Date" : "Edit Historical Expiry";
    elements.description.textContent = kind === "expired"
      ? `${row.domain_name} is currently expired. Correcting the date can return it to the operational view.`
      : `${row.domain_name} is a lightweight historical snapshot. This changes the snapshot only.`;
    elements.editFields.hidden = false;
    elements.deleteFields.hidden = true;
    elements.expiryInput.value = row.expiry_date || "";
    elements.save.textContent = "Save Expiry";
    elements.save.classList.remove("btn-danger");
    elements.error.hidden = true;
    elements.modal.hidden = false;
    document.addEventListener("keydown", handleManagementModalKeydown);
    elements.expiryInput.focus();
  }

  function openDeleteModal(kind, row) {
    const elements = managementElements();
    state.management = { kind, row, mode: "delete", returnTarget: document.activeElement };
    const isExpired = kind === "expired";
    const requiresName = Boolean(row.requires_name_confirmation);
    elements.title.textContent = isExpired ? `Delete ${row.domain_name}?` : `Delete ${row.domain_name} snapshot?`;
    elements.description.textContent = isExpired
      ? "This is a permanent deletion. Review the consequences before continuing."
      : "This is a permanent deletion of the lightweight historical record."
    elements.editFields.hidden = true;
    elements.deleteFields.hidden = false;
    elements.deleteScope.textContent = row.deletion_scope || (
      isExpired
        ? "This will permanently remove this domain from the application. This action cannot be undone."
        : "This removes only the historical snapshot; it does not affect an operational domain."
    );
    elements.deleteNameLabel.hidden = !requiresName;
    elements.deleteNameInput.value = "";
    elements.deleteNameInput.required = requiresName;
    elements.save.textContent = isExpired ? "Delete Domain" : "Delete Snapshot";
    elements.save.classList.add("btn-danger");
    elements.error.hidden = true;
    elements.modal.hidden = false;
    document.addEventListener("keydown", handleManagementModalKeydown);
    if (requiresName) elements.deleteNameInput.focus();
    else elements.save.focus();
  }

  async function saveManagementAction(expiryWarningConfirmed = false) {
    const elements = managementElements();
    const management = state.management;
    if (!management) return;
    elements.save.disabled = true;
    elements.error.hidden = true;
    try {
      const { kind, row, mode } = management;
      if (mode === "edit") {
        const expiryDate = elements.expiryInput.value;
        if (!expiryDate) throw new Error("Expiry date is required.");
        const endpoint = kind === "expired"
          ? `/api/expired-historical/domains/${row.domain_id}`
          : `/api/expired-historical/historical/${row.id}`;
        const result = await fetchJson(endpoint, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            expiry_date: expiryDate,
            ...(expiryWarningConfirmed ? { expiry_warning_confirmed: true } : {}),
          }),
        });
        closeManagementModal();
        showToast(result.restored ? `${row.domain_name} restored to the operational view.` : "Expiry date updated.");
      } else if (kind === "expired") {
        const payload = {
          confirmation: "DELETE DOMAIN",
          expected_deletion_fingerprint: row.deletion_fingerprint,
        };
        if (row.requires_name_confirmation) {
          payload.typed_domain_name = elements.deleteNameInput.value.trim();
        }
        const result = await fetchJson(`/api/expired-historical/domains/${row.domain_id}`, {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        closeManagementModal();
        showToast(`${result.domain_name} was permanently deleted.`);
      } else {
        const result = await fetchJson(`/api/expired-historical/historical/${row.id}`, {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            confirmation: "DELETE HISTORICAL RECORD",
            expected_deletion_fingerprint: row.deletion_fingerprint,
          }),
        });
        closeManagementModal();
        showToast(`${result.domain_name} historical snapshot was deleted.`);
      }
      state.selectedDomainIds.clear();
      await loadExpiredHistorical();
    } catch (error) {
      if (error.code === "EXPIRY_DATE_WARNING" && management.mode === "edit") {
        const warning = error.warning || {};
        if (window.confirm(`${warning.title || "Expiry date warning"}\n\n${warning.message || error.message}\n\nContinue anyway?`)) {
          elements.save.disabled = false;
          return saveManagementAction(true);
        }
      }
      elements.error.textContent = error.message;
      elements.error.hidden = false;
      elements.save.disabled = false;
    }
  }

  function findActionRow(kind, id) {
    const rows = kind === "expired" ? state.expired : state.historical;
    return rows.find((row) => (kind === "expired" ? row.domain_id : row.id) === id);
  }

  function bindEvents() {
    byId("archive-eligible-button").addEventListener("click", archiveEligible);
    byId("refresh-expired-historical-button").addEventListener("click", loadExpiredHistorical);
    byId("expired-domain-search").addEventListener("input", renderExpiredDomains);
    byId("historical-domain-search").addEventListener("input", renderHistoricalDomains);
    byId("expired-domain-management-cancel").addEventListener("click", closeManagementModal);
    byId("expired-domain-management-save").addEventListener("click", () => saveManagementAction());
    byId("expired-domain-table-body").addEventListener("change", (event) => {
      const checkbox = event.target.closest("[data-expired-domain-id]");
      if (!checkbox) return;
      const id = Number(checkbox.dataset.expiredDomainId);
      if (checkbox.checked) state.selectedDomainIds.add(id);
      else state.selectedDomainIds.delete(id);
      updateArchiveButton();
    });
    byId("expired-domain-table-body").addEventListener("click", (event) => {
      const button = event.target.closest("[data-expired-action]");
      if (!button) return;
      const row = findActionRow("expired", Number(button.dataset.expiredDomainId));
      if (!row) return;
      if (button.dataset.expiredAction === "edit") openEditModal("expired", row);
      if (button.dataset.expiredAction === "delete") openDeleteModal("expired", row);
    });
    byId("historical-domain-table-body").addEventListener("click", (event) => {
      const button = event.target.closest("[data-historical-action]");
      if (!button) return;
      const row = findActionRow("historical", Number(button.dataset.historicalId));
      if (!row) return;
      if (button.dataset.historicalAction === "edit") openEditModal("historical", row);
      if (button.dataset.historicalAction === "delete") openDeleteModal("historical", row);
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    bindEvents();
    loadExpiredHistorical();
  });
})();
