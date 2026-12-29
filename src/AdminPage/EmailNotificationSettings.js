import React, { useEffect, useState, useCallback } from "react";
import { createPortal } from "react-dom";
import Swal from "sweetalert2";
import {
  FiMail,
  FiClock,
  FiCheckCircle,
  FiAlertTriangle,
  FiSend,
  FiEye,
  FiPlay,
  FiRefreshCw,
  FiCopy,
  FiTerminal,
  FiUsers,
  FiTrash2,
  FiX,
  FiFilter,
  FiCalendar,
  FiSliders,
} from "react-icons/fi";
import {
  fetchEmailNotificationSettings,
  saveEmailNotificationSettings,
  fetchEmailNotificationLogs,
  previewDeleteEmailNotificationLogs,
  deleteEmailNotificationLog,
  clearEmailNotificationLogs,
  sendTestNotificationEmail,
  previewMissingPunchNotifications,
  runMissingPunchNotifications,
} from "../utils/adminLazyApi";

const DEFAULT_NOTIF_SETTINGS = {
  enabled: false,
  send_to_admin: true,
  send_to_employee: true,
  admin_emails: "multifactors-sales@gmail.com",
  missing_in_enabled: true,
  missing_in_time: "10:00",
  missing_in_end_time: "11:00",
  missing_out_enabled: true,
  missing_out_time: "22:00",
  missing_out_end_time: "23:59",
  missing_out_scope: "same_day",
  skip_weekends: true,
  skip_holidays: true,
  exclude_departments: [],
};

function formatTime12h(hhmm) {
  const m = String(hhmm || "").match(/^(\d{1,2}):(\d{2})/);
  if (!m) return hhmm || "8:00 AM";
  let h = Number(m[1]);
  const suffix = h >= 12 ? "PM" : "AM";
  h = h % 12 === 0 ? 12 : h % 12;
  return `${h}:${m[2]} ${suffix}`;
}

function buildCronLines(
  missingInTime,
  missingInEndTime,
  missingOutTime,
  missingOutEndTime,
  cronEndpoint
) {
  const cmd = `curl -sS -X POST "${cronEndpoint}" -H "Content-Type: application/json" -H "X-Sync-Token: YOUR_SYNC_SERVICE_TOKEN" -d '{"mode":"auto"}' > /dev/null 2>&1`;

  return [
    {
      label: `Every 15 minutes (Timezone & DST-proof — server enforces Asia/Manila windows: Time-In ${formatTime12h(missingInTime)}–${formatTime12h(missingInEndTime)}, Time-Out ${formatTime12h(missingOutTime)}–${formatTime12h(missingOutEndTime)})`,
      expr: "*/15 * * * *",
      cmd,
    },
  ];
}

const TYPE_LABELS = {
  missing_time_in: { label: "Missing Time-In", cls: "bg-amber-50 text-amber-800 border-amber-200" },
  missing_time_out: { label: "Missing Time-Out", cls: "bg-red-50 text-red-700 border-red-200" },
  admin_digest_in: { label: "Admin Digest (In)", cls: "bg-blue-50 text-blue-700 border-blue-200" },
  admin_digest_out: { label: "Admin Digest (Out)", cls: "bg-purple-50 text-purple-700 border-purple-200" },
  leave_submitted: { label: "Leave Submitted", cls: "bg-indigo-50 text-indigo-700 border-indigo-200" },
  leave_approved: { label: "Leave Approved", cls: "bg-emerald-50 text-[#237227] border-emerald-200" },
  leave_rejected: { label: "Leave Rejected", cls: "bg-red-50 text-red-700 border-red-200" },
  test: { label: "Test Email", cls: "bg-emerald-50 text-[#237227] border-emerald-200" },
};

const STATUS_BADGES = {
  sent: "bg-emerald-50 text-[#237227] border-emerald-200",
  failed: "bg-red-50 text-red-700 border-red-200",
  skipped: "bg-gray-100 text-gray-600 border-gray-200",
};

const DELETE_STATUS_OPTIONS = [
  { value: "sent", label: "Sent", dot: "bg-emerald-500", activeCls: "bg-emerald-50 text-[#237227] border-emerald-300 ring-1 ring-emerald-200" },
  { value: "failed", label: "Failed", dot: "bg-rose-500", activeCls: "bg-rose-50 text-rose-700 border-rose-300 ring-1 ring-rose-200" },
  { value: "skipped", label: "Skipped", dot: "bg-slate-400", activeCls: "bg-slate-100 text-slate-800 border-slate-300 ring-1 ring-slate-200" },
];

const DEFAULT_BULK_DELETE_FILTERS = {
  statuses: [],
  types: [],
  dateMode: "all", // "all" | "older_7" | "older_30" | "custom"
  dateFrom: "",
  dateTo: "",
};

export default function EmailNotificationSettings() {
  const [settings, setSettings] = useState(DEFAULT_NOTIF_SETTINGS);
  const [resendConfigured, setResendConfigured] = useState(false);
  const [fromEmail, setFromEmail] = useState("");
  const [availableDepartments, setAvailableDepartments] = useState([]);
  const [cronEndpoint, setCronEndpoint] = useState(
    "https://attendance.multifactors-sales.com/api/notifications/missing-punch/run"
  );
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testingEmail, setTestingEmail] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [runningNow, setRunningNow] = useState(false);
  const [previewResult, setPreviewResult] = useState(null);
  const [showCronHelp, setShowCronHelp] = useState(false);

  // Logs state
  const [logs, setLogs] = useState([]);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsPage, setLogsPage] = useState(1);
  const [logsTotalPages, setLogsTotalPages] = useState(1);
  const [logsTotal, setLogsTotal] = useState(0);
  const [statusFilter, setStatusFilter] = useState("");
  const [deletingLogId, setDeletingLogId] = useState(null);
  const [deleteTargetRow, setDeleteTargetRow] = useState(null);
  const [clearingLogs, setClearingLogs] = useState(false);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [bulkDeleteFilters, setBulkDeleteFilters] = useState(DEFAULT_BULK_DELETE_FILTERS);
  const [bulkDeletePreview, setBulkDeletePreview] = useState({
    loading: false,
    total: 0,
    breakdown: { sent: 0, failed: 0, skipped: 0 },
    error: "",
  });

  const showToast = (title, icon = "success") => {
    Swal.fire({
      toast: true,
      position: "top-end",
      icon,
      title,
      showConfirmButton: false,
      timer: 3200,
      timerProgressBar: true,
    });
  };

  const loadSettings = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetchEmailNotificationSettings();
      if (res?.settings) {
        setSettings({ ...DEFAULT_NOTIF_SETTINGS, ...res.settings });
      }
      setResendConfigured(Boolean(res?.resendConfigured));
      setFromEmail(res?.fromEmail || "");
      setAvailableDepartments(Array.isArray(res?.availableDepartments) ? res.availableDepartments : []);
      if (res?.cronEndpoint) setCronEndpoint(res.cronEndpoint);
    } catch (err) {
      console.error("Failed to load email notification settings:", err);
      showToast(err.message || "Failed to load notification settings", "error");
    } finally {
      setLoading(false);
    }
  }, []);

  const loadLogs = useCallback(async (page = logsPage, status = statusFilter) => {
    setLogsLoading(true);
    try {
      const res = await fetchEmailNotificationLogs({ page, pageSize: 10, status });
      setLogs(Array.isArray(res?.data) ? res.data : []);
      setLogsTotal(Number(res?.total || 0));
      setLogsTotalPages(Math.max(1, Number(res?.totalPages || 1)));
    } catch (err) {
      console.error("Failed to load notification logs:", err);
    } finally {
      setLogsLoading(false);
    }
  }, [logsPage, statusFilter]);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  useEffect(() => {
    loadLogs(logsPage, statusFilter);
  }, [logsPage, statusFilter, loadLogs]);

  const toggleExcludedDept = (dept) => {
    setSettings((prev) => {
      const current = Array.isArray(prev.exclude_departments) ? prev.exclude_departments : [];
      const exists = current.includes(dept);
      return {
        ...prev,
        exclude_departments: exists ? current.filter((d) => d !== dept) : [...current, dept],
      };
    });
  };

  const validateTimeWindows = () => {
    const inStart = settings.missing_in_time || "10:00";
    const inEnd = settings.missing_in_end_time || "11:00";
    const outStart = settings.missing_out_time || "22:00";
    const outEnd = settings.missing_out_end_time || "23:59";
    if (inEnd < inStart) {
      showToast("Missing Time-In end time must be on or after the start time.", "warning");
      return false;
    }
    if (outEnd < outStart) {
      showToast("Missing Time-Out end time must be on or after the start time.", "warning");
      return false;
    }
    return true;
  };

  const handleSave = async () => {
    if (!validateTimeWindows()) return;
    setSaving(true);
    try {
      const res = await saveEmailNotificationSettings(settings);
      if (res?.settings) {
        setSettings({ ...DEFAULT_NOTIF_SETTINGS, ...res.settings });
      }
      showToast("Email notification settings saved!", "success");
    } catch (err) {
      showToast(err.message || "Failed to save notification settings", "error");
    } finally {
      setSaving(false);
    }
  };

  const handlePreview = async () => {
    if (!settings.missing_in_enabled && !settings.missing_out_enabled) {
      showToast("Check at least one rule (Missing Time-In or Missing Time-Out) first.", "warning");
      return;
    }
    if (!validateTimeWindows()) return;
    setPreviewing(true);
    try {
      await saveEmailNotificationSettings(settings);
      const res = await previewMissingPunchNotifications({ mode: "configured" });
      setPreviewResult(res);
    } catch (err) {
      showToast(err.message || "Failed to run preview", "error");
    } finally {
      setPreviewing(false);
    }
  };

  const handleSendTest = async () => {
    const defaultEmail =
      String(settings.admin_emails || "")
        .split(/[,;\n]+/)
        .map((s) => s.trim())
        .find(Boolean) || "multifactors-sales@gmail.com";

    const { value: recipientEmail, isConfirmed } = await Swal.fire({
      title: "Send Test Email",
      input: "email",
      inputLabel: "Recipient Gmail Address",
      inputValue: defaultEmail,
      inputPlaceholder: "you@gmail.com",
      showCancelButton: true,
      confirmButtonText: "Send Test",
      confirmButtonColor: "#237227",
    });

    if (!isConfirmed || !recipientEmail) return;

    setTestingEmail(true);
    try {
      const res = await sendTestNotificationEmail(recipientEmail);
      Swal.fire({
        icon: "success",
        title: "Test Email Sent!",
        html: `<p class="text-sm text-gray-700">Delivered via Resend to <strong>${recipientEmail}</strong>.</p>
               ${res?.id ? `<p class="text-xs text-gray-500 mt-2">Resend ID: <code>${res.id}</code></p>` : ""}`,
        confirmButtonColor: "#237227",
      });
      loadLogs(1, statusFilter);
      setLogsPage(1);
    } catch (err) {
      Swal.fire({
        icon: "error",
        title: "Test Email Failed",
        text: err.message || "Could not send test email via Resend.",
        confirmButtonColor: "#dc2626",
      });
      loadLogs(1, statusFilter);
    } finally {
      setTestingEmail(false);
    }
  };

  const handleRunNow = async () => {
    if (!settings.missing_in_enabled && !settings.missing_out_enabled) {
      showToast("Check at least one rule (Missing Time-In or Missing Time-Out) first.", "warning");
      return;
    }
    if (!validateTimeWindows()) return;
    const activeLabels = [];
    if (settings.missing_in_enabled) activeLabels.push("today's <strong>Missing Time-In</strong>");
    if (settings.missing_out_enabled) {
      activeLabels.push(
        settings.missing_out_scope === "previous_day"
          ? "yesterday's <strong>Missing Time-Out</strong>"
          : "today's <strong>Missing Time-Out</strong>"
      );
    }
    const confirm = await Swal.fire({
      title: "Run Missing-Punch Email Check Now?",
      html: `<p class="text-sm text-gray-600">This will save your current settings, check ${activeLabels.join(" and ")}, and send real Gmail notifications via Resend (skipping anyone already notified for that date).</p>`,
      icon: "question",
      showCancelButton: true,
      confirmButtonText: "Run & Send",
      confirmButtonColor: "#237227",
    });
    if (!confirm.isConfirmed) return;

    setRunningNow(true);
    try {
      await saveEmailNotificationSettings(settings);
      const res = await runMissingPunchNotifications({ mode: "configured" });
      const t = res?.totals || { sent: 0, skipped: 0, failed: 0, alreadySent: 0 };
      Swal.fire({
        icon: t.failed > 0 ? "warning" : "success",
        title: "Check Completed",
        html: `<div class="text-sm text-gray-700 space-y-1">
          <p><strong>Sent:</strong> ${t.sent}</p>
          <p><strong>Already Sent (Deduplicated):</strong> ${t.alreadySent}</p>
          <p><strong>Skipped (No Email):</strong> ${t.skipped}</p>
          ${t.failed > 0 ? `<p class="text-red-600"><strong>Failed:</strong> ${t.failed}</p>` : ""}
        </div>`,
        confirmButtonColor: "#237227",
      });
      setPreviewResult(res);
      loadLogs(1, statusFilter);
      setLogsPage(1);
    } catch (err) {
      Swal.fire("Run Failed", err.message || "Could not execute check.", "error");
    } finally {
      setRunningNow(false);
    }
  };

  const buildBulkDeleteApiPayload = useCallback((f) => {
    const payload = {
      statuses: f.statuses || [],
      types: f.types || [],
    };
    if (f.dateMode === "older_7") payload.olderThanDays = 7;
    else if (f.dateMode === "older_30") payload.olderThanDays = 30;
    else if (f.dateMode === "custom") {
      if (f.dateFrom) payload.dateFrom = f.dateFrom;
      if (f.dateTo) payload.dateTo = f.dateTo;
    }
    return payload;
  }, []);

  const isCustomDateRangeInvalid =
    bulkDeleteFilters.dateMode === "custom" &&
    Boolean(bulkDeleteFilters.dateFrom) &&
    Boolean(bulkDeleteFilters.dateTo) &&
    bulkDeleteFilters.dateTo < bulkDeleteFilters.dateFrom;

  useEffect(() => {
    if (!bulkDeleteOpen) return;
    if (isCustomDateRangeInvalid) {
      setBulkDeletePreview({
        loading: false,
        total: 0,
        breakdown: { sent: 0, failed: 0, skipped: 0 },
        error: "End date must be on or after start date.",
      });
      return;
    }

    let cancelled = false;
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    setBulkDeletePreview((prev) => ({ ...prev, loading: true, error: "" }));

    previewDeleteEmailNotificationLogs(
      buildBulkDeleteApiPayload(bulkDeleteFilters),
      controller ? { signal: controller.signal } : {}
    )
      .then((res) => {
        if (cancelled) return;
        setBulkDeletePreview({
          loading: false,
          total: Number(res?.total || 0),
          breakdown: {
            sent: Number(res?.breakdown?.sent || 0),
            failed: Number(res?.breakdown?.failed || 0),
            skipped: Number(res?.breakdown?.skipped || 0),
          },
          error: "",
        });
      })
      .catch((err) => {
        if (cancelled || err?.name === "AbortError") return;
        setBulkDeletePreview({
          loading: false,
          total: 0,
          breakdown: { sent: 0, failed: 0, skipped: 0 },
          error: err?.message || "Failed to calculate matching logs.",
        });
      });

    return () => {
      cancelled = true;
      if (controller) controller.abort();
    };
  }, [bulkDeleteOpen, bulkDeleteFilters, isCustomDateRangeInvalid, buildBulkDeleteApiPayload]);

  useEffect(() => {
    if (!bulkDeleteOpen && !deleteTargetRow) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        if (bulkDeleteOpen && !clearingLogs) setBulkDeleteOpen(false);
        if (deleteTargetRow && !deletingLogId) setDeleteTargetRow(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [bulkDeleteOpen, clearingLogs, deleteTargetRow, deletingLogId]);

  const handleDeleteLog = (row) => {
    setDeleteTargetRow(row);
  };

  const confirmDeleteSingleLog = async () => {
    if (!deleteTargetRow) return;
    const row = deleteTargetRow;
    setDeletingLogId(row.id);
    try {
      await deleteEmailNotificationLog(row.id);
      setDeleteTargetRow(null);
      showToast("Notification log deleted.", "success");
      const nextPage = logs.length <= 1 && logsPage > 1 ? logsPage - 1 : logsPage;
      if (nextPage !== logsPage) {
        setLogsPage(nextPage);
      } else {
        await loadLogs(nextPage, statusFilter);
      }
    } catch (err) {
      showToast(err.message || "Failed to delete notification log", "error");
    } finally {
      setDeletingLogId(null);
    }
  };

  const openBulkDeleteModal = () => {
    setBulkDeleteFilters({
      ...DEFAULT_BULK_DELETE_FILTERS,
      statuses: statusFilter ? [statusFilter] : [],
    });
    setBulkDeleteOpen(true);
  };

  const toggleBulkStatus = (statusVal) => {
    setBulkDeleteFilters((prev) => {
      const exists = prev.statuses.includes(statusVal);
      const next = exists
        ? prev.statuses.filter((s) => s !== statusVal)
        : [...prev.statuses, statusVal];
      return {
        ...prev,
        statuses: next.length === DELETE_STATUS_OPTIONS.length ? [] : next,
      };
    });
  };

  const toggleBulkType = (typeVal) => {
    const allTypeKeys = Object.keys(TYPE_LABELS);
    setBulkDeleteFilters((prev) => {
      const exists = prev.types.includes(typeVal);
      const next = exists
        ? prev.types.filter((t) => t !== typeVal)
        : [...prev.types, typeVal];
      return {
        ...prev,
        types: next.length === allTypeKeys.length ? [] : next,
      };
    });
  };

  const applyBulkPreset = (presetKey) => {
    if (presetKey === "all") {
      setBulkDeleteFilters({ ...DEFAULT_BULK_DELETE_FILTERS });
    } else if (presetKey === "skipped") {
      setBulkDeleteFilters({ ...DEFAULT_BULK_DELETE_FILTERS, statuses: ["skipped"] });
    } else if (presetKey === "failed_skipped") {
      setBulkDeleteFilters({ ...DEFAULT_BULK_DELETE_FILTERS, statuses: ["failed", "skipped"] });
    } else if (presetKey === "older_30") {
      setBulkDeleteFilters({ ...DEFAULT_BULK_DELETE_FILTERS, dateMode: "older_30" });
    }
  };

  const hasActiveBulkFilters =
    bulkDeleteFilters.statuses.length > 0 ||
    bulkDeleteFilters.types.length > 0 ||
    bulkDeleteFilters.dateMode !== "all";

  const confirmBulkDelete = async () => {
    if (clearingLogs || bulkDeletePreview.loading || bulkDeletePreview.total === 0 || isCustomDateRangeInvalid) {
      return;
    }

    setClearingLogs(true);
    try {
      const payload = buildBulkDeleteApiPayload(bulkDeleteFilters);
      const res = await clearEmailNotificationLogs(payload);
      const deletedCount = Number(res?.deletedCount ?? bulkDeletePreview.total);
      setBulkDeleteOpen(false);
      showToast(`Deleted ${deletedCount} notification log(s).`, "success");
      if (logsPage !== 1) {
        setLogsPage(1);
      } else {
        await loadLogs(1, statusFilter);
      }
    } catch (err) {
      showToast(err.message || "Failed to delete notification logs", "error");
    } finally {
      setClearingLogs(false);
    }
  };

  const copyText = (text) => {
    if (navigator?.clipboard?.writeText) {
      navigator.clipboard.writeText(text);
      showToast("Copied to clipboard", "success");
    }
  };

  const cronLines = buildCronLines(
    settings.missing_in_time,
    settings.missing_in_end_time,
    settings.missing_out_time,
    settings.missing_out_end_time,
    cronEndpoint
  );

  if (loading) {
    return (
      <div className="py-12 text-center text-gray-500 font-medium">
        Loading email notification settings...
      </div>
    );
  }

  return (
    <div className="w-full space-y-6 text-left">
      {/* Resend Status Banner */}
      <div
        className={`flex flex-wrap items-center justify-between gap-3 p-4 rounded-xl border ${
          resendConfigured
            ? "bg-emerald-50 border-emerald-200 text-emerald-900"
            : "bg-amber-50 border-amber-200 text-amber-900"
        }`}
      >
        <div className="flex items-start gap-3">
          {resendConfigured ? (
            <FiCheckCircle className="text-xl text-[#237227] mt-0.5 shrink-0" />
          ) : (
            <FiAlertTriangle className="text-xl text-amber-600 mt-0.5 shrink-0" />
          )}
          <div>
            <div className="font-bold text-sm">
              {resendConfigured
                ? "Resend API Connected"
                : "RESEND_API_KEY Not Configured on Server"}
            </div>
            <div className="text-xs opacity-90 mt-0.5">
              {resendConfigured ? (
                <>
                  Sender: <code className="font-semibold">{fromEmail}</code>
                </>
              ) : (
                <>
                  Add <code>RESEND_API_KEY</code> and <code>RESEND_FROM_EMAIL</code> to{" "}
                  <code>.env.local</code> and restart the backend server.
                </>
              )}
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={handleSendTest}
          disabled={testingEmail}
          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold bg-[#237227] text-white border-none cursor-pointer disabled:opacity-60"
        >
          <FiSend /> {testingEmail ? "Sending..." : "Send Test Email"}
        </button>
      </div>

      {/* Main Config Cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {/* Card 1: Automation & Recipients */}
        <div className="card-box p-6 bg-gray-50 rounded-xl border border-gray-200">
          <div className="flex items-center gap-2.5 mb-5">
            <FiMail className="text-xl text-[#237227]" />
            <h3 className="text-lg font-bold text-gray-800 m-0">
              Automation &amp; Recipients
            </h3>
          </div>

          <div className="space-y-4">
            <label className="flex items-center justify-between gap-3 p-3 bg-white rounded-lg border border-gray-200 cursor-pointer">
              <div>
                <div className="text-sm font-bold text-gray-800">
                  Enable Automated Missing-Punch Emails
                </div>
                <div className="text-xs text-gray-500">
                  Automatically send alerts on scheduled workdays
                </div>
              </div>
              <input
                type="checkbox"
                checked={Boolean(settings.enabled)}
                onChange={(e) =>
                  setSettings((prev) => ({ ...prev, enabled: e.target.checked }))
                }
                className="w-5 h-5 accent-[#237227] cursor-pointer"
              />
            </label>

            <label className="flex items-center gap-2.5 text-sm font-medium text-gray-700 cursor-pointer">
              <input
                type="checkbox"
                checked={Boolean(settings.send_to_admin)}
                onChange={(e) =>
                  setSettings((prev) => ({ ...prev, send_to_admin: e.target.checked }))
                }
                className="w-4 h-4 accent-[#237227] cursor-pointer"
              />
              Send Admin / HR Daily Summary Digest
            </label>

            <label className="flex items-center gap-2.5 text-sm font-medium text-gray-700 cursor-pointer">
              <input
                type="checkbox"
                checked={Boolean(settings.send_to_employee)}
                onChange={(e) =>
                  setSettings((prev) => ({
                    ...prev,
                    send_to_employee: e.target.checked,
                  }))
                }
                className="w-4 h-4 accent-[#237227] cursor-pointer"
              />
              Send Individual Reminder to Employee Gmail (when saved in Persons)
            </label>

            <div>
              <label className="block text-sm font-semibold text-gray-700 mb-1.5">
                Admin / HR Recipient Gmail(s)
              </label>
              <input
                type="text"
                value={settings.admin_emails || ""}
                onChange={(e) =>
                  setSettings((prev) => ({ ...prev, admin_emails: e.target.value }))
                }
                placeholder="multifactors-sales@gmail.com, hr@gmail.com"
                className="w-full py-2.5 px-3 text-sm border border-gray-300 rounded-lg bg-white text-gray-800"
              />
              <p className="text-xs text-gray-500 mt-1 mb-0">
                Separate multiple Gmail addresses with commas.
              </p>
            </div>
          </div>
        </div>

        {/* Card 2: Schedule & Rules */}
        <div className="card-box p-6 bg-gray-50 rounded-xl border border-gray-200">
          <div className="flex items-center gap-2.5 mb-5">
            <FiClock className="text-xl text-[#237227]" />
            <h3 className="text-lg font-bold text-gray-800 m-0">
              Schedule &amp; Rules (Asia/Manila)
            </h3>
          </div>

          <div className="space-y-4">
            <div className="p-3 bg-white rounded-lg border border-gray-200">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                <label className="flex items-center gap-2 text-sm font-semibold text-gray-800 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(settings.missing_in_enabled)}
                    onChange={(e) =>
                      setSettings((prev) => ({
                        ...prev,
                        missing_in_enabled: e.target.checked,
                      }))
                    }
                    className="w-4 h-4 accent-[#237227] cursor-pointer"
                  />
                  Missing Time-In Check (Today)
                </label>
                <div className="flex items-center gap-1.5">
                  <input
                    type="time"
                    aria-label="Missing Time-In Check Time"
                    value={settings.missing_in_time || "10:00"}
                    onChange={(e) =>
                      setSettings((prev) => ({
                        ...prev,
                        missing_in_time: e.target.value,
                      }))
                    }
                    className="py-1 px-2 text-sm border border-gray-300 rounded-md bg-white text-gray-800"
                  />
                  <span className="text-xs font-medium text-gray-500">to</span>
                  <input
                    type="time"
                    aria-label="Missing Time-In End Time"
                    value={settings.missing_in_end_time || "11:00"}
                    onChange={(e) =>
                      setSettings((prev) => ({
                        ...prev,
                        missing_in_end_time: e.target.value,
                      }))
                    }
                    className="py-1 px-2 text-sm border border-gray-300 rounded-md bg-white text-gray-800"
                  />
                </div>
              </div>
              <p className="text-xs text-gray-500 m-0">
                Alerts employees with no morning punch between{" "}
                <strong>{formatTime12h(settings.missing_in_time)}</strong> and{" "}
                <strong>{formatTime12h(settings.missing_in_end_time)}</strong>.
              </p>
            </div>

            <div className="p-3 bg-white rounded-lg border border-gray-200">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                <label className="flex items-center gap-2 text-sm font-semibold text-gray-800 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(settings.missing_out_enabled)}
                    onChange={(e) =>
                      setSettings((prev) => ({
                        ...prev,
                        missing_out_enabled: e.target.checked,
                      }))
                    }
                    className="w-4 h-4 accent-[#237227] cursor-pointer"
                  />
                  Missing Time-Out Check
                </label>
                <div className="flex items-center gap-1.5">
                  <input
                    type="time"
                    aria-label="Missing Time-Out Check Time"
                    value={settings.missing_out_time || "22:00"}
                    onChange={(e) =>
                      setSettings((prev) => ({
                        ...prev,
                        missing_out_time: e.target.value,
                      }))
                    }
                    className="py-1 px-2 text-sm border border-gray-300 rounded-md bg-white text-gray-800"
                  />
                  <span className="text-xs font-medium text-gray-500">to</span>
                  <input
                    type="time"
                    aria-label="Missing Time-Out End Time"
                    value={settings.missing_out_end_time || "23:59"}
                    onChange={(e) =>
                      setSettings((prev) => ({
                        ...prev,
                        missing_out_end_time: e.target.value,
                      }))
                    }
                    className="py-1 px-2 text-sm border border-gray-300 rounded-md bg-white text-gray-800"
                  />
                </div>
              </div>
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <span className="text-xs font-medium text-gray-600">Check Date:</span>
                <select
                  aria-label="Missing Time-Out Check Scope"
                  value={settings.missing_out_scope || "same_day"}
                  onChange={(e) =>
                    setSettings((prev) => ({
                      ...prev,
                      missing_out_scope: e.target.value,
                    }))
                  }
                  className="py-1 px-2 text-xs border border-gray-300 rounded-md bg-white text-gray-800"
                >
                  <option value="same_day">Same Day (Today)</option>
                  <option value="previous_day">Next Morning (Previous Workday)</option>
                </select>
              </div>
              <p className="text-xs text-gray-500 m-0">
                {settings.missing_out_scope === "previous_day" ? (
                  <>
                    Checks previous workday after overnight shifts (&lt;3:00 AM) have synced, between{" "}
                    <strong>{formatTime12h(settings.missing_out_time)}</strong> and{" "}
                    <strong>{formatTime12h(settings.missing_out_end_time)}</strong>.
                  </>
                ) : (
                  <>
                    Checks today&apos;s shifts with a Time-In and no Time-Out between{" "}
                    <strong>{formatTime12h(settings.missing_out_time)}</strong> and{" "}
                    <strong>{formatTime12h(settings.missing_out_end_time)}</strong>.
                  </>
                )}
              </p>
            </div>

            <div className="flex flex-wrap gap-5 pt-1">
              <label className="flex items-center gap-2 text-sm font-medium text-gray-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(settings.skip_weekends)}
                  onChange={(e) =>
                    setSettings((prev) => ({ ...prev, skip_weekends: e.target.checked }))
                  }
                  className="w-4 h-4 accent-[#237227] cursor-pointer"
                />
                Skip Weekends (Sat–Sun)
              </label>

              <label className="flex items-center gap-2 text-sm font-medium text-gray-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(settings.skip_holidays)}
                  onChange={(e) =>
                    setSettings((prev) => ({ ...prev, skip_holidays: e.target.checked }))
                  }
                  className="w-4 h-4 accent-[#237227] cursor-pointer"
                />
                Skip Holidays
              </label>
            </div>
          </div>
        </div>
      </div>

      {/* Optional Excluded Departments for Missing Time-In */}
      {availableDepartments.length > 0 && (
        <div className="card-box p-5 bg-gray-50 rounded-xl border border-gray-200">
          <div className="flex items-center gap-2 mb-2">
            <FiUsers className="text-lg text-[#237227]" />
            <h3 className="text-sm font-bold text-gray-800 m-0">
              Exclude Departments from Daily Missing Time-In Alerts (Optional)
            </h3>
          </div>
          <p className="text-xs text-gray-500 mt-0 mb-3">
            Useful for <strong>ON CALL</strong> departments who do not report every weekday. (If they do time in and miss time-out, they will still receive a Missing Time-Out reminder.)
          </p>
          <div className="flex flex-wrap gap-2">
            {availableDepartments.map((dept) => {
              const selected = (settings.exclude_departments || []).includes(dept);
              return (
                <button
                  key={dept}
                  type="button"
                  onClick={() => toggleExcludedDept(dept)}
                  className={`px-3 py-1.5 rounded-full text-xs font-semibold cursor-pointer border transition-colors ${
                    selected
                      ? "bg-[#237227] text-white border-[#237227]"
                      : "bg-white text-gray-700 border-gray-300 hover:border-[#237227]"
                  }`}
                >
                  {selected ? "✓ " : "+ "}
                  {dept}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Action Buttons Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2.5">
          <button
            type="button"
            onClick={handlePreview}
            disabled={previewing}
            className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-lg text-sm font-semibold bg-white text-gray-800 border border-gray-300 cursor-pointer disabled:opacity-60"
          >
            <FiEye /> {previewing ? "Checking..." : "Preview Missing Punches"}
          </button>
          <button
            type="button"
            onClick={handleRunNow}
            disabled={runningNow}
            className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-lg text-sm font-semibold bg-amber-600 text-white border-none cursor-pointer disabled:opacity-60"
          >
            <FiPlay /> {runningNow ? "Running..." : "Run Check Now"}
          </button>
        </div>

        <button
          type="button"
          onClick={handleSave}
          disabled={saving}
          className="px-8 py-2.5 rounded-lg text-sm font-semibold bg-[#237227] text-white border-none cursor-pointer disabled:opacity-60"
        >
          {saving ? "Saving..." : "Save Notification Settings"}
        </button>
      </div>

      {/* Inline Dry-Run Preview Results */}
      {previewResult && Array.isArray(previewResult.checks) && (
        <div className="p-5 bg-white rounded-xl border border-emerald-200 shadow-sm space-y-4">
          <div className="flex items-center justify-between">
            <h4 className="text-sm font-bold text-gray-800 m-0">
              {previewResult.dryRun ? "Dry-Run Preview (No Emails Sent)" : "Latest Run Results"}
            </h4>
            <button
              type="button"
              onClick={() => setPreviewResult(null)}
              className="text-xs text-gray-500 bg-transparent border-none cursor-pointer"
            >
              Dismiss
            </button>
          </div>

          {previewResult.checks.map((chk) => (
            <div key={`${chk.checkType}-${chk.workDate}`} className="border-t border-gray-100 pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                <span className="text-xs font-bold uppercase tracking-wide text-[#237227]">
                  {chk.checkType === "missing_in" ? "Missing Time-In" : "Missing Time-Out"} —{" "}
                  {chk.workDate}
                </span>
                <span className="text-xs text-gray-500">
                  {chk.skippedReason
                    ? `Skipped: ${chk.skippedReason}`
                    : `${chk.flagged.length} flagged out of ${chk.totalChecked} checked${
                        chk.skippedOnLeaveCount > 0
                          ? ` (${chk.skippedOnLeaveCount} on leave — skipped)`
                          : ""
                      }`}
                </span>
              </div>

              {!chk.skippedReason && chk.flagged.length > 0 && (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs border-collapse">
                    <thead>
                      <tr className="bg-gray-50 text-gray-600 border-b border-gray-200">
                        <th className="py-2 px-2.5 text-left">ID</th>
                        <th className="py-2 px-2.5 text-left">Employee</th>
                        <th className="py-2 px-2.5 text-left">Department</th>
                        <th className="py-2 px-2.5 text-left">Time-In</th>
                        <th className="py-2 px-2.5 text-left">Employee Email</th>
                      </tr>
                    </thead>
                    <tbody>
                      {chk.flagged.map((f) => (
                        <tr key={`${chk.checkType}-${f.personId}`} className="border-b border-gray-100">
                          <td className="py-2 px-2.5">{f.personId}</td>
                          <td className="py-2 px-2.5 font-semibold text-gray-800">{f.name}</td>
                          <td className="py-2 px-2.5 text-gray-600">{f.department || "—"}</td>
                          <td className="py-2 px-2.5 text-gray-600">{f.recordedTimeIn || "—"}</td>
                          <td className="py-2 px-2.5">
                            {f.email ? (
                              <span className="text-[#237227] font-medium">{f.email}</span>
                            ) : (
                              <span className="inline-block px-2 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200">
                                No email on file
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* cPanel Cron Job Helper */}
      <div className="p-4 bg-gray-50 rounded-xl border border-gray-200">
        <button
          type="button"
          onClick={() => setShowCronHelp((v) => !v)}
          className="w-full flex items-center justify-between text-left bg-transparent border-none cursor-pointer p-0"
        >
          <span className="inline-flex items-center gap-2 text-sm font-bold text-gray-800">
            <FiTerminal className="text-[#237227]" /> cPanel Cron Job Setup (Recommended for Guaranteed Delivery)
          </span>
          <span className="text-xs font-semibold text-[#237227]">
            {showCronHelp ? "Hide" : "Show Commands"}
          </span>
        </button>

        {showCronHelp && (
          <div className="mt-3 space-y-3 text-xs text-gray-600">
            <p className="m-0">
              Because cPanel Node.js (Phusion Passenger) can sleep when idle, add this Cron Job in{" "}
              <strong>cPanel → Cron Jobs</strong> (replace <code>YOUR_SYNC_SERVICE_TOKEN</code> with
              your <code>SYNC_SERVICE_TOKEN</code> from <code>.env.local</code>):
            </p>
            {cronLines.map((line, i) => (
              <div key={i} className="p-3 bg-white rounded-lg border border-gray-200 space-y-1.5">
                <div className="font-semibold text-gray-700">{line.label}</div>
                <div className="flex items-center justify-between gap-2 bg-gray-900 text-emerald-300 font-mono text-[11px] p-2.5 rounded overflow-x-auto">
                  <code>
                    {line.expr} {line.cmd}
                  </code>
                  <button
                    type="button"
                    onClick={() => copyText(line.cmd)}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded bg-gray-700 text-white border-none cursor-pointer shrink-0"
                  >
                    <FiCopy /> Copy
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Recent Delivery History */}
      <div className="p-5 bg-white rounded-xl border border-gray-200 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div>
            <h3 className="text-base font-bold text-gray-800 m-0">
              Notification Delivery History
            </h3>
            <p className="text-xs text-gray-500 m-0 mt-0.5">
              {logsTotal} total logged notification event(s)
            </p>
          </div>
          <div className="flex items-center gap-2">
            <select
              aria-label="Filter notification logs by status"
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setLogsPage(1);
              }}
              className="py-1.5 px-2.5 text-xs border border-gray-300 rounded-md bg-white text-gray-700"
            >
              <option value="">All Statuses</option>
              <option value="sent">Sent</option>
              <option value="failed">Failed</option>
              <option value="skipped">Skipped</option>
            </select>
            <button
              type="button"
              onClick={() => loadLogs(logsPage, statusFilter)}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md text-xs font-semibold bg-gray-100 text-gray-700 border border-gray-200 cursor-pointer"
            >
              <FiRefreshCw /> Refresh
            </button>
            <button
              type="button"
              onClick={openBulkDeleteModal}
              disabled={clearingLogs || logsLoading || logsTotal === 0}
              title="Customize and delete notification delivery history"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold bg-rose-50 text-rose-700 border border-rose-200 hover:bg-rose-100 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              <FiTrash2 /> Delete History
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs border-collapse min-w-[700px]">
            <thead>
              <tr className="bg-gray-50 text-gray-600 border-b border-gray-200 uppercase">
                <th className="py-2.5 px-2.5 text-left">Sent At</th>
                <th className="py-2.5 px-2.5 text-left">Work Date</th>
                <th className="py-2.5 px-2.5 text-left">Type</th>
                <th className="py-2.5 px-2.5 text-left">Target</th>
                <th className="py-2.5 px-2.5 text-left">Recipient</th>
                <th className="py-2.5 px-2.5 text-left">Status</th>
                <th className="py-2.5 px-2.5 text-left">Resend ID / Note</th>
                <th className="py-2.5 px-2.5 text-right">Action</th>
              </tr>
            </thead>
            <tbody>
              {logsLoading ? (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-gray-400">
                    Loading notification logs...
                  </td>
                </tr>
              ) : logs.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-gray-400">
                    No notification emails sent yet.
                  </td>
                </tr>
              ) : (
                logs.map((row) => {
                  const typeMeta = TYPE_LABELS[row.notification_type] || {
                    label: row.notification_type,
                    cls: "bg-gray-100 text-gray-700 border-gray-200",
                  };
                  const statusCls =
                    STATUS_BADGES[row.status] || "bg-gray-100 text-gray-700 border-gray-200";
                  return (
                    <tr key={row.id} className="border-b border-gray-100">
                      <td className="py-2.5 px-2.5 whitespace-nowrap text-gray-700">
                        {row.sent_at ? new Date(row.sent_at).toLocaleString() : "—"}
                      </td>
                      <td className="py-2.5 px-2.5 whitespace-nowrap text-gray-700">
                        {String(row.work_date || "").slice(0, 10)}
                      </td>
                      <td className="py-2.5 px-2.5 whitespace-nowrap">
                        <span className={`inline-block px-2 py-0.5 rounded border font-semibold ${typeMeta.cls}`}>
                          {typeMeta.label}
                        </span>
                      </td>
                      <td className="py-2.5 px-2.5 font-medium text-gray-800">
                        {row.target_person_name || "—"}
                      </td>
                      <td className="py-2.5 px-2.5 text-gray-700">{row.recipient_email}</td>
                      <td className="py-2.5 px-2.5 whitespace-nowrap">
                        <span className={`inline-block px-2 py-0.5 rounded border font-semibold uppercase text-[10px] ${statusCls}`}>
                          {row.status}
                        </span>
                      </td>
                      <td className="py-2.5 px-2.5 text-gray-500 max-w-[220px] truncate" title={row.error_message || row.provider_message_id || ""}>
                        {row.error_message || row.provider_message_id || "—"}
                      </td>
                      <td className="py-2.5 px-2.5 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => handleDeleteLog(row)}
                          disabled={deletingLogId === row.id || clearingLogs}
                          aria-label={`Delete notification log ${row.id}`}
                          title="Delete log entry"
                          className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs font-semibold text-red-600 bg-red-50 hover:bg-red-100 border border-red-200 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          <FiTrash2 size={12} /> {deletingLogId === row.id ? "..." : "Delete"}
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {logsTotalPages > 1 && (
          <div className="flex items-center justify-between mt-4 text-xs text-gray-600">
            <span>
              Page {logsPage} of {logsTotalPages}
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={logsPage <= 1}
                onClick={() => setLogsPage((p) => Math.max(1, p - 1))}
                className="px-3 py-1 rounded border border-gray-300 bg-white cursor-pointer disabled:opacity-50"
              >
                Prev
              </button>
              <button
                type="button"
                disabled={logsPage >= logsTotalPages}
                onClick={() => setLogsPage((p) => Math.min(logsTotalPages, p + 1))}
                className="px-3 py-1 rounded border border-gray-300 bg-white cursor-pointer disabled:opacity-50"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Modern Customizable Bulk Delete History Modal */}
      {bulkDeleteOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-history-modal-title"
            className="fixed inset-0 m-0 z-[9999] flex items-center justify-center p-4 bg-slate-900/55 backdrop-blur-sm"
            onClick={() => {
              if (!clearingLogs) setBulkDeleteOpen(false);
            }}
          >
            <div
              className="w-full max-w-xl bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden text-left animate-scaleIn"
              onClick={(e) => e.stopPropagation()}
            >
              {/* Modal Header */}
              <div className="flex items-start justify-between gap-3 px-6 pt-5 pb-4 border-b border-slate-200/80">
              <div className="flex items-center gap-3.5">
                <div className="w-11 h-11 rounded-xl bg-rose-50 border border-rose-100 flex items-center justify-center text-rose-600 shrink-0">
                  <FiTrash2 className="text-lg" />
                </div>
                <div>
                  <h3
                    id="delete-history-modal-title"
                    className="text-base font-bold text-slate-900 m-0"
                  >
                    Delete Notification History
                  </h3>
                  <p className="text-xs text-slate-500 m-0 mt-0.5">
                    Choose a preset or customize filters to remove specific delivery logs
                  </p>
                </div>
              </div>
              <button
                type="button"
                aria-label="Close delete history modal"
                disabled={clearingLogs}
                onClick={() => setBulkDeleteOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 bg-transparent border-none cursor-pointer transition-colors"
              >
                <FiX className="text-lg" />
              </button>
            </div>

            {/* Modal Body */}
            <div className="px-6 py-5 space-y-5 max-h-[72vh] overflow-y-auto">
              {/* Quick Presets */}
              <div>
                <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-2">
                  <FiSliders size={12} /> Quick Presets
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {[
                    {
                      key: "all",
                      label: "All History",
                      active: !hasActiveBulkFilters,
                    },
                    {
                      key: "skipped",
                      label: "Skipped Only",
                      active:
                        bulkDeleteFilters.statuses.length === 1 &&
                        bulkDeleteFilters.statuses[0] === "skipped" &&
                        bulkDeleteFilters.types.length === 0 &&
                        bulkDeleteFilters.dateMode === "all",
                    },
                    {
                      key: "failed_skipped",
                      label: "Failed & Skipped",
                      active:
                        bulkDeleteFilters.statuses.length === 2 &&
                        bulkDeleteFilters.statuses.includes("failed") &&
                        bulkDeleteFilters.statuses.includes("skipped") &&
                        bulkDeleteFilters.types.length === 0 &&
                        bulkDeleteFilters.dateMode === "all",
                    },
                    {
                      key: "older_30",
                      label: "Older than 30d",
                      active:
                        bulkDeleteFilters.statuses.length === 0 &&
                        bulkDeleteFilters.types.length === 0 &&
                        bulkDeleteFilters.dateMode === "older_30",
                    },
                  ].map((preset) => (
                    <button
                      key={preset.key}
                      type="button"
                      onClick={() => applyBulkPreset(preset.key)}
                      className={`px-3 py-2 rounded-xl text-xs font-semibold border cursor-pointer transition-all text-center ${
                        preset.active
                          ? "bg-slate-900 text-white border-slate-900 shadow-sm"
                          : "bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100 hover:border-slate-300"
                      }`}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Filter by Status */}
              <div>
                <div className="flex items-center justify-between mb-2">
                  <span className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                    <FiFilter size={12} /> Delivery Status
                  </span>
                  <span className="text-[11px] text-slate-400">
                    {bulkDeleteFilters.statuses.length === 0
                      ? "All statuses included"
                      : `${bulkDeleteFilters.statuses.length} selected`}
                  </span>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      setBulkDeleteFilters((prev) => ({ ...prev, statuses: [] }))
                    }
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold border cursor-pointer transition-all ${
                      bulkDeleteFilters.statuses.length === 0
                        ? "bg-slate-900 text-white border-slate-900"
                        : "bg-white text-slate-600 border-slate-200 hover:border-slate-300"
                    }`}
                  >
                    All Statuses
                  </button>
                  {DELETE_STATUS_OPTIONS.map((opt) => {
                    const selected = bulkDeleteFilters.statuses.includes(opt.value);
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => toggleBulkStatus(opt.value)}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border cursor-pointer transition-all ${
                          selected
                            ? opt.activeCls
                            : "bg-white text-slate-600 border-slate-200 hover:border-slate-300"
                        }`}
                      >
                        <span className={`w-2 h-2 rounded-full ${opt.dot}`} />
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Filter by Notification Type */}
              <div>
                <div className="flex items-center justify-between mb-2">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                    Notification Type
                  </span>
                  <span className="text-[11px] text-slate-400">
                    {bulkDeleteFilters.types.length === 0
                      ? "All types included"
                      : `${bulkDeleteFilters.types.length} selected`}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      setBulkDeleteFilters((prev) => ({ ...prev, types: [] }))
                    }
                    className={`px-2.5 py-1 rounded-lg text-xs font-semibold border cursor-pointer transition-all ${
                      bulkDeleteFilters.types.length === 0
                        ? "bg-slate-900 text-white border-slate-900"
                        : "bg-white text-slate-600 border-slate-200 hover:border-slate-300"
                    }`}
                  >
                    All Types
                  </button>
                  {Object.entries(TYPE_LABELS).map(([key, meta]) => {
                    const selected = bulkDeleteFilters.types.includes(key);
                    return (
                      <button
                        key={key}
                        type="button"
                        onClick={() => toggleBulkType(key)}
                        className={`px-2.5 py-1 rounded-lg text-xs font-semibold border cursor-pointer transition-all ${
                          selected
                            ? `${meta.cls} ring-1 ring-slate-300`
                            : "bg-white text-slate-600 border-slate-200 hover:border-slate-300"
                        }`}
                      >
                        {meta.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Time Range */}
              <div>
                <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-2">
                  <FiCalendar size={12} /> Time Range
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 p-1 bg-slate-100 rounded-xl">
                  {[
                    { value: "all", label: "All Time" },
                    { value: "older_7", label: "Older than 7d" },
                    { value: "older_30", label: "Older than 30d" },
                    { value: "custom", label: "Custom Dates" },
                  ].map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() =>
                        setBulkDeleteFilters((prev) => ({ ...prev, dateMode: opt.value }))
                      }
                      className={`py-1.5 px-2.5 rounded-lg text-xs font-semibold border-none cursor-pointer transition-all ${
                        bulkDeleteFilters.dateMode === opt.value
                          ? "bg-white text-slate-900 shadow-sm"
                          : "bg-transparent text-slate-600 hover:text-slate-900"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                {bulkDeleteFilters.dateMode === "custom" && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-3 p-3 rounded-xl bg-slate-50 border border-slate-200">
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                        Work Date From
                      </label>
                      <input
                        type="date"
                        aria-label="Delete From Date"
                        value={bulkDeleteFilters.dateFrom}
                        onChange={(e) =>
                          setBulkDeleteFilters((prev) => ({
                            ...prev,
                            dateFrom: e.target.value,
                          }))
                        }
                        className="w-full py-1.5 px-2.5 text-xs border border-slate-300 rounded-lg bg-white text-slate-800"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                        Work Date To
                      </label>
                      <input
                        type="date"
                        aria-label="Delete To Date"
                        value={bulkDeleteFilters.dateTo}
                        onChange={(e) =>
                          setBulkDeleteFilters((prev) => ({
                            ...prev,
                            dateTo: e.target.value,
                          }))
                        }
                        className="w-full py-1.5 px-2.5 text-xs border border-slate-300 rounded-lg bg-white text-slate-800"
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* Live Impact Preview Banner */}
              <div
                className={`p-4 rounded-xl border ${
                  bulkDeletePreview.error
                    ? "bg-amber-50 border-amber-200"
                    : bulkDeletePreview.total > 0
                    ? "bg-rose-50/80 border-rose-200"
                    : "bg-slate-50 border-slate-200"
                }`}
              >
                {bulkDeletePreview.loading ? (
                  <div className="flex items-center gap-2 text-xs font-medium text-slate-600">
                    <FiRefreshCw className="animate-spin" /> Calculating matching notification logs...
                  </div>
                ) : bulkDeletePreview.error ? (
                  <div className="flex items-center gap-2 text-xs font-semibold text-amber-800">
                    <FiAlertTriangle className="shrink-0" /> {bulkDeletePreview.error}
                  </div>
                ) : bulkDeletePreview.total === 0 ? (
                  <div className="text-xs font-medium text-slate-600">
                    No notification logs match your selected filters.
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    <div className="flex items-start gap-2.5">
                      <FiAlertTriangle className="text-rose-600 text-base mt-0.5 shrink-0" />
                      <div className="text-xs text-rose-900">
                        <div className="font-bold text-sm">
                          {bulkDeletePreview.total} notification log
                          {bulkDeletePreview.total === 1 ? "" : "s"} will be permanently deleted
                        </div>
                        <div className="text-rose-700/90 mt-0.5">
                          This action cannot be undone.
                        </div>
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2 pt-1">
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-white text-emerald-700 border border-emerald-200">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                        Sent: {bulkDeletePreview.breakdown.sent}
                      </span>
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-white text-rose-700 border border-rose-200">
                        <span className="w-1.5 h-1.5 rounded-full bg-rose-500" />
                        Failed: {bulkDeletePreview.breakdown.failed}
                      </span>
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-white text-slate-700 border border-slate-200">
                        <span className="w-1.5 h-1.5 rounded-full bg-slate-400" />
                        Skipped: {bulkDeletePreview.breakdown.skipped}
                      </span>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Modal Footer */}
            <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4 bg-slate-50 border-t border-slate-200/80">
              <div>
                {hasActiveBulkFilters && (
                  <button
                    type="button"
                    disabled={clearingLogs}
                    onClick={() => setBulkDeleteFilters({ ...DEFAULT_BULK_DELETE_FILTERS })}
                    className="text-xs font-semibold text-slate-500 hover:text-slate-800 bg-transparent border-none cursor-pointer p-0"
                  >
                    Reset filters
                  </button>
                )}
              </div>
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  disabled={clearingLogs}
                  onClick={() => setBulkDeleteOpen(false)}
                  className="px-4 py-2 rounded-xl text-xs font-semibold bg-white text-slate-700 border border-slate-300 hover:bg-slate-100 cursor-pointer transition-colors disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={
                    clearingLogs ||
                    bulkDeletePreview.loading ||
                    bulkDeletePreview.total === 0 ||
                    isCustomDateRangeInvalid
                  }
                  onClick={confirmBulkDelete}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white border-none cursor-pointer shadow-sm transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <FiTrash2 size={13} />
                  {clearingLogs
                    ? "Deleting..."
                    : `Delete ${bulkDeletePreview.total} Record${bulkDeletePreview.total === 1 ? "" : "s"}`}
                </button>
              </div>
            </div>
          </div>
        </div>,
          document.body
        )}

      {/* Modern Single-Row Delete Confirmation Modal */}
      {deleteTargetRow &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-single-log-title"
            className="fixed inset-0 m-0 z-[9999] flex items-center justify-center p-4 bg-slate-900/55 backdrop-blur-sm"
            onClick={() => {
              if (!deletingLogId) setDeleteTargetRow(null);
            }}
          >
            <div
              className="w-full max-w-md bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden text-left animate-scaleIn"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start justify-between gap-3 px-6 pt-5 pb-4 border-b border-slate-200/80">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-rose-50 border border-rose-100 flex items-center justify-center text-rose-600 shrink-0">
                    <FiTrash2 className="text-base" />
                  </div>
                  <div>
                    <h3
                      id="delete-single-log-title"
                      className="text-base font-bold text-slate-900 m-0"
                    >
                      Delete Notification Log?
                    </h3>
                    <p className="text-xs text-slate-500 m-0 mt-0.5">
                      This delivery record will be permanently removed
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  aria-label="Close delete confirmation"
                  disabled={Boolean(deletingLogId)}
                  onClick={() => setDeleteTargetRow(null)}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 bg-transparent border-none cursor-pointer"
                >
                  <FiX className="text-lg" />
                </button>
              </div>

              <div className="px-6 py-4">
                <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 text-xs space-y-2">
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-500">Target</span>
                    <span className="font-semibold text-slate-800">
                      {deleteTargetRow.target_person_name || "—"}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-500">Recipient</span>
                    <span className="text-slate-700 truncate max-w-[230px]">
                      {deleteTargetRow.recipient_email || "—"}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-500">Work Date</span>
                    <span className="text-slate-700">
                      {String(deleteTargetRow.work_date || "").slice(0, 10) || "—"}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2 items-center">
                    <span className="text-slate-500">Type / Status</span>
                    <span className="inline-flex items-center gap-1.5">
                      <span className="font-semibold text-slate-800">
                        {(TYPE_LABELS[deleteTargetRow.notification_type] &&
                          TYPE_LABELS[deleteTargetRow.notification_type].label) ||
                          deleteTargetRow.notification_type}
                      </span>
                      <span
                        className={`inline-block px-1.5 py-0.5 rounded border font-semibold uppercase text-[10px] ${
                          STATUS_BADGES[deleteTargetRow.status] ||
                          "bg-gray-100 text-gray-700 border-gray-200"
                        }`}
                      >
                        {deleteTargetRow.status}
                      </span>
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-end gap-2.5 px-6 py-4 bg-slate-50 border-t border-slate-200/80">
                <button
                  type="button"
                  disabled={Boolean(deletingLogId)}
                  onClick={() => setDeleteTargetRow(null)}
                  className="px-4 py-2 rounded-xl text-xs font-semibold bg-white text-slate-700 border border-slate-300 hover:bg-slate-100 cursor-pointer disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={Boolean(deletingLogId)}
                  onClick={confirmDeleteSingleLog}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white border-none cursor-pointer shadow-sm disabled:opacity-50"
                >
                  <FiTrash2 size={13} />
                  {deletingLogId ? "Deleting..." : "Delete Log"}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
