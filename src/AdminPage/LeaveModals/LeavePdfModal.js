// src/AdminPage/LeaveModals/LeavePdfModal.js
// Admin modal that renders the submitted Absence / Leave Request in PDF format
// with inline preview, open-in-new-tab, download, and optional Approve / Reject actions.
import React, { useEffect, useState, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import {
  FiX,
  FiDownload,
  FiExternalLink,
  FiCheckCircle,
  FiXCircle,
  FiFileText,
  FiClock,
  FiMaximize2,
  FiMinimize2,
  FiUpload,
  FiTrash2,
  FiEdit3,
  FiMail,
  FiPaperclip,
} from "react-icons/fi";
import SignaturePad, { normalizeSignatureImageFile } from "../../components/SignaturePad";
import {
  getSavedDefaultManagerSignature,
  saveDefaultManagerSignature,
} from "../../utils/leaveApi";
import {
  buildLeaveFormPdfBlobUrl,
  downloadLeaveFormPdf,
  formatLeaveDisplayDate,
  formatLeaveRefNo,
  formatDurationLabel,
} from "./generateLeaveFormPdf";

const STATUS_STYLES = {
  submitted: "bg-indigo-50 text-indigo-700 border-indigo-200",
  approved: "bg-emerald-50 text-[#237227] border-emerald-200",
  rejected: "bg-red-50 text-red-700 border-red-200",
  withdrawn: "bg-gray-100 text-gray-600 border-gray-300",
};

function dataUrlToBlobUrl(dataUrl) {
  if (!dataUrl || typeof dataUrl !== "string" || !dataUrl.startsWith("data:")) return "";
  try {
    const [header, b64] = dataUrl.split(",");
    const mimeMatch = header.match(/data:([^;]+);/i);
    const mime = mimeMatch ? mimeMatch[1] : "application/octet-stream";
    const binary = atob(b64 || "");
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
    const blob = new Blob([bytes], { type: mime });
    return URL.createObjectURL(blob);
  } catch (_) {
    return "";
  }
}

export default function LeavePdfModal({
  open,
  leaveRequest,
  loadingDetails = false,
  loadingAttachment = false,
  onClose,
  onStatusChange,
  updatingStatus = false,
}) {
  const [pdfUrl, setPdfUrl] = useState("");
  const [pdfFilename, setPdfFilename] = useState("AbsenceRequest.pdf");
  const [generating, setGenerating] = useState(false);
  const [pdfError, setPdfError] = useState("");
  const [remarks, setRemarks] = useState("");
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [managerSignature, setManagerSignature] = useState("");
  const [saveAsDefaultSig, setSaveAsDefaultSig] = useState(true);
  const [showSigDrawer, setShowSigDrawer] = useState(false);
  const [sigUploadError, setSigUploadError] = useState("");
  const [activeViewerTab, setActiveViewerTab] = useState("pdf"); // "pdf" | "attachment"
  const [attachmentBlobUrl, setAttachmentBlobUrl] = useState("");
  const quickUploadRef = useRef(null);
  const lastLeaveIdRef = useRef(null);

  useEffect(() => {
    if (open && leaveRequest) {
      const isNewLeave = Number(lastLeaveIdRef.current) !== Number(leaveRequest.id);
      if (isNewLeave) {
        lastLeaveIdRef.current = leaveRequest.id;
        setRemarks(leaveRequest.admin_remarks || "");
        const existingSig = leaveRequest.manager_signature || getSavedDefaultManagerSignature() || "";
        setManagerSignature(existingSig);
        setSigUploadError("");
        setShowSigDrawer(false);
        setActiveViewerTab("pdf");
      }
    } else if (!open) {
      lastLeaveIdRef.current = null;
      setIsFullscreen(false);
      setShowSigDrawer(false);
      setActiveViewerTab("pdf");
    }
  }, [open, leaveRequest]);

  useEffect(() => {
    if (!open || !leaveRequest?.attachment_data) {
      setAttachmentBlobUrl("");
      return undefined;
    }
    const created = dataUrlToBlobUrl(leaveRequest.attachment_data);
    setAttachmentBlobUrl(created);
    return () => {
      if (created) {
        try {
          URL.revokeObjectURL(created);
        } catch (_) {}
      }
    };
  }, [open, leaveRequest?.attachment_data]);

  // Live preview object includes currently attached Manager Signature before/after saving
  const previewLeaveRequest = useMemo(() => {
    if (!leaveRequest) return null;
    return {
      ...leaveRequest,
      manager_signature: managerSignature || leaveRequest.manager_signature || null,
    };
  }, [leaveRequest, managerSignature]);

  useEffect(() => {
    if (!open || !previewLeaveRequest || loadingDetails) {
      if (!open || !previewLeaveRequest) {
        setPdfUrl("");
        setPdfError("");
      }
      return undefined;
    }

    let cancelled = false;
    let createdUrl = "";

    async function generate() {
      setGenerating(true);
      setPdfError("");
      try {
        const { blobUrl, filename } = await buildLeaveFormPdfBlobUrl(previewLeaveRequest);
        if (cancelled) {
          URL.revokeObjectURL(blobUrl);
          return;
        }
        createdUrl = blobUrl;
        setPdfUrl(blobUrl);
        setPdfFilename(filename);
      } catch (err) {
        if (!cancelled) {
          setPdfError(err?.message || "Could not render leave form PDF.");
        }
      } finally {
        if (!cancelled) setGenerating(false);
      }
    }

    generate();

    return () => {
      cancelled = true;
      if (createdUrl) {
        try {
          URL.revokeObjectURL(createdUrl);
        } catch (_) {}
      }
    };
  }, [open, previewLeaveRequest, loadingDetails]);

  useEffect(() => {
    if (!open) return undefined;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        if (isFullscreen) {
          setIsFullscreen(false);
        } else if (typeof onClose === "function") {
          onClose();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, isFullscreen, onClose]);

  if (!open || !leaveRequest) return null;

  const statusNorm = String(leaveRequest.status || "submitted").toLowerCase();
  const statusBadgeCls = STATUS_STYLES[statusNorm] || STATUS_STYLES.submitted;
  const hasAttachment = Boolean(leaveRequest.has_attachment || leaveRequest.attachment_data);
  const isPdfAttachment =
    String(leaveRequest.attachment_mime || "").toLowerCase() === "application/pdf" ||
    String(leaveRequest.attachment_data || "").startsWith("data:application/pdf");

  const handleDownloadAttachment = () => {
    const href = attachmentBlobUrl || leaveRequest.attachment_data;
    if (!href) return;
    const link = document.createElement("a");
    link.href = href;
    link.download =
      leaveRequest.attachment_name ||
      `SupportingDocument_${formatLeaveRefNo(leaveRequest.id)}.${isPdfAttachment ? "pdf" : "jpg"}`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const handleDownload = async () => {
    try {
      await downloadLeaveFormPdf(previewLeaveRequest || leaveRequest);
    } catch (err) {
      setPdfError(err?.message || "Failed to download PDF.");
    }
  };

  const handleManagerSigChange = (dataUrl) => {
    setSigUploadError("");
    setManagerSignature(dataUrl || "");
    if (saveAsDefaultSig && dataUrl) {
      saveDefaultManagerSignature(dataUrl);
    }
  };

  const handleQuickSigUpload = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setSigUploadError("");
    try {
      const dataUrl = await normalizeSignatureImageFile(file);
      handleManagerSigChange(dataUrl);
    } catch (err) {
      setSigUploadError(err?.message || "Invalid signature image.");
    } finally {
      if (quickUploadRef.current) quickUploadRef.current.value = "";
    }
  };

  const handleClearManagerSig = () => {
    setManagerSignature("");
    setSigUploadError("");
    if (saveAsDefaultSig) {
      saveDefaultManagerSignature("");
    }
  };

  const handleTriggerStatus = (nextStatus) => {
    if (saveAsDefaultSig && managerSignature) {
      saveDefaultManagerSignature(managerSignature);
    }
    const sigPayload = nextStatus === "submitted" ? null : (managerSignature || null);
    onStatusChange(leaveRequest, nextStatus, remarks, sigPayload);
  };

  const modalContent = (
    <div
      className={`fixed inset-0 m-0 z-[10050] bg-black/65 backdrop-blur-sm flex items-center justify-center font-sans ${
        isFullscreen ? "p-0" : "p-2 sm:p-4"
      }`}
      onClick={onClose}
    >
      <div
        className={`bg-white shadow-2xl flex flex-col overflow-hidden transition-all text-left ${
          isFullscreen
            ? "w-screen h-screen max-w-none max-h-none rounded-none border-0"
            : "w-full max-w-4xl max-h-[94vh] rounded-2xl border border-gray-200"
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 sm:px-6 py-3.5 border-b border-gray-200 bg-gray-50">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-[#237227]/10 text-[#237227] flex items-center justify-center text-lg shrink-0">
              <FiFileText />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base sm:text-lg font-bold text-gray-900 m-0 truncate">
                  Absence Request PDF — {leaveRequest.employee_name}
                </h2>
                <span
                  className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-bold uppercase border ${statusBadgeCls}`}
                >
                  {statusNorm}
                </span>
              </div>
              <div className="text-xs text-gray-500 mt-0.5 flex flex-wrap items-center gap-2">
                <span className="font-mono">{formatLeaveRefNo(leaveRequest.id)}</span>
                <span>•</span>
                <span>
                  {leaveRequest.leave_type}
                  {leaveRequest.leave_type === "Other" && leaveRequest.other_leave_type
                    ? ` (${leaveRequest.other_leave_type})`
                    : ""}
                </span>
                <span>•</span>
                <span>
                  {formatLeaveDisplayDate(leaveRequest.start_date)}
                  {leaveRequest.end_date && leaveRequest.end_date !== leaveRequest.start_date
                    ? ` – ${formatLeaveDisplayDate(leaveRequest.end_date)}`
                    : ""}
                </span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setIsFullscreen((v) => !v)}
              className="hidden sm:inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-white border border-gray-300 text-gray-700 hover:bg-gray-100 cursor-pointer"
              title={isFullscreen ? "Exit Full Screen (Esc)" : "View Full Screen"}
            >
              {isFullscreen ? (
                <>
                  <FiMinimize2 /> Exit Full Screen
                </>
              ) : (
                <>
                  <FiMaximize2 /> Full Screen
                </>
              )}
            </button>
            {pdfUrl && (
              <a
                href={pdfUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-white border border-gray-300 text-gray-700 hover:bg-gray-100 no-underline cursor-pointer"
                title="Open PDF in a new browser tab"
              >
                <FiExternalLink /> <span className="hidden sm:inline">Open Tab</span>
              </a>
            )}
            <button
              type="button"
              onClick={handleDownload}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold bg-[#237227] hover:bg-[#1a5a1d] text-white border-none cursor-pointer"
            >
              <FiDownload /> Download PDF
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close leave PDF viewer"
              className="w-9 h-9 rounded-lg bg-white border border-gray-300 text-gray-600 hover:text-gray-900 flex items-center justify-center cursor-pointer"
            >
              <FiX className="text-lg" />
            </button>
          </div>
        </div>

        {/* Optional Tab Bar when Supporting Document / Medical Certificate is attached */}
        {hasAttachment && (
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 sm:px-6 py-2 bg-white border-b border-gray-200">
            <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-gray-100">
              <button
                type="button"
                onClick={() => setActiveViewerTab("pdf")}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border-none cursor-pointer transition-colors ${
                  activeViewerTab === "pdf"
                    ? "bg-white text-gray-900 shadow-sm"
                    : "bg-transparent text-gray-600 hover:text-gray-900"
                }`}
              >
                <FiFileText /> Absence Request PDF
              </button>
              <button
                type="button"
                onClick={() => setActiveViewerTab("attachment")}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border-none cursor-pointer transition-colors ${
                  activeViewerTab === "attachment"
                    ? "bg-white text-[#237227] shadow-sm"
                    : "bg-transparent text-gray-600 hover:text-gray-900"
                }`}
              >
                <FiPaperclip /> Supporting Document
              </button>
            </div>

            {activeViewerTab === "attachment" && leaveRequest.attachment_data && (
              <div className="flex items-center gap-2">
                {leaveRequest.attachment_name && (
                  <span className="hidden sm:inline text-xs text-gray-500 max-w-[200px] truncate">
                    {leaveRequest.attachment_name}
                  </span>
                )}
                {attachmentBlobUrl && (
                  <a
                    href={attachmentBlobUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white border border-gray-300 text-gray-700 hover:bg-gray-100 no-underline"
                  >
                    <FiExternalLink size={12} /> Open
                  </a>
                )}
                <button
                  type="button"
                  onClick={handleDownloadAttachment}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-[#237227] hover:bg-[#1a5a1d] text-white border-none cursor-pointer"
                >
                  <FiDownload size={12} /> Download Document
                </button>
              </div>
            )}
          </div>
        )}

        {/* Body: Inline PDF Viewer or Supporting Document Viewer */}
        <div className="flex-1 bg-slate-100 overflow-y-auto min-h-[420px] flex flex-col">
          {activeViewerTab === "attachment" && hasAttachment ? (
            loadingAttachment ? (
              <div className="flex-1 flex flex-col items-center justify-center gap-3 py-16 text-gray-600 text-sm">
                <div className="w-9 h-9 rounded-full border-4 border-gray-200 border-t-[#237227] animate-spin" />
                <span>Loading supporting document...</span>
              </div>
            ) : !leaveRequest.attachment_data ? (
              <div className="m-6 p-4 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-sm">
                Supporting document could not be loaded. Try closing and reopening this modal.
              </div>
            ) : isPdfAttachment ? (
              <div className="flex-1 flex flex-col w-full">
                <div className={`hidden sm:flex flex-1 w-full ${isFullscreen ? "h-full" : "min-h-[520px]"}`}>
                  {attachmentBlobUrl && (
                    <iframe
                      title={leaveRequest.attachment_name || "Supporting Document PDF"}
                      src={`${attachmentBlobUrl}#navpanes=0`}
                      className={`w-full border-0 bg-white ${
                        isFullscreen ? "flex-1 h-full" : "h-[64vh] min-h-[500px]"
                      }`}
                    />
                  )}
                </div>
                <div className="sm:hidden p-6 text-center space-y-3">
                  <div className="w-14 h-14 mx-auto rounded-2xl bg-red-50 border border-red-200 text-red-600 flex items-center justify-center text-2xl">
                    <FiFileText />
                  </div>
                  <div className="text-sm font-bold text-gray-900">
                    {leaveRequest.attachment_name || "Supporting Document (PDF)"}
                  </div>
                  <div className="flex gap-2 justify-center">
                    {attachmentBlobUrl && (
                      <a
                        href={attachmentBlobUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 py-2 px-4 rounded-lg bg-[#237227] text-white font-semibold no-underline text-xs"
                      >
                        <FiExternalLink /> Open PDF
                      </a>
                    )}
                    <button
                      type="button"
                      onClick={handleDownloadAttachment}
                      className="inline-flex items-center gap-1.5 py-2 px-4 rounded-lg bg-white border border-gray-300 text-gray-800 font-semibold text-xs cursor-pointer"
                    >
                      <FiDownload /> Save PDF
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex-1 flex items-center justify-center p-4 sm:p-6 overflow-auto">
                <img
                  src={leaveRequest.attachment_data}
                  alt={leaveRequest.attachment_name || "Supporting document"}
                  className="max-w-full max-h-[62vh] object-contain rounded-xl shadow-md bg-white border border-gray-200"
                />
              </div>
            )
          ) : loadingDetails || generating ? (
            <div className="flex-1 flex flex-col items-center justify-center gap-3 py-16 text-gray-600 text-sm">
              <div className="w-9 h-9 rounded-full border-4 border-gray-200 border-t-[#237227] animate-spin" />
              <span>{loadingDetails ? "Loading leave form & signatures..." : "Generating Absence Request PDF..."}</span>
            </div>
          ) : pdfError ? (
            <div className="m-6 p-4 rounded-xl bg-red-50 border border-red-200 text-red-700 text-sm">
              {pdfError}
            </div>
          ) : (
            <>
              {/* Desktop / Tablet Inline PDF Viewer */}
              <div className={`hidden sm:flex flex-1 w-full ${isFullscreen ? "h-full" : "min-h-[520px]"}`}>
                {pdfUrl && (
                  <iframe
                    title={pdfFilename}
                    src={`${pdfUrl}#navpanes=0`}
                    className={`w-full border-0 bg-white ${
                      isFullscreen ? "flex-1 h-full" : "h-[64vh] min-h-[500px]"
                    }`}
                  />
                )}
              </div>

              {/* Mobile Compact Preview Card (since mobile browsers often don't render PDF iframes inline) */}
              <div className="sm:hidden p-4 space-y-3">
                <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-2.5 text-left text-xs text-gray-700">
                  <div className="flex items-center justify-between border-b border-gray-100 pb-2">
                    <span className="font-bold text-gray-900 text-sm">Absence Request Summary</span>
                    <span className="font-mono text-[11px] text-gray-500">
                      {formatLeaveRefNo(leaveRequest.id)}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <span className="text-gray-400 block">Employee</span>
                      <strong className="text-gray-900">{leaveRequest.employee_name}</strong>
                    </div>
                    <div>
                      <span className="text-gray-400 block">ID / Dept</span>
                      <span className="text-gray-800">
                        #{leaveRequest.person_id} • {leaveRequest.department || "—"}
                      </span>
                    </div>
                    <div>
                      <span className="text-gray-400 block">Manager</span>
                      <span className="text-gray-800">{leaveRequest.manager_name || "—"}</span>
                    </div>
                    <div>
                      <span className="text-gray-400 block">Duration</span>
                      <span className="text-gray-800">
                        {leaveRequest.total_days}d ({formatDurationLabel(leaveRequest.duration_type)})
                      </span>
                    </div>
                  </div>
                  <div>
                    <span className="text-gray-400 block">Reason for Absence</span>
                    <p className="m-0 mt-0.5 text-gray-800 whitespace-pre-wrap">
                      {leaveRequest.reason}
                    </p>
                  </div>
                  <div className="pt-2 flex gap-2">
                    {pdfUrl && (
                      <a
                        href={pdfUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex-1 inline-flex items-center justify-center gap-1.5 py-2.5 px-3 rounded-lg bg-[#237227] text-white font-semibold no-underline text-xs"
                      >
                        <FiExternalLink /> View Full PDF
                      </a>
                    )}
                    <button
                      type="button"
                      onClick={handleDownload}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 py-2.5 px-3 rounded-lg bg-white border border-gray-300 text-gray-800 font-semibold text-xs cursor-pointer"
                    >
                      <FiDownload /> Save PDF
                    </button>
                  </div>
                </div>
              </div>
            </>
          )}
        </div>

        {/* Footer: Manager Electronic Signature + Approval Actions */}
        {typeof onStatusChange === "function" && statusNorm === "withdrawn" && (
          <div className="px-4 sm:px-6 py-3 border-t border-gray-200 bg-gray-50 text-xs text-gray-600 text-center font-medium">
            This leave request was withdrawn by the employee and its linked attendance entry has been archived.
          </div>
        )}
        {typeof onStatusChange === "function" && statusNorm !== "withdrawn" && (
          <div className="px-4 sm:px-6 py-3 border-t border-gray-200 bg-white space-y-2.5">
            {/* Compact Manager Signature Bar */}
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-gray-100">
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="text-xs font-bold text-gray-700 flex items-center gap-1.5">
                  <FiEdit3 className="text-[#237227]" /> Manager Signature:
                </span>

                <input
                  ref={quickUploadRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={handleQuickSigUpload}
                  className="hidden"
                />

                {managerSignature ? (
                  <div className="inline-flex items-center gap-2 bg-emerald-50/70 border border-emerald-200 rounded-lg px-2 py-1">
                    <img
                      src={managerSignature}
                      alt="Manager electronic signature"
                      className="h-7 max-w-[110px] object-contain bg-white rounded px-1"
                    />
                    <button
                      type="button"
                      onClick={() => quickUploadRef.current?.click()}
                      className="text-[11px] font-semibold text-[#237227] hover:underline bg-transparent border-none cursor-pointer"
                    >
                      Change
                    </button>
                    <button
                      type="button"
                      onClick={handleClearManagerSig}
                      title="Remove Manager Signature"
                      className="text-red-500 hover:text-red-700 bg-transparent border-none cursor-pointer p-0.5 flex items-center"
                    >
                      <FiTrash2 className="text-xs" />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => quickUploadRef.current?.click()}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-gray-100 hover:bg-emerald-50 text-gray-800 hover:text-[#237227] border border-gray-300 cursor-pointer"
                  >
                    <FiUpload className="text-xs" /> Upload Signature Image
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setShowSigDrawer((v) => !v)}
                  className="text-[11px] font-semibold text-indigo-600 hover:text-indigo-800 bg-transparent border-none cursor-pointer underline"
                >
                  {showSigDrawer ? "Hide Signature Pad" : "Or Draw Signature"}
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <span
                  className={`inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-full border ${
                    leaveRequest.employee_email
                      ? "bg-emerald-50 text-[#237227] border-emerald-200"
                      : "bg-amber-50 text-amber-800 border-amber-200"
                  }`}
                  title={
                    leaveRequest.employee_email
                      ? `Automated Gmail notification will be sent to ${leaveRequest.employee_email}`
                      : "Add employee's Gmail in Persons to enable automated leave status emails"
                  }
                >
                  <FiMail className="text-[11px]" />
                  {leaveRequest.employee_email
                    ? `Notify: ${leaveRequest.employee_email}`
                    : "No Gmail on file in Persons"}
                </span>

                <label className="inline-flex items-center gap-1.5 text-[11px] text-gray-600 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={saveAsDefaultSig}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      setSaveAsDefaultSig(checked);
                      if (checked && managerSignature) saveDefaultManagerSignature(managerSignature);
                      if (!checked) saveDefaultManagerSignature("");
                    }}
                    className="accent-[#237227] cursor-pointer"
                  />
                  Remember for future approvals
                </label>
              </div>
            </div>

            {sigUploadError && (
              <p className="text-xs text-red-600 m-0">{sigUploadError}</p>
            )}

            {showSigDrawer && (
              <div className="p-3 rounded-xl bg-gray-50 border border-gray-200">
                <SignaturePad
                  label="Manager Electronic Signature"
                  defaultMode="upload"
                  value={managerSignature}
                  onChange={handleManagerSigChange}
                  height={110}
                  hint="Upload a PNG/JPG signature image or draw directly. The PDF preview above updates automatically."
                />
              </div>
            )}

            {/* Remarks + Approve / Reject Buttons */}
            <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
              <div className="flex-1">
                <input
                  type="text"
                  value={remarks}
                  onChange={(e) => setRemarks(e.target.value)}
                  placeholder="Manager comments / remarks (shown in PDF Comments section)..."
                  maxLength={500}
                  className="w-full py-2 px-3 text-xs sm:text-sm border border-gray-300 rounded-lg bg-gray-50 focus:bg-white text-gray-800 outline-none focus:border-[#237227]"
                />
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={updatingStatus}
                  onClick={() => handleTriggerStatus("approved")}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-bold bg-[#237227] hover:bg-[#1a5a1d] text-white border-none cursor-pointer disabled:opacity-60"
                >
                  <FiCheckCircle /> {statusNorm === "approved" ? "Update Approval" : "Approve"}
                </button>
                <button
                  type="button"
                  disabled={updatingStatus}
                  onClick={() => handleTriggerStatus("rejected")}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-bold bg-red-600 hover:bg-red-700 text-white border-none cursor-pointer disabled:opacity-60"
                >
                  <FiXCircle /> {statusNorm === "rejected" ? "Update Rejection" : "Reject"}
                </button>
                {statusNorm !== "submitted" && (
                  <button
                    type="button"
                    disabled={updatingStatus}
                    onClick={() => handleTriggerStatus("submitted")}
                    className="inline-flex items-center gap-1 px-3 py-2 rounded-lg text-xs font-semibold bg-white border border-gray-300 text-gray-700 hover:bg-gray-50 cursor-pointer disabled:opacity-60"
                    title="Reset back to Submitted"
                  >
                    <FiClock /> Reset
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(modalContent, document.body)
    : modalContent;
}
