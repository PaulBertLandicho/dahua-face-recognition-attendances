// src/LeaveForm/EmployeeLeaveForm.js
// Mobile-responsive Employee Absence / Leave Request Form
// Mirrors the official Multifactors Sales "Absence Request" company form,
// gated by FaceVerificationGate so employees can only submit for themselves.
import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import FaceVerificationGate from "../CameraAttendance/FaceVerificationGate";
import SignaturePad from "../components/SignaturePad";
import {
  OFFICIAL_LEAVE_TYPES,
  LEAVE_DURATION_OPTIONS,
  ATTACHMENT_RECOMMENDED_TYPES,
  compressLeaveAttachmentFile,
  formatAttachmentBytes,
  computeWorkingLeaveDays,
  submitLeaveRequest,
  fetchMyRecentLeaveRequests,
  fetchLeaveRangeHolidays,
  withdrawMyLeaveRequest,
} from "../utils/leaveApi";
import { downloadLeaveFormPdf } from "../AdminPage/LeaveModals/generateLeaveFormPdf";
import { setActiveFaceToken } from "../utils/authSession";
import {
  FiHome,
  FiFileText,
  FiCalendar,
  FiCheckCircle,
  FiAlertTriangle,
  FiRefreshCw,
  FiUser,
  FiPhone,
  FiWifiOff,
  FiClock,
  FiChevronDown,
  FiChevronUp,
  FiSend,
  FiShield,
  FiDownload,
  FiPaperclip,
  FiTrash2,
  FiUpload,
  FiX,
  FiRotateCcw,
} from "react-icons/fi";

const POLICY_NOTICE_TEXT =
  "You must submit requests for absences, other than sick leave, two days prior to the first day you will be absent.";
const DEFAULT_LEAVE_SESSION_MS = 30 * 60 * 1000; // 30 minutes

function resolveTokenExpiryMs(token, explicitExpiresAt) {
  if (explicitExpiresAt && Number.isFinite(Number(explicitExpiresAt))) {
    return Number(explicitExpiresAt);
  }
  if (token && typeof token === "string" && !token.startsWith("offline_token_")) {
    const parts = token.split(".");
    if (parts.length >= 2) {
      try {
        const b64 = parts[0].replace(/-/g, "+").replace(/_/g, "/");
        const padded = b64.padEnd(Math.ceil(b64.length / 4) * 4, "=");
        const decoded = JSON.parse(atob(padded));
        if (decoded && Number.isFinite(Number(decoded.exp))) {
          return Number(decoded.exp);
        }
      } catch (_) {}
    }
    return Date.now() + DEFAULT_LEAVE_SESSION_MS;
  }
  return null;
}

function formatRemainingCountdown(totalSeconds) {
  const s = Math.max(0, Math.floor(Number(totalSeconds || 0)));
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  if (mins >= 3) return `${mins}m left`;
  return `${mins}:${String(secs).padStart(2, "0")} left`;
}

function getLocalTodayYmd() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
    now.getDate()
  ).padStart(2, "0")}`;
}

function diffDaysYmd(fromYmd, toYmd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromYmd || "") || !/^\d{4}-\d{2}-\d{2}$/.test(toYmd || "")) {
    return 0;
  }
  const [y1, m1, d1] = fromYmd.split("-").map(Number);
  const [y2, m2, d2] = toYmd.split("-").map(Number);
  const utc1 = Date.UTC(y1, m1 - 1, d1);
  const utc2 = Date.UTC(y2, m2 - 1, d2);
  return Math.round((utc2 - utc1) / 86400000);
}

function formatReadableDate(ymd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ymd || ""))) return ymd || "";
  const [y, m, d] = String(ymd).split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function formatRefNo(id) {
  const n = Number(id || 0);
  return n > 0 ? `AR-${String(n).padStart(6, "0")}` : "";
}

const STATUS_PILL_STYLES = {
  submitted: "bg-indigo-50 text-indigo-700 border-indigo-200",
  approved: "bg-emerald-50 text-[#237227] border-emerald-200",
  rejected: "bg-red-50 text-red-700 border-red-200",
  withdrawn: "bg-gray-100 text-gray-600 border-gray-300",
};

export default function EmployeeLeaveForm() {
  const [now, setNow] = useState(() => new Date());
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== "undefined" ? navigator.onLine : true
  );

  // Face Verification state
  const [verifiedPerson, setVerifiedPerson] = useState(null);
  const [verificationToken, setVerificationToken] = useState(null);
  const [tokenExpiresAt, setTokenExpiresAt] = useState(null);
  const [verifiedOffline, setVerifiedOffline] = useState(false);
  const [reverifyOpen, setReverifyOpen] = useState(false);
  const [sessionNotice, setSessionNotice] = useState("");

  // Leave form state
  const todayYmd = getLocalTodayYmd();
  const [managerName, setManagerName] = useState("");
  const [suggestedManagers, setSuggestedManagers] = useState([]);
  const [leaveType, setLeaveType] = useState("Sick");
  const [otherLeaveType, setOtherLeaveType] = useState("");
  const [startDate, setStartDate] = useState(todayYmd);
  const [endDate, setEndDate] = useState(todayYmd);
  const [durationType, setDurationType] = useState("full_day");
  const [rangeHolidays, setRangeHolidays] = useState([]);
  const [reason, setReason] = useState("");
  const [contactNumber, setContactNumber] = useState("");
  const [employeeSignature, setEmployeeSignature] = useState("");
  const [attachment, setAttachment] = useState(null); // { dataUrl, name, mime, sizeBytes }
  const [attachmentLoading, setAttachmentLoading] = useState(false);
  const [attachmentError, setAttachmentError] = useState("");
  const attachmentInputRef = useRef(null);

  // Submission & history state
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState("");
  const [submittedResult, setSubmittedResult] = useState(null);
  const [recentLeaves, setRecentLeaves] = useState([]);
  const [loadingRecent, setLoadingRecent] = useState(false);
  const [showRecent, setShowRecent] = useState(false);
  const [downloadingPdfId, setDownloadingPdfId] = useState(null);
  const [withdrawTarget, setWithdrawTarget] = useState(null);
  const [withdrawing, setWithdrawing] = useState(false);
  const [recentFeedback, setRecentFeedback] = useState(null); // { type: "success" | "error", text: string }

  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      setActiveFaceToken(null);
    };
  }, []);

  const loadRecentLeaves = useCallback(async (token) => {
    if (!token || String(token).startsWith("offline_token_")) return;
    setLoadingRecent(true);
    try {
      const res = await fetchMyRecentLeaveRequests(token);
      const list = Array.isArray(res?.data) ? res.data : [];
      setRecentLeaves(list);
      if (Array.isArray(res?.managers)) {
        setSuggestedManagers(res.managers);
      }
      const lastUsedManager = list.find((r) => r?.manager_name && String(r.manager_name).trim())?.manager_name;
      if (lastUsedManager) {
        setManagerName((prev) => (prev && prev.trim() ? prev : String(lastUsedManager).trim()));
      }
    } catch (_) {
      // Non-critical
    } finally {
      setLoadingRecent(false);
    }
  }, []);

  const handleFaceVerified = useCallback(
    ({ person, token, isOffline, expiresAt }) => {
      setVerifiedPerson(person);
      setVerificationToken(token);
      setTokenExpiresAt(!isOffline ? resolveTokenExpiryMs(token, expiresAt) : null);
      setVerifiedOffline(Boolean(isOffline));
      setActiveFaceToken(!isOffline ? token : null);
      setFormError("");
      setSessionNotice("");
      if (!isOffline && token) {
        loadRecentLeaves(token);
      }
    },
    [loadRecentLeaves]
  );

  const handleReverifySuccess = useCallback(
    ({ person, token, isOffline, expiresAt }) => {
      if (isOffline || !token || String(token).startsWith("offline_token_")) {
        setReverifyOpen(false);
        setFormError(
          "Online face verification is required to refresh your session. Please check your internet connection and try again."
        );
        return;
      }
      if (verifiedPerson && String(person?.id) !== String(verifiedPerson.id)) {
        setReverifyOpen(false);
        setFormError(
          `Re-verification matched ${person?.name || "another employee"} instead of ${verifiedPerson.name}. To file a leave for a different employee, tap Switch User.`
        );
        return;
      }
      setVerificationToken(token);
      setTokenExpiresAt(resolveTokenExpiryMs(token, expiresAt));
      setVerifiedOffline(false);
      setActiveFaceToken(token);
      setFormError("");
      setRecentFeedback(null);
      setSessionNotice("Face session refreshed for 30 minutes — your form inputs were preserved.");
      setReverifyOpen(false);
      loadRecentLeaves(token);
    },
    [verifiedPerson, loadRecentLeaves]
  );

  const handleResetVerification = () => {
    setActiveFaceToken(null);
    setVerifiedPerson(null);
    setVerificationToken(null);
    setTokenExpiresAt(null);
    setVerifiedOffline(false);
    setReverifyOpen(false);
    setSessionNotice("");
    setSubmittedResult(null);
    setFormError("");
    setEmployeeSignature("");
    setAttachment(null);
    setAttachmentError("");
    if (attachmentInputRef.current) attachmentInputRef.current.value = "";
    setWithdrawTarget(null);
    setRecentFeedback(null);
    setRecentLeaves([]);
  };

  const handleAttachmentChange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setAttachmentError("");
    setAttachmentLoading(true);
    try {
      const processed = await compressLeaveAttachmentFile(file);
      setAttachment(processed);
    } catch (err) {
      setAttachmentError(err?.message || "Could not process attachment.");
    } finally {
      setAttachmentLoading(false);
      if (attachmentInputRef.current) attachmentInputRef.current.value = "";
    }
  };

  const handleRemoveAttachment = () => {
    setAttachment(null);
    setAttachmentError("");
    if (attachmentInputRef.current) attachmentInputRef.current.value = "";
  };

  const handleDownloadLeavePdf = async (leaveObj) => {
    if (!leaveObj) return;
    const key = leaveObj.id || "submitted";
    setDownloadingPdfId(key);
    setRecentFeedback(null);
    try {
      await downloadLeaveFormPdf(leaveObj, verifiedPerson);
    } catch (err) {
      setRecentFeedback({
        type: "error",
        text: err?.message || "Could not generate PDF copy.",
      });
    } finally {
      setDownloadingPdfId(null);
    }
  };

  const handleConfirmWithdraw = async () => {
    if (!withdrawTarget || withdrawing) return;
    if (!isOnline || verifiedOffline || !verificationToken || String(verificationToken).startsWith("offline_token_")) {
      setRecentFeedback({
        type: "error",
        text: "An active online face verification session is required to withdraw a request.",
      });
      setWithdrawTarget(null);
      return;
    }

    setWithdrawing(true);
    setRecentFeedback(null);
    try {
      const res = await withdrawMyLeaveRequest(withdrawTarget.id, verificationToken);
      const updated = res?.data;
      setRecentLeaves((prev) =>
        prev.map((item) =>
          Number(item.id) === Number(withdrawTarget.id)
            ? { ...item, ...(updated || {}), status: "withdrawn" }
            : item
        )
      );
      if (
        submittedResult?.leaveRequest &&
        Number(submittedResult.leaveRequest.id) === Number(withdrawTarget.id)
      ) {
        setSubmittedResult((prev) =>
          prev
            ? { ...prev, leaveRequest: { ...prev.leaveRequest, status: "withdrawn" } }
            : prev
        );
      }
      setWithdrawTarget(null);
      setRecentFeedback({
        type: "success",
        text: `Request ${formatRefNo(withdrawTarget.id)} withdrawn. You can now submit a new request for those dates if needed.`,
      });
    } catch (err) {
      const isAuthExpired = err?.code === "FACE_TOKEN_INVALID" || err?.status === 401;
      if (isAuthExpired) {
        setTokenExpiresAt(Date.now() - 1000);
      }
      const msg = isAuthExpired
        ? "Your 30-minute face verification session expired. Tap Re-verify Face to continue."
        : err?.message || "Could not withdraw leave request.";
      setWithdrawTarget(null);
      setRecentFeedback({ type: "error", text: msg });
    } finally {
      setWithdrawing(false);
    }
  };

  useEffect(() => {
    if (!withdrawTarget && !reverifyOpen) return undefined;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        if (reverifyOpen) setReverifyOpen(false);
        else if (withdrawTarget && !withdrawing) setWithdrawTarget(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [withdrawTarget, withdrawing, reverifyOpen]);

  const remainingSessionSeconds = useMemo(() => {
    if (verifiedOffline || !tokenExpiresAt) return null;
    return Math.max(0, Math.floor((tokenExpiresAt - now.getTime()) / 1000));
  }, [verifiedOffline, tokenExpiresAt, now]);

  const isSessionExpired = remainingSessionSeconds !== null && remainingSessionSeconds <= 0;
  const isSessionExpiringSoon =
    remainingSessionSeconds !== null && remainingSessionSeconds > 0 && remainingSessionSeconds <= 180;

  const handleStartDateChange = (nextStart) => {
    setStartDate(nextStart);
    if (nextStart && endDate && endDate < nextStart) {
      setEndDate(nextStart);
    }
    if (nextStart && endDate && nextStart !== endDate) {
      setDurationType("full_day");
    }
  };

  const handleEndDateChange = (nextEnd) => {
    setEndDate(nextEnd);
    if (nextEnd && startDate && nextEnd !== startDate) {
      setDurationType("full_day");
    }
  };

  const isSingleDay = Boolean(startDate && endDate && startDate === endDate);

  useEffect(() => {
    if (
      !verifiedPerson ||
      verifiedOffline ||
      !verificationToken ||
      String(verificationToken).startsWith("offline_token_") ||
      !startDate ||
      !endDate ||
      endDate <= startDate
    ) {
      setRangeHolidays([]);
      return undefined;
    }

    let cancelled = false;
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    fetchLeaveRangeHolidays(
      { startDate, endDate },
      verificationToken,
      controller ? { signal: controller.signal } : {}
    )
      .then((res) => {
        if (!cancelled && Array.isArray(res?.holidays)) {
          setRangeHolidays(res.holidays);
        }
      })
      .catch(() => {
        if (!cancelled) setRangeHolidays([]);
      });

    return () => {
      cancelled = true;
      if (controller) controller.abort();
    };
  }, [verifiedPerson, verifiedOffline, verificationToken, startDate, endDate]);

  const workingDaysInfo = useMemo(
    () => computeWorkingLeaveDays(startDate, endDate, durationType, rangeHolidays),
    [startDate, endDate, durationType, rangeHolidays]
  );

  const computedDays = workingDaysInfo.workingDays;

  const showTwoDayPolicyWarning = useMemo(() => {
    if (!leaveType || leaveType === "Sick" || !startDate) return false;
    const leadDays = diffDaysYmd(getLocalTodayYmd(), startDate);
    return leadDays < 2;
  }, [leaveType, startDate]);

  const formattedTime = now.toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });
  const formattedDate = now.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });

  const handleSubmit = async (e) => {
    e.preventDefault();
    setFormError("");

    if (!isOnline || verifiedOffline || !verificationToken || String(verificationToken).startsWith("offline_token_")) {
      setFormError(
        "An active internet connection and online face verification are required to submit a leave form so attendance and notifications update immediately."
      );
      return;
    }
    if (isSessionExpired) {
      setFormError(
        "Your face verification session expired (30 min limit). Tap Re-verify Face to refresh without losing your form."
      );
      return;
    }
    if (!leaveType) {
      setFormError("Please select a Type of Absence.");
      return;
    }
    if (leaveType === "Other" && !otherLeaveType.trim()) {
      setFormError("Please specify your absence type under Other.");
      return;
    }
    if (!startDate || !endDate) {
      setFormError("Please select both From and To dates.");
      return;
    }
    if (endDate < startDate) {
      setFormError("End date (To) cannot be earlier than Start date (From).");
      return;
    }
    if (workingDaysInfo.calendarDays > 60) {
      setFormError("Leave request cannot exceed 60 consecutive days.");
      return;
    }
    if (computedDays <= 0) {
      setFormError(
        "The selected date range contains only weekends or holidays (0 working days). Please pick valid working date(s)."
      );
      return;
    }
    if (!reason.trim()) {
      setFormError("Please enter the reason for your absence.");
      return;
    }
    if (!employeeSignature) {
      setFormError("Please draw or upload your Employee Signature before submitting.");
      return;
    }

    setSubmitting(true);
    try {
      const res = await submitLeaveRequest(
        {
          manager_name: managerName.trim(),
          leave_type: leaveType,
          other_leave_type: leaveType === "Other" ? otherLeaveType.trim() : "",
          start_date: startDate,
          end_date: endDate,
          duration_type: isSingleDay ? durationType : "full_day",
          reason: reason.trim(),
          contact_number: contactNumber.trim(),
          employee_signature: employeeSignature,
          ...(attachment
            ? {
                attachment_data: attachment.dataUrl,
                attachment_name: attachment.name,
                attachment_mime: attachment.mime,
              }
            : {}),
        },
        verificationToken
      );

      setSubmittedResult(res);
      setSessionNotice("");
      loadRecentLeaves(verificationToken);
    } catch (err) {
      const msg = err?.message || "Could not submit your leave form. Please try again.";
      setFormError(msg);
      if (err?.code === "FACE_TOKEN_INVALID" || err?.status === 401) {
        setTokenExpiresAt(Date.now() - 1000);
        setFormError(
          "Your face verification session expired (30 min limit). Tap Re-verify Face to refresh without losing your form."
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitAnother = () => {
    setSubmittedResult(null);
    setFormError("");
    setReason("");
    setOtherLeaveType("");
    setEmployeeSignature("");
    setAttachment(null);
    setAttachmentError("");
    if (attachmentInputRef.current) attachmentInputRef.current.value = "";
    const today = getLocalTodayYmd();
    setStartDate(today);
    setEndDate(today);
    setDurationType("full_day");
  };

  // STEP 1: Gate with existing FaceVerificationGate so employees can only file leave for themselves
  if (!verifiedPerson) {
    return (
      <FaceVerificationGate
        purpose="leave"
        onVerified={handleFaceVerified}
        locationPoint="Leave Form Verification"
        locationStatus="ok"
        locationMessage="Verify your identity to open the Absence Request form"
        formattedTime={formattedTime}
        formattedDate={formattedDate}
      />
    );
  }

  return (
    <div className="min-h-screen w-full bg-[#f4f7f5] text-gray-900 font-sans flex flex-col text-left">
      {/* Top Bar */}
      <header className="sticky top-0 z-30 bg-white border-b border-gray-200 shadow-[0_2px_10px_rgba(0,0,0,0.04)]">
        <div className="max-w-2xl mx-auto px-3.5 sm:px-6 py-2.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <Link
              to="/"
              aria-label="Back to Portal"
              title="Back to Portal"
              className="shrink-0 w-9 h-9 rounded-full bg-gray-100 hover:bg-gray-200 text-gray-700 flex items-center justify-center transition-colors no-underline"
            >
              <FiHome className="text-base" />
            </Link>
            <img
              src="/image/logosidebar.jpg"
              alt="Multifactors Sales Logo"
              className="h-7 sm:h-8 object-contain shrink-0"
            />
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {!isOnline && (
              <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-[11px] font-bold bg-amber-50 text-amber-700 border border-amber-200">
                <FiWifiOff className="text-xs" /> Offline
              </span>
            )}
            <button
              type="button"
              onClick={handleResetVerification}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold bg-gray-100 hover:bg-gray-200 text-gray-700 border-none cursor-pointer"
            >
              <FiRefreshCw className="text-xs" />
              <span className="hidden xs:inline">Switch User</span>
              <span className="xs:hidden">Switch</span>
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 w-full max-w-2xl mx-auto px-3.5 sm:px-6 py-5 sm:py-8 space-y-4">
        {/* Offline Warning Banner */}
        {(!isOnline || verifiedOffline) && (
          <div className="p-3.5 rounded-2xl bg-amber-50 border border-amber-200 text-amber-900 flex items-start gap-2.5 text-xs sm:text-sm">
            <FiAlertTriangle className="text-amber-600 text-lg shrink-0 mt-0.5" />
            <div>
              <strong className="block">Internet Connection Required</strong>
              <span>
                You verified offline or lost connection. Reconnect to the internet and tap{" "}
                <strong>Switch User</strong> to re-verify online before submitting your leave form.
              </span>
            </div>
          </div>
        )}

        {/* SUCCESS CONFIRMATION VIEW */}
        {submittedResult?.leaveRequest ? (
          <div className="bg-white rounded-3xl border border-emerald-200 shadow-sm p-5 sm:p-8 text-center space-y-5">
            <div className="w-16 h-16 mx-auto rounded-full bg-emerald-50 border-4 border-emerald-400 text-[#237227] flex items-center justify-center text-3xl">
              <FiCheckCircle />
            </div>

            <div>
              <span className="inline-block px-3 py-1 rounded-full bg-emerald-50 text-[#237227] border border-emerald-200 text-xs font-mono font-bold mb-2">
                {formatRefNo(submittedResult.leaveRequest.id)}
              </span>
              <h1 className="text-xl sm:text-2xl font-extrabold text-gray-900 m-0">
                Absence Request Submitted!
              </h1>
              <p className="text-xs sm:text-sm text-gray-600 mt-1.5 mb-0">
                Your request has been saved and is ready for Manager review in PDF format.
              </p>
            </div>

            {/* Automated System Actions Confirmed */}
            <div className="text-left bg-emerald-50/70 border border-emerald-200 rounded-2xl p-4 space-y-2 text-xs sm:text-sm text-emerald-950">
              <div className="flex items-start gap-2">
                <FiCheckCircle className="text-[#237227] shrink-0 mt-0.5" />
                <span>
                  <strong>Attendance Record Logged:</strong> Marked as{" "}
                  <span className="font-bold underline">&ldquo;submitted a leave form.&rdquo;</span>{" "}
                  for{" "}
                  <strong>
                    {formatReadableDate(submittedResult.leaveRequest.start_date)}
                    {submittedResult.leaveRequest.end_date !==
                    submittedResult.leaveRequest.start_date
                      ? ` – ${formatReadableDate(submittedResult.leaveRequest.end_date)}`
                      : ""}
                  </strong>
                  .
                </span>
              </div>
              <div className="flex items-start gap-2">
                <FiShield className="text-[#237227] shrink-0 mt-0.5" />
                <span>
                  <strong>Notifications Paused:</strong> Automated Missing Time-In and Missing
                  Time-Out email alerts are suppressed for the covered leave date(s).
                </span>
              </div>
            </div>

            {/* Summary Card */}
            <div className="text-left bg-gray-50 border border-gray-200 rounded-2xl p-4 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs sm:text-sm">
              <div>
                <span className="text-gray-400 block text-[11px] uppercase font-semibold">Employee</span>
                <strong className="text-gray-900">
                  {submittedResult.leaveRequest.employee_name} (#{submittedResult.leaveRequest.person_id})
                </strong>
              </div>
              <div>
                <span className="text-gray-400 block text-[11px] uppercase font-semibold">Department</span>
                <span className="text-gray-800">{submittedResult.leaveRequest.department || "—"}</span>
              </div>
              <div>
                <span className="text-gray-400 block text-[11px] uppercase font-semibold">Type of Absence</span>
                <strong className="text-[#237227]">
                  {submittedResult.leaveRequest.leave_type}
                  {submittedResult.leaveRequest.leave_type === "Other" &&
                  submittedResult.leaveRequest.other_leave_type
                    ? ` (${submittedResult.leaveRequest.other_leave_type})`
                    : ""}
                </strong>
              </div>
              <div>
                <span className="text-gray-400 block text-[11px] uppercase font-semibold">Duration</span>
                <span className="text-gray-800">
                  {submittedResult.leaveRequest.total_days}{" "}
                  {Number(submittedResult.leaveRequest.total_days) === 1 ? "day" : "days"}
                </span>
              </div>
              {submittedResult.leaveRequest.manager_name && (
                <div className="sm:col-span-2">
                  <span className="text-gray-400 block text-[11px] uppercase font-semibold">Manager</span>
                  <span className="text-gray-800">{submittedResult.leaveRequest.manager_name}</span>
                </div>
              )}
              {submittedResult.leaveRequest.attachment_name && (
                <div className="sm:col-span-2">
                  <span className="text-gray-400 block text-[11px] uppercase font-semibold">
                    Supporting Document
                  </span>
                  <span className="inline-flex items-center gap-1.5 text-gray-800 font-medium mt-0.5">
                    <FiPaperclip className="text-[#237227]" />
                    {submittedResult.leaveRequest.attachment_name}
                  </span>
                </div>
              )}
              <div className="sm:col-span-2">
                <span className="text-gray-400 block text-[11px] uppercase font-semibold">Reason for Absence</span>
                <p className="m-0 mt-0.5 text-gray-800 whitespace-pre-wrap">
                  {submittedResult.leaveRequest.reason}
                </p>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row gap-2.5 pt-2">
              <button
                type="button"
                disabled={downloadingPdfId === (submittedResult.leaveRequest.id || "submitted")}
                onClick={() => handleDownloadLeavePdf(submittedResult.leaveRequest)}
                className="flex-1 min-h-[46px] py-2.5 px-4 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-sm border-none cursor-pointer inline-flex items-center justify-center gap-2 disabled:opacity-60"
              >
                <FiDownload />
                {downloadingPdfId === (submittedResult.leaveRequest.id || "submitted")
                  ? "Preparing PDF..."
                  : "Download PDF Copy"}
              </button>
              <button
                type="button"
                onClick={handleSubmitAnother}
                className="flex-1 min-h-[46px] py-2.5 px-4 rounded-xl bg-[#237227] hover:bg-[#1a541c] text-white font-bold text-sm border-none cursor-pointer"
              >
                Submit Another Request
              </button>
              <Link
                to="/"
                className="flex-1 min-h-[46px] py-2.5 px-4 rounded-xl border border-gray-300 bg-white hover:bg-gray-50 text-gray-800 font-bold text-sm no-underline inline-flex items-center justify-center"
              >
                Back to Home Portal
              </Link>
            </div>
          </div>
        ) : (
          /* OFFICIAL COMPANY ABSENCE REQUEST FORM CARD */
          <form
            onSubmit={handleSubmit}
            className="bg-white rounded-3xl border border-gray-200 shadow-[0_10px_30px_rgba(0,0,0,0.05)] overflow-hidden"
          >
            {/* Company Letterhead matching official paper form */}
            <div className="px-5 pt-6 pb-4 text-center border-b border-gray-100 bg-gradient-to-b from-white to-gray-50/60">
              <img
                src="/image/logosidebar.jpg"
                alt="Multifactors Sales"
                className="h-10 sm:h-12 mx-auto object-contain mb-2"
              />
              <p className="text-[10px] sm:text-[11px] text-gray-500 m-0 tracking-wide">
                0005 JUAN C. LEGASPI ST., UBALDO LAYA, ILIGAN CITY
              </p>
              <h1 className="text-xl sm:text-2xl font-extrabold text-[#4B89B8] mt-3 mb-0">
                Absence Request
              </h1>
            </div>

            <div className="p-4 sm:p-6 space-y-5">
              {/* Verified Employee Badge (Absence Information — Auto-filled) */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm sm:text-base font-bold text-[#4B89B8] m-0">
                    Absence Information
                  </h2>
                  <div className="flex items-center gap-1.5">
                    {isSessionExpired ? (
                      <button
                        type="button"
                        onClick={() => setReverifyOpen(true)}
                        className="inline-flex items-center gap-1 text-[11px] font-bold text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 px-2.5 py-0.5 rounded-full cursor-pointer"
                      >
                        <FiRefreshCw className="text-xs" /> Session expired — Re-verify
                      </button>
                    ) : isSessionExpiringSoon ? (
                      <button
                        type="button"
                        onClick={() => setReverifyOpen(true)}
                        title="Tap to refresh your 30-minute face session without losing form data"
                        className="inline-flex items-center gap-1 text-[11px] font-bold text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-200 px-2.5 py-0.5 rounded-full cursor-pointer"
                      >
                        <FiClock className="text-xs" />{" "}
                        {formatRemainingCountdown(remainingSessionSeconds)} • Re-verify
                      </button>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-[11px] font-bold text-[#237227] bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 rounded-full">
                        <FiShield className="text-xs" /> Face Verified
                        {remainingSessionSeconds !== null && (
                          <span className="font-semibold opacity-80">
                            • {formatRemainingCountdown(remainingSessionSeconds)}
                          </span>
                        )}
                      </span>
                    )}
                  </div>
                </div>

                {sessionNotice && (
                  <div className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-[#237227] text-xs flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-medium">
                      <FiCheckCircle className="shrink-0" /> {sessionNotice}
                    </span>
                    <button
                      type="button"
                      aria-label="Dismiss session notice"
                      onClick={() => setSessionNotice("")}
                      className="text-emerald-700 bg-transparent border-none cursor-pointer p-0.5 flex items-center"
                    >
                      <FiX size={14} />
                    </button>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-gray-50 p-3.5 rounded-2xl border border-gray-200/80 text-xs sm:text-sm">
                  <div>
                    <span className="text-[11px] font-semibold text-gray-500 uppercase block">
                      Employee Name
                    </span>
                    <div className="font-bold text-gray-900 mt-0.5 flex items-center gap-1.5">
                      <FiUser className="text-[#237227] shrink-0" />
                      <span className="truncate">{verifiedPerson.name}</span>
                    </div>
                  </div>

                  <div>
                    <span className="text-[11px] font-semibold text-gray-500 uppercase block">
                      Employee Number
                    </span>
                    <div className="font-mono font-bold text-gray-900 mt-0.5">
                      {verifiedPerson.id}
                    </div>
                  </div>

                  <div className="sm:col-span-2">
                    <span className="text-[11px] font-semibold text-gray-500 uppercase block">
                      Department
                    </span>
                    <div className="font-semibold text-gray-800 mt-0.5">
                      {verifiedPerson.department || "—"}
                    </div>
                  </div>
                </div>

                {/* Manager Input (directly from company paper form) */}
                <div>
                  <label
                    htmlFor="leave-manager"
                    className="block text-xs sm:text-sm font-bold text-gray-800 mb-1.5"
                  >
                    Manager / Immediate Supervisor
                  </label>
                  <input
                    id="leave-manager"
                    type="text"
                    list="leave-manager-suggestions"
                    value={managerName}
                    onChange={(e) => setManagerName(e.target.value)}
                    placeholder="Enter or choose your Manager / Supervisor"
                    maxLength={255}
                    className="w-full min-h-[44px] px-3.5 py-2.5 text-sm border border-gray-300 rounded-xl bg-white text-gray-900 outline-none focus:border-[#237227] focus:ring-2 focus:ring-[#237227]/15"
                  />
                  {suggestedManagers.length > 0 && (
                    <datalist id="leave-manager-suggestions">
                      {suggestedManagers.map((mgr) => (
                        <option key={mgr} value={mgr} />
                      ))}
                    </datalist>
                  )}
                </div>
              </div>

              {/* Type of Absence Requested — Exact 8 options from company form */}
              <div>
                <label className="block text-xs sm:text-sm font-bold text-gray-800 mb-2">
                  Type of Absence Requested <span className="text-red-500">*</span>
                </label>
                <div className="grid grid-cols-2 gap-2">
                  {OFFICIAL_LEAVE_TYPES.map((typeOption) => {
                    const selected = leaveType === typeOption;
                    return (
                      <button
                        key={typeOption}
                        type="button"
                        aria-label={typeOption}
                        onClick={() => setLeaveType(typeOption)}
                        className={`w-full min-w-0 min-h-[44px] px-2.5 sm:px-3 py-2 rounded-xl border text-left text-xs sm:text-sm font-semibold flex items-center gap-2 cursor-pointer transition-all overflow-hidden ${
                          selected
                            ? "bg-[#237227]/10 border-[#237227] text-[#1a541c] shadow-xs"
                            : "bg-white border-gray-200 text-gray-700 hover:border-gray-300"
                        }`}
                      >
                        <span
                          className={`w-4 h-4 rounded border flex items-center justify-center shrink-0 text-[10px] font-bold ${
                            selected
                              ? "bg-[#237227] border-[#237227] text-white"
                              : "bg-white border-gray-300"
                          }`}
                        >
                          {selected ? "✓" : ""}
                        </span>
                        <span className="min-w-0 leading-tight break-words">
                          {typeOption.includes("/")
                            ? typeOption.split("/").map((part, idx, arr) => (
                                <React.Fragment key={idx}>
                                  {part}
                                  {idx < arr.length - 1 && (
                                    <>
                                      /<wbr />
                                    </>
                                  )}
                                </React.Fragment>
                              ))
                            : typeOption}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {leaveType === "Other" && (
                  <div className="mt-2.5">
                    <input
                      type="text"
                      value={otherLeaveType}
                      onChange={(e) => setOtherLeaveType(e.target.value)}
                      placeholder="Please specify type of absence..."
                      maxLength={120}
                      required
                      className="w-full min-h-[44px] px-3.5 py-2 text-sm border border-gray-300 rounded-xl bg-white text-gray-900 outline-none focus:border-[#237227]"
                    />
                  </div>
                )}
              </div>

              {/* Dates of Absence: From / To */}
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs sm:text-sm font-bold text-gray-800 flex items-center gap-1.5">
                    <FiCalendar className="text-[#237227]" />
                    Dates of Absence <span className="text-red-500">*</span>
                  </label>
                  {startDate && endDate && endDate >= startDate && (
                    <span
                      className={`px-2.5 py-0.5 rounded-full border text-xs font-bold ${
                        computedDays > 0
                          ? "bg-emerald-50 border-emerald-200 text-[#237227]"
                          : "bg-red-50 border-red-200 text-red-700"
                      }`}
                    >
                      {computedDays}{" "}
                      {isSingleDay
                        ? computedDays === 1
                          ? "Day"
                          : "Days"
                        : computedDays === 1
                        ? "Working Day"
                        : "Working Days"}
                    </span>
                  )}
                </div>

                {!isSingleDay &&
                  (workingDaysInfo.skippedWeekends > 0 ||
                    workingDaysInfo.skippedHolidays.length > 0) && (
                    <div className="text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded-xl px-3 py-2">
                      Excludes{" "}
                      {[
                        workingDaysInfo.skippedWeekends > 0
                          ? `${workingDaysInfo.skippedWeekends} weekend ${
                              workingDaysInfo.skippedWeekends === 1 ? "day" : "days"
                            }`
                          : null,
                        workingDaysInfo.skippedHolidays.length > 0
                          ? `${workingDaysInfo.skippedHolidays.length} ${
                              workingDaysInfo.skippedHolidays.length === 1 ? "holiday" : "holidays"
                            } (${workingDaysInfo.skippedHolidays
                              .map((h) => h.description)
                              .join(", ")})`
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" and ")}{" "}
                      from your leave count.
                    </div>
                  )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label
                      htmlFor="leave-start-date"
                      className="block text-xs font-semibold text-gray-600 mb-1"
                    >
                      From
                    </label>
                    <input
                      id="leave-start-date"
                      type="date"
                      value={startDate}
                      onChange={(e) => handleStartDateChange(e.target.value)}
                      required
                      className="w-full min-h-[44px] px-3.5 py-2 text-sm border border-gray-300 rounded-xl bg-white text-gray-900 outline-none focus:border-[#237227]"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="leave-end-date"
                      className="block text-xs font-semibold text-gray-600 mb-1"
                    >
                      To
                    </label>
                    <input
                      id="leave-end-date"
                      type="date"
                      value={endDate}
                      min={startDate || undefined}
                      onChange={(e) => handleEndDateChange(e.target.value)}
                      required
                      className="w-full min-h-[44px] px-3.5 py-2 text-sm border border-gray-300 rounded-xl bg-white text-gray-900 outline-none focus:border-[#237227]"
                    />
                  </div>
                </div>

                {/* Single-day Full / Half-Day toggle */}
                {isSingleDay && (
                  <div>
                    <span className="block text-xs font-semibold text-gray-600 mb-1.5">
                      Duration
                    </span>
                    <div className="grid grid-cols-3 gap-2">
                      {LEAVE_DURATION_OPTIONS.map((opt) => {
                        const active = durationType === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() => setDurationType(opt.value)}
                            className={`min-h-[40px] px-2 py-2 rounded-xl border text-xs font-semibold cursor-pointer transition-all ${
                              active
                                ? "bg-[#237227] border-[#237227] text-white"
                                : "bg-white border-gray-200 text-gray-700 hover:border-gray-300"
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {/* Reason for Absence */}
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label
                    htmlFor="leave-reason"
                    className="text-xs sm:text-sm font-bold text-gray-800"
                  >
                    Reason for Absence <span className="text-red-500">*</span>
                  </label>
                  <span className="text-[11px] text-gray-400">{reason.length}/1000</span>
                </div>
                <textarea
                  id="leave-reason"
                  rows={4}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  maxLength={1000}
                  required
                  placeholder="State the reason for your absence request..."
                  className="w-full p-3.5 text-sm border border-gray-300 rounded-xl bg-white text-gray-900 outline-none focus:border-[#237227] focus:ring-2 focus:ring-[#237227]/15 resize-y"
                />
              </div>

              {/* Contact Number while on Leave (Optional) */}
              <div>
                <label
                  htmlFor="leave-contact"
                  className="block text-xs sm:text-sm font-bold text-gray-800 mb-1.5 flex items-center gap-1.5"
                >
                  <FiPhone className="text-[#237227] text-xs" />
                  Contact Number while on Leave{" "}
                  <span className="text-gray-400 font-normal text-xs">(Optional)</span>
                </label>
                <input
                  id="leave-contact"
                  type="tel"
                  value={contactNumber}
                  onChange={(e) => setContactNumber(e.target.value)}
                  placeholder="e.g. 09XX-XXX-XXXX"
                  maxLength={64}
                  className="w-full min-h-[44px] px-3.5 py-2.5 text-sm border border-gray-300 rounded-xl bg-white text-gray-900 outline-none focus:border-[#237227]"
                />
              </div>

              {/* Optional Supporting Document / Medical Certificate Upload */}
              <div className="p-3.5 rounded-2xl bg-gray-50 border border-gray-200/80 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="text-xs sm:text-sm font-bold text-gray-800 flex items-center gap-1.5">
                    <FiPaperclip className="text-[#237227]" />
                    Supporting Document / Medical Certificate{" "}
                    <span className="text-gray-400 font-normal text-xs">(Optional)</span>
                  </label>
                  {ATTACHMENT_RECOMMENDED_TYPES.includes(leaveType) && !attachment && (
                    <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 text-[#237227] border border-emerald-200">
                      Recommended for {leaveType}
                    </span>
                  )}
                </div>

                <input
                  ref={attachmentInputRef}
                  type="file"
                  aria-label="Upload supporting document or medical certificate"
                  accept="image/png,image/jpeg,image/webp,application/pdf"
                  onChange={handleAttachmentChange}
                  className="hidden"
                />

                {attachmentLoading ? (
                  <div className="py-5 px-3 rounded-xl border-2 border-dashed border-gray-300 bg-white text-center text-xs text-gray-600 flex items-center justify-center gap-2">
                    <FiRefreshCw className="animate-spin text-[#237227]" />
                    Compressing and preparing document...
                  </div>
                ) : attachment ? (
                  <div className="p-3 rounded-xl bg-white border border-emerald-200 flex items-center gap-3">
                    {attachment.mime === "application/pdf" ? (
                      <div className="w-12 h-12 rounded-lg bg-red-50 border border-red-200 text-red-600 flex items-center justify-center text-xl shrink-0">
                        <FiFileText />
                      </div>
                    ) : (
                      <img
                        src={attachment.dataUrl}
                        alt="Supporting document preview"
                        className="w-12 h-12 rounded-lg object-cover border border-gray-200 shrink-0"
                      />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-bold text-gray-900 truncate">
                        {attachment.name}
                      </div>
                      <div className="text-[11px] text-gray-500 mt-0.5">
                        {attachment.mime === "application/pdf" ? "PDF Document" : "Compressed Image"}
                        {attachment.sizeBytes ? ` • ${formatAttachmentBytes(attachment.sizeBytes)}` : ""}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => attachmentInputRef.current?.click()}
                        className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-gray-100 hover:bg-gray-200 text-gray-700 border-none cursor-pointer"
                      >
                        Change
                      </button>
                      <button
                        type="button"
                        onClick={handleRemoveAttachment}
                        aria-label="Remove supporting document"
                        className="p-1.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-600 border border-red-200 cursor-pointer flex items-center"
                      >
                        <FiTrash2 className="text-xs" />
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => attachmentInputRef.current?.click()}
                    className="w-full py-4 px-3 rounded-xl border-2 border-dashed border-gray-300 bg-white hover:border-[#237227] hover:bg-emerald-50/30 text-gray-700 cursor-pointer flex flex-col items-center justify-center gap-1 transition-colors"
                  >
                    <FiUpload className="text-lg text-[#237227]" />
                    <span className="text-xs font-bold text-gray-800">
                      Tap to take a photo or attach a file
                    </span>
                    <span className="text-[11px] text-gray-500">
                      Medical certificate, hospital slip, or notice • JPG, PNG, WEBP, or PDF (max 2 MB)
                    </span>
                  </button>
                )}

                {attachmentError && (
                  <p className="text-xs text-red-600 m-0 flex items-center gap-1">
                    <FiAlertTriangle className="shrink-0" /> {attachmentError}
                  </p>
                )}
              </div>

              {/* Official Company Policy Notice (Verbatim) */}
              <div
                className={`p-3.5 rounded-2xl border text-xs leading-relaxed ${
                  showTwoDayPolicyWarning
                    ? "bg-amber-50 border-amber-200 text-amber-900"
                    : "bg-slate-50 border-slate-200 text-slate-700"
                }`}
              >
                <p className="m-0 italic font-medium">{POLICY_NOTICE_TEXT}</p>
                {showTwoDayPolicyWarning && (
                  <p className="m-0 mt-1.5 font-semibold text-amber-800 flex items-center gap-1.5">
                    <FiAlertTriangle className="shrink-0" />
                    Notice: Your selected start date is less than 2 days away. You may still submit
                    for urgent review by your Manager.
                  </p>
                )}
              </div>

              {/* Employee Signature Pad (Draw on Mobile/Desktop or Upload Image) */}
              <div className="p-3.5 rounded-2xl bg-gray-50 border border-gray-200/80">
                <SignaturePad
                  label="Employee Signature"
                  required
                  defaultMode="draw"
                  value={employeeSignature}
                  onChange={setEmployeeSignature}
                  height={135}
                  hint="Sign with your finger or upload a signature image — it will appear above the Employee Signature line on the PDF."
                />
              </div>

              {/* Error Alert */}
              {formError && (
                <div className="p-3.5 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs sm:text-sm space-y-2">
                  <div className="flex items-start gap-2">
                    <FiAlertTriangle className="shrink-0 mt-0.5 text-base" />
                    <span>{formError}</span>
                  </div>
                  {(isSessionExpired || /session expired/i.test(formError)) && (
                    <button
                      type="button"
                      onClick={() => setReverifyOpen(true)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-[#237227] hover:bg-[#1a541c] text-white border-none cursor-pointer"
                    >
                      <FiRefreshCw className="text-xs" /> Re-verify Face (Keep Form)
                    </button>
                  )}
                </div>
              )}

              {/* Expired Session Action Banner */}
              {isSessionExpired && !formError && (
                <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs sm:text-sm flex flex-wrap items-center justify-between gap-2.5">
                  <span className="flex items-center gap-2 font-medium">
                    <FiClock className="text-amber-600 shrink-0 text-base" />
                    Your 30-minute face verification session expired. Re-verify to submit without losing your entries.
                  </span>
                  <button
                    type="button"
                    onClick={() => setReverifyOpen(true)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-bold bg-[#237227] hover:bg-[#1a541c] text-white border-none cursor-pointer shrink-0"
                  >
                    <FiRefreshCw className="text-xs" /> Re-verify Face (Keep Form)
                  </button>
                </div>
              )}

              {/* Submit Button */}
              <button
                type="submit"
                disabled={submitting || !isOnline || verifiedOffline}
                className="w-full min-h-[50px] py-3 px-5 rounded-xl bg-[#237227] hover:bg-[#1a541c] text-white font-bold text-base shadow-lg border-none cursor-pointer inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {submitting ? (
                  <>
                    <FiRefreshCw className="animate-spin" /> Submitting Absence Request...
                  </>
                ) : (
                  <>
                    <FiSend /> Submit Leave Form
                  </>
                )}
              </button>
            </div>
          </form>
        )}

        {/* My Recent Requests Accordion */}
        <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden shadow-xs">
          <button
            type="button"
            onClick={() => setShowRecent((v) => !v)}
            className="w-full px-4 py-3.5 flex items-center justify-between bg-transparent border-none cursor-pointer text-left"
          >
            <span className="inline-flex items-center gap-2 text-sm font-bold text-gray-800">
              <FiFileText className="text-[#237227]" />
              My Recent Leave Requests ({recentLeaves.length})
            </span>
            {showRecent ? (
              <FiChevronUp className="text-gray-500" />
            ) : (
              <FiChevronDown className="text-gray-500" />
            )}
          </button>

          {showRecent && (
            <div className="border-t border-gray-100 p-4 space-y-2.5">
              {recentFeedback && (
                <div
                  className={`p-3 rounded-xl border text-xs flex items-start gap-2 ${
                    recentFeedback.type === "error"
                      ? "bg-red-50 border-red-200 text-red-700"
                      : "bg-emerald-50 border-emerald-200 text-[#237227]"
                  }`}
                >
                  {recentFeedback.type === "error" ? (
                    <FiAlertTriangle className="shrink-0 mt-0.5" />
                  ) : (
                    <FiCheckCircle className="shrink-0 mt-0.5" />
                  )}
                  <span className="flex-1">{recentFeedback.text}</span>
                </div>
              )}

              {loadingRecent ? (
                <p className="text-xs text-gray-500 text-center py-3 m-0">Loading requests...</p>
              ) : recentLeaves.length === 0 ? (
                <p className="text-xs text-gray-500 text-center py-3 m-0">
                  No previous leave forms submitted yet.
                </p>
              ) : (
                recentLeaves.map((item) => {
                  const st = String(item.status || "submitted").toLowerCase();
                  const isPending = st === "submitted";
                  return (
                    <div
                      key={item.id}
                      className="p-3 rounded-xl bg-gray-50 border border-gray-200/80 text-xs space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                          <span className="font-mono text-[10px] font-bold text-gray-500">
                            {formatRefNo(item.id)}
                          </span>
                          <span className="font-bold text-gray-900">
                            {item.leave_type}
                            {item.leave_type === "Other" && item.other_leave_type
                              ? ` (${item.other_leave_type})`
                              : ""}
                          </span>
                          {item.has_attachment && (
                            <span
                              title={item.attachment_name || "Supporting document attached"}
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-white border border-gray-200 text-gray-600 text-[10px] font-semibold"
                            >
                              <FiPaperclip size={10} /> Doc
                            </span>
                          )}
                        </div>
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border shrink-0 ${
                            STATUS_PILL_STYLES[st] || STATUS_PILL_STYLES.submitted
                          }`}
                        >
                          {st}
                        </span>
                      </div>
                      <div className="text-gray-600 flex items-center gap-1.5">
                        <FiClock className="text-[#237227] shrink-0" />
                        <span>
                          {formatReadableDate(item.start_date)}
                          {item.end_date && item.end_date !== item.start_date
                            ? ` – ${formatReadableDate(item.end_date)}`
                            : ""}{" "}
                          ({item.total_days} {Number(item.total_days) === 1 ? "day" : "days"})
                        </span>
                      </div>
                      {item.admin_remarks && (
                        <div className="text-gray-700 bg-white border border-gray-200 rounded-lg px-2.5 py-1.5 mt-1">
                          <strong>Manager Comments:</strong> {item.admin_remarks}
                        </div>
                      )}
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <button
                          type="button"
                          disabled={downloadingPdfId === item.id}
                          onClick={() => handleDownloadLeavePdf(item)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-white border border-gray-300 text-gray-700 hover:bg-indigo-50 hover:text-indigo-700 hover:border-indigo-200 cursor-pointer disabled:opacity-50"
                        >
                          <FiDownload size={12} />
                          {downloadingPdfId === item.id ? "Preparing..." : "Download PDF"}
                        </button>
                        {isPending && (
                          <button
                            type="button"
                            disabled={withdrawing || !isOnline || verifiedOffline}
                            onClick={() => setWithdrawTarget(item)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-rose-50 border border-rose-200 text-rose-700 hover:bg-rose-100 cursor-pointer disabled:opacity-50"
                          >
                            <FiRotateCcw size={12} /> Withdraw
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          )}
        </div>
      </main>

      {/* Inline Re-Verify Face Modal (Preserves All Typed Form Inputs) */}
      {reverifyOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="reverify-face-modal-title"
            className="fixed inset-0 m-0 z-[10050] bg-slate-900/75 backdrop-blur-sm flex flex-col overflow-y-auto"
          >
            <div className="sticky top-0 z-20 bg-white border-b border-gray-200 px-4 py-3 flex items-center justify-between gap-3 shadow-xs">
              <div className="min-w-0">
                <h3
                  id="reverify-face-modal-title"
                  className="text-sm font-bold text-gray-900 m-0 flex items-center gap-1.5"
                >
                  <FiShield className="text-[#237227] shrink-0" /> Re-verify Face ({verifiedPerson.name})
                </h3>
                <p className="text-[11px] text-gray-500 m-0 mt-0.5">
                  Refreshes your 30-minute session — all typed fields, attachment, and signature are kept.
                </p>
              </div>
              <button
                type="button"
                aria-label="Cancel face re-verification"
                onClick={() => setReverifyOpen(false)}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold bg-gray-100 hover:bg-gray-200 text-gray-700 border-none cursor-pointer shrink-0"
              >
                <FiX /> Cancel
              </button>
            </div>
            <div className="flex-1">
              <FaceVerificationGate
                purpose="leave"
                onVerified={handleReverifySuccess}
                locationPoint="Re-verify Leave Session"
                locationStatus="ok"
                locationMessage={`Scan ${verifiedPerson.name}'s face to refresh your 30-minute session`}
                formattedTime={formattedTime}
                formattedDate={formattedDate}
              />
            </div>
          </div>,
          document.body
        )}

      {/* Modern Withdraw Pending Leave Confirmation Modal */}
      {withdrawTarget &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="withdraw-leave-modal-title"
            className="fixed inset-0 m-0 z-[9999] flex items-center justify-center p-4 bg-slate-900/55 backdrop-blur-sm"
            onClick={() => {
              if (!withdrawing) setWithdrawTarget(null);
            }}
          >
            <div
              className="w-full max-w-md bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden text-left animate-scaleIn"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start justify-between gap-3 px-5 pt-5 pb-4 border-b border-slate-200/80">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-rose-50 border border-rose-100 flex items-center justify-center text-rose-600 shrink-0">
                    <FiRotateCcw className="text-base" />
                  </div>
                  <div>
                    <h3
                      id="withdraw-leave-modal-title"
                      className="text-base font-bold text-slate-900 m-0"
                    >
                      Withdraw Leave Request?
                    </h3>
                    <p className="text-xs text-slate-500 m-0 mt-0.5">
                      {formatRefNo(withdrawTarget.id)} • {withdrawTarget.leave_type}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  aria-label="Close withdraw confirmation"
                  disabled={withdrawing}
                  onClick={() => setWithdrawTarget(null)}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 bg-transparent border-none cursor-pointer"
                >
                  <FiX className="text-lg" />
                </button>
              </div>

              <div className="px-5 py-4 space-y-3 text-xs text-slate-600">
                <p className="m-0 leading-relaxed">
                  Withdrawing cancels this pending request for{" "}
                  <strong className="text-slate-900">
                    {formatReadableDate(withdrawTarget.start_date)}
                    {withdrawTarget.end_date &&
                    withdrawTarget.end_date !== withdrawTarget.start_date
                      ? ` – ${formatReadableDate(withdrawTarget.end_date)}`
                      : ""}
                  </strong>{" "}
                  and removes the leave log from Attendance Records so you can submit a new
                  request if needed.
                </p>
              </div>

              <div className="flex items-center justify-end gap-2.5 px-5 py-4 bg-slate-50 border-t border-slate-200/80">
                <button
                  type="button"
                  disabled={withdrawing}
                  onClick={() => setWithdrawTarget(null)}
                  className="px-4 py-2 rounded-xl text-xs font-semibold bg-white text-slate-700 border border-slate-300 hover:bg-slate-100 cursor-pointer disabled:opacity-50"
                >
                  Keep Request
                </button>
                <button
                  type="button"
                  disabled={withdrawing}
                  onClick={handleConfirmWithdraw}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white border-none cursor-pointer shadow-sm disabled:opacity-50"
                >
                  <FiRotateCcw size={13} />
                  {withdrawing ? "Withdrawing..." : "Withdraw Request"}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      <footer className="w-full py-4 px-4 text-center text-[11px] text-gray-500 bg-white border-t border-gray-200">
        © 2026 Multifactors Sales Attendance
      </footer>
    </div>
  );
}
