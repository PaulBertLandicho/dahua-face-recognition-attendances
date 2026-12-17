import React, { useEffect, useState, useCallback } from "react";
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
} from "react-icons/fi";
import {
  fetchEmailNotificationSettings,
  saveEmailNotificationSettings,
  fetchEmailNotificationLogs,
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
  test: { label: "Test Email", cls: "bg-emerald-50 text-[#237227] border-emerald-200" },
};

const STATUS_BADGES = {
  sent: "bg-emerald-50 text-[#237227] border-emerald-200",
  failed: "bg-red-50 text-red-700 border-red-200",
  skipped: "bg-gray-100 text-gray-600 border-gray-200",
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
                    : `${chk.flagged.length} flagged out of ${chk.totalChecked} checked`}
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
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs border-collapse min-w-[640px]">
            <thead>
              <tr className="bg-gray-50 text-gray-600 border-b border-gray-200 uppercase">
                <th className="py-2.5 px-2.5 text-left">Sent At</th>
                <th className="py-2.5 px-2.5 text-left">Work Date</th>
                <th className="py-2.5 px-2.5 text-left">Type</th>
                <th className="py-2.5 px-2.5 text-left">Target</th>
                <th className="py-2.5 px-2.5 text-left">Recipient</th>
                <th className="py-2.5 px-2.5 text-left">Status</th>
                <th className="py-2.5 px-2.5 text-left">Resend ID / Note</th>
              </tr>
            </thead>
            <tbody>
              {logsLoading ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-gray-400">
                    Loading notification logs...
                  </td>
                </tr>
              ) : logs.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-gray-400">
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
    </div>
  );
}
