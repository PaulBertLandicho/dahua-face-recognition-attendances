// src/AdminPage/LeaveRequestsPage.js
// Admin Leave Forms Management Page (/admin/leave-requests)
// Lists submitted employee Absence / Leave Requests with filtering, inline PDF viewer,
// Approve / Reject workflow, and Archive / Restore.
import React, { useEffect, useState, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import Swal from "sweetalert2";
import { supabase } from "../mysqlClient";
import { useLoading } from "../LoadingContext";
import {
  OFFICIAL_LEAVE_TYPES,
  fetchAdminLeaveRequests,
  fetchAdminLeaveRequestById,
  updateLeaveRequestStatus,
  archiveLeaveRequest,
  getSavedDefaultManagerSignature,
  notifyLeaveRequestsUpdated,
} from "../utils/leaveApi";
import LeavePdfModal from "./LeaveModals/LeavePdfModal";
import {
  formatLeaveDisplayDate,
  formatLeaveRefNo,
  formatDurationLabel,
} from "./LeaveModals/generateLeaveFormPdf";
import {
  FiSearch,
  FiFileText,
  FiCheckCircle,
  FiXCircle,
  FiArchive,
  FiRotateCcw,
  FiRefreshCw,
  FiClock,
  FiCalendar,
  FiPaperclip,
  FiX,
  FiMail,
  FiEdit3,
} from "react-icons/fi";

const STATUS_BADGE_MAP = {
  submitted: "bg-indigo-50 text-indigo-700 border-indigo-200",
  approved: "bg-emerald-50 text-[#237227] border-emerald-200",
  rejected: "bg-red-50 text-red-700 border-red-200",
  withdrawn: "bg-gray-100 text-gray-600 border-gray-300",
};

export default function LeaveRequestsPage() {
  const { setLoading } = useLoading();
  const [records, setRecords] = useState([]);
  const [counts, setCounts] = useState({ submitted: 0, approved: 0, rejected: 0, total: 0 });
  const [totalRecords, setTotalRecords] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 10;

  // Filters
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [leaveTypeFilter, setLeaveTypeFilter] = useState("");
  const [departmentFilter, setDepartmentFilter] = useState("");
  const [dateFilter, setDateFilter] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [sortOrder, setSortOrder] = useState("desc");
  const [departments, setDepartments] = useState([]);

  // Loading & PDF modal state
  const [isPageLoading, setIsPageLoading] = useState(true);
  const [error, setError] = useState("");
  const [activeLeaveForPdf, setActiveLeaveForPdf] = useState(null);
  const [loadingPdfDetails, setLoadingPdfDetails] = useState(false);
  const [updatingStatus, setUpdatingStatus] = useState(false);
  const [statusModalTarget, setStatusModalTarget] = useState(null); // { row, nextStatus }
  const [statusModalRemarks, setStatusModalRemarks] = useState("");
  const [statusModalAttachSig, setStatusModalAttachSig] = useState(true);

  const abortRef = useRef(null);
  const seqRef = useRef(0);
  const hasLoadedOnceRef = useRef(false);
  const setLoadingRef = useRef(setLoading);
  setLoadingRef.current = setLoading;

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search.trim()), 280);
    return () => clearTimeout(t);
  }, [search]);

  useEffect(() => {
    setCurrentPage(1);
  }, [debouncedSearch, statusFilter, leaveTypeFilter, departmentFilter, dateFilter, showArchived, sortOrder]);

  useEffect(() => {
    let active = true;
    supabase
      .from("persons")
      .select("department")
      .then(({ data }) => {
        if (!active || !Array.isArray(data)) return;
        const uniqueDepts = Array.from(
          new Set(data.map((p) => String(p.department || "").trim()).filter(Boolean))
        ).sort();
        setDepartments(uniqueDepts);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const showToast = (title, icon = "success") => {
    Swal.fire({
      toast: true,
      position: "top-end",
      icon,
      title,
      showConfirmButton: false,
      timer: 2800,
      timerProgressBar: true,
      iconColor: icon === "success" ? "#237227" : undefined,
    });
  };

  const loadLeaveRequests = useCallback(
    async (pageToLoad, { silent = false } = {}) => {
      if (abortRef.current) abortRef.current.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const reqId = ++seqRef.current;

      if (!silent) setIsPageLoading(true);
      try {
        setError("");
        const res = await fetchAdminLeaveRequests(
          {
            page: pageToLoad,
            pageSize: itemsPerPage,
            search: debouncedSearch,
            status: statusFilter,
            leaveType: leaveTypeFilter,
            department: departmentFilter,
            date: dateFilter,
            archived: showArchived,
            sortOrder,
          },
          { signal: controller.signal }
        );
        if (reqId !== seqRef.current) return;

        setRecords(Array.isArray(res?.data) ? res.data : []);
        setTotalRecords(Number(res?.total || 0));
        setTotalPages(Math.max(1, Number(res?.totalPages || 1)));
        if (res?.counts) setCounts(res.counts);
        if (res?.page && Number(res.page) !== pageToLoad) {
          setCurrentPage(Number(res.page));
        }
      } catch (err) {
        if (err?.name === "AbortError") return;
        if (reqId !== seqRef.current) return;
        setError(err?.message || "Failed to load leave forms.");
      } finally {
        if (reqId === seqRef.current) {
          setIsPageLoading(false);
          if (!hasLoadedOnceRef.current) {
            hasLoadedOnceRef.current = true;
            setLoadingRef.current(false);
          }
        }
      }
    },
    [
      itemsPerPage,
      debouncedSearch,
      statusFilter,
      leaveTypeFilter,
      departmentFilter,
      dateFilter,
      showArchived,
      sortOrder,
    ]
  );

  useEffect(() => {
    loadLeaveRequests(currentPage);
    return () => {
      if (abortRef.current) abortRef.current.abort();
    };
  }, [currentPage, loadLeaveRequests]);

  useEffect(() => {
    if (!statusModalTarget) return undefined;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (e) => {
      if (e.key === "Escape" && !updatingStatus) setStatusModalTarget(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [statusModalTarget, updatingStatus]);

  const openStatusConfirmModal = (leaveRow, nextStatus) => {
    setStatusModalRemarks(leaveRow.admin_remarks || "");
    setStatusModalAttachSig(Boolean(getSavedDefaultManagerSignature()));
    setStatusModalTarget({ row: leaveRow, nextStatus });
  };

  const handleStatusChange = async (leaveRow, nextStatus, explicitRemarks, explicitManagerSig) => {
    if (explicitRemarks === undefined) {
      openStatusConfirmModal(leaveRow, nextStatus);
      return;
    }

    const finalRemarks = explicitRemarks;
    const finalManagerSig = explicitManagerSig;

    setUpdatingStatus(true);
    try {
      const res = await updateLeaveRequestStatus(leaveRow.id, {
        status: nextStatus,
        admin_remarks: finalRemarks,
        manager_signature: finalManagerSig,
      });
      const updated = res?.data;
      if (updated) {
        setRecords((prev) =>
          prev.map((r) => (Number(r.id) === Number(updated.id) ? { ...r, ...updated } : r))
        );
        setActiveLeaveForPdf((prev) =>
          prev && Number(prev.id) === Number(updated.id) ? { ...prev, ...updated } : prev
        );
      }
      setStatusModalTarget(null);
      const emailNotif = res?.emailNotification;
      const baseMsg =
        nextStatus === "approved"
          ? "Leave request approved!"
          : nextStatus === "rejected"
          ? "Leave request rejected & attendance entry archived."
          : "Leave request status updated.";

      if (emailNotif?.status === "sent") {
        showToast(`${baseMsg} Gmail sent to ${emailNotif.recipientEmail}.`, "success");
      } else if (emailNotif?.status === "skipped") {
        showToast(`${baseMsg} (Email skipped — no Gmail on file in Persons.)`, "info");
      } else if (emailNotif?.status === "failed") {
        showToast(`${baseMsg} Email failed: ${emailNotif.error || "Resend error"}`, "warning");
      } else {
        showToast(baseMsg, "success");
      }
      notifyLeaveRequestsUpdated();
      loadLeaveRequests(currentPage, { silent: true });
    } catch (err) {
      showToast(err?.message || "Failed to update status.", "error");
    } finally {
      setUpdatingStatus(false);
    }
  };

  const handleArchiveToggle = async (leaveRow, nextArchived) => {
    const confirm = await Swal.fire({
      title: nextArchived ? "Archive Leave Form?" : "Restore Leave Form?",
      text: nextArchived
        ? "This archives the leave form and its linked attendance log entry."
        : "This restores the leave form and its linked attendance entry (unless rejected).",
      icon: "question",
      showCancelButton: true,
      confirmButtonText: nextArchived ? "Archive" : "Restore",
      confirmButtonColor: "#237227",
    });
    if (!confirm.isConfirmed) return;

    try {
      await archiveLeaveRequest(leaveRow.id, nextArchived);
      notifyLeaveRequestsUpdated();
      showToast(nextArchived ? "Leave form archived." : "Leave form restored.");
      loadLeaveRequests(currentPage);
    } catch (err) {
      showToast(err?.message || "Failed to update archive state.", "error");
    }
  };

  const handleOpenPdfModal = async (row) => {
    setActiveLeaveForPdf(row);
    if (row?._detailLoaded) {
      setLoadingPdfDetails(false);
      return;
    }
    setLoadingPdfDetails(true);
    try {
      const res = await fetchAdminLeaveRequestById(row.id);
      if (res?.data) {
        setActiveLeaveForPdf((prev) =>
          prev && Number(prev.id) === Number(row.id)
            ? { ...prev, ...res.data, _detailLoaded: true }
            : prev
        );
      }
    } catch (_) {
      // Keep modal open even if detail fetch fails
    } finally {
      setLoadingPdfDetails(false);
    }
  };

  const startIndex = (currentPage - 1) * itemsPerPage;

  return (
    <div className="mx-auto pt-0 pb-8 px-0 max-w-full font-sans bg-white min-h-screen text-[#2c382d] text-left">
      {/* Header */}
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[2rem] sm:text-[2.4rem] font-extrabold m-0 tracking-[-0.02em]">
            <span className="text-[#2c382d]">Leave </span>
            <span className="text-[#237227]">Forms</span>
          </h1>
          <p className="text-xs sm:text-sm text-gray-500 mt-1 mb-0">
            Review employee Absence Requests in PDF format, manage Manager Approval, and sync attendance logs.
          </p>
        </div>
        <button
          type="button"
          onClick={() => loadLeaveRequests(currentPage)}
          className="inline-flex items-center gap-1.5 py-2 px-4 rounded-lg text-xs sm:text-sm font-semibold bg-white border border-gray-300 text-gray-700 hover:bg-gray-50 cursor-pointer"
        >
          <FiRefreshCw className={isPageLoading ? "animate-spin" : ""} /> Refresh
        </button>
      </div>

      {/* KPI Summary Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-5">
        <div className="p-4 rounded-xl bg-indigo-50/70 border border-indigo-200/80">
          <div className="text-xs font-bold uppercase tracking-wide text-indigo-700 flex items-center gap-1.5">
            <FiClock /> Pending Review
          </div>
          <div className="text-2xl font-extrabold text-indigo-950 mt-1">{counts.submitted}</div>
        </div>
        <div className="p-4 rounded-xl bg-emerald-50/70 border border-emerald-200/80">
          <div className="text-xs font-bold uppercase tracking-wide text-[#237227] flex items-center gap-1.5">
            <FiCheckCircle /> Approved
          </div>
          <div className="text-2xl font-extrabold text-emerald-950 mt-1">{counts.approved}</div>
        </div>
        <div className="p-4 rounded-xl bg-red-50/70 border border-red-200/80">
          <div className="text-xs font-bold uppercase tracking-wide text-red-700 flex items-center gap-1.5">
            <FiXCircle /> Rejected
          </div>
          <div className="text-2xl font-extrabold text-red-950 mt-1">{counts.rejected}</div>
        </div>
        <div className="p-4 rounded-xl bg-gray-50 border border-gray-200">
          <div className="text-xs font-bold uppercase tracking-wide text-gray-600 flex items-center gap-1.5">
            <FiFileText /> Active Total
          </div>
          <div className="text-2xl font-extrabold text-gray-900 mt-1">{counts.total}</div>
        </div>
      </div>

      {/* Filter Bar */}
      <div className="flex flex-wrap justify-between items-center gap-3 mb-5 py-3 px-4 bg-white rounded-xl shadow-[0_1px_4px_rgba(0,0,0,0.04)] border border-[#edf2ee]">
        <div className="flex flex-wrap gap-2.5 items-center">
          <div className="relative">
            <FiSearch className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm" />
            <input
              type="text"
              placeholder="Search employee, ID, manager..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="py-2 pr-3.5 pl-9 text-[0.85rem] rounded-md border border-[#dce3dd] bg-white text-[#2c382d] min-w-[200px] outline-none focus:border-[#237227]"
            />
          </div>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="py-2 px-3 text-[0.85rem] rounded-md border border-[#dce3dd] bg-white text-[#2c382d] cursor-pointer outline-none focus:border-[#237227]"
          >
            <option value="">All Status</option>
            <option value="submitted">Submitted (Pending)</option>
            <option value="approved">Approved</option>
            <option value="rejected">Rejected</option>
            <option value="withdrawn">Withdrawn</option>
          </select>

          <select
            value={leaveTypeFilter}
            onChange={(e) => setLeaveTypeFilter(e.target.value)}
            className="py-2 px-3 text-[0.85rem] rounded-md border border-[#dce3dd] bg-white text-[#2c382d] cursor-pointer outline-none focus:border-[#237227]"
          >
            <option value="">All Absence Types</option>
            {OFFICIAL_LEAVE_TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>

          <select
            value={departmentFilter}
            onChange={(e) => setDepartmentFilter(e.target.value)}
            className="py-2 px-3 text-[0.85rem] rounded-md border border-[#dce3dd] bg-white text-[#2c382d] cursor-pointer outline-none focus:border-[#237227]"
          >
            <option value="">All Departments</option>
            {departments.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>

          <div className="inline-flex items-center gap-1.5">
            <FiCalendar className="text-gray-400 text-sm" />
            <input
              type="date"
              value={dateFilter}
              onChange={(e) => setDateFilter(e.target.value)}
              title="Filter leaves covering this date"
              className="py-2 px-3 text-[0.85rem] rounded-md border border-[#dce3dd] bg-white text-[#2c382d] cursor-pointer outline-none focus:border-[#237227]"
            />
            {dateFilter && (
              <button
                type="button"
                onClick={() => setDateFilter("")}
                className="text-xs text-gray-500 hover:text-gray-800 bg-transparent border-none cursor-pointer"
              >
                Clear
              </button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap gap-2 items-center">
          <button
            type="button"
            onClick={() => setSortOrder((s) => (s === "asc" ? "desc" : "asc"))}
            className="py-2 px-3.5 rounded-md bg-[#237227] text-white text-[0.85rem] font-semibold border-none cursor-pointer"
          >
            {sortOrder === "asc" ? "Oldest First" : "Newest First"}
          </button>
          <button
            type="button"
            onClick={() => setShowArchived((v) => !v)}
            className="inline-flex items-center gap-1.5 py-2 px-3.5 rounded-md text-[0.85rem] font-semibold bg-white text-[#237227] border border-[#237227] cursor-pointer"
          >
            <FiArchive /> {showArchived ? "Show Active" : "Show Archived"}
          </button>
        </div>
      </div>

      {error && (
        <div className="mb-4 p-4 rounded-xl bg-red-50 border border-red-200 text-red-700 text-sm">
          {error}
        </div>
      )}

      {/* Table Container */}
      <div className="rounded-2xl overflow-hidden shadow-[0_2px_14px_rgba(44,56,45,0.06)] bg-white border border-[#edf2ee] flex flex-col justify-between min-h-[440px]">
        <div className="overflow-x-auto flex-1">
          <table className="w-full border-collapse text-[0.875rem] min-w-[1050px]">
            <thead>
              <tr>
                <th className="bg-white text-black font-bold py-3.5 px-3.5 text-left border-b-2 border-gray-200 uppercase text-xs whitespace-nowrap">
                  Ref #
                </th>
                <th className="bg-white text-black font-bold py-3.5 px-3.5 text-left border-b-2 border-gray-200 uppercase text-xs whitespace-nowrap">
                  Employee
                </th>
                <th className="bg-white text-black font-bold py-3.5 px-3.5 text-left border-b-2 border-gray-200 uppercase text-xs whitespace-nowrap">
                  Manager
                </th>
                <th className="bg-white text-black font-bold py-3.5 px-3.5 text-left border-b-2 border-gray-200 uppercase text-xs whitespace-nowrap">
                  Type of Absence
                </th>
                <th className="bg-white text-black font-bold py-3.5 px-3.5 text-left border-b-2 border-gray-200 uppercase text-xs whitespace-nowrap">
                  Dates &amp; Duration
                </th>
                <th className="bg-white text-black font-bold py-3.5 px-3.5 text-left border-b-2 border-gray-200 uppercase text-xs whitespace-nowrap">
                  Reason
                </th>
                <th className="bg-white text-black font-bold py-3.5 px-3.5 text-left border-b-2 border-gray-200 uppercase text-xs whitespace-nowrap">
                  Status
                </th>
                <th className="bg-white text-black font-bold py-3.5 px-3.5 text-left border-b-2 border-gray-200 uppercase text-xs whitespace-nowrap">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody>
              {isPageLoading && records.length === 0 ? (
                <tr>
                  <td colSpan={8} className="text-center py-16 text-gray-500">
                    Loading leave forms...
                  </td>
                </tr>
              ) : records.length === 0 ? (
                <tr>
                  <td colSpan={8} className="text-center py-16 text-gray-500">
                    {showArchived
                      ? "No archived leave forms found."
                      : "No submitted leave forms found."}
                  </td>
                </tr>
              ) : (
                records.map((row) => {
                  const st = String(row.status || "submitted").toLowerCase();
                  const badgeCls = STATUS_BADGE_MAP[st] || STATUS_BADGE_MAP.submitted;
                  return (
                    <tr key={row.id} className="odd:bg-white even:bg-[#f9fafb]">
                      <td className="py-3.5 px-3.5 border-b border-[#edf2ee] align-middle font-mono text-xs text-gray-700 whitespace-nowrap">
                        <div className="font-bold text-gray-900">{formatLeaveRefNo(row.id)}</div>
                        <div className="text-[11px] text-gray-400 mt-0.5">
                          {formatLeaveDisplayDate(row.submitted_at)}
                        </div>
                      </td>

                      <td className="py-3.5 px-3.5 border-b border-[#edf2ee] align-middle">
                        <div className="font-bold text-gray-900">{row.employee_name}</div>
                        <div className="text-xs text-gray-500">
                          ID: <span className="font-mono">{row.person_id}</span>
                          {row.department ? ` • ${row.department}` : ""}
                        </div>
                      </td>

                      <td className="py-3.5 px-3.5 border-b border-[#edf2ee] align-middle text-xs text-gray-700">
                        {row.manager_name || "—"}
                      </td>

                      <td className="py-3.5 px-3.5 border-b border-[#edf2ee] align-middle">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="inline-block px-2.5 py-0.5 rounded-md text-xs font-semibold bg-slate-100 text-slate-800 border border-slate-200">
                            {row.leave_type}
                          </span>
                          {row.has_attachment && (
                            <span
                              title={row.attachment_name || "Supporting document attached"}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-emerald-50 text-[#237227] border border-emerald-200"
                            >
                              <FiPaperclip size={11} /> Attachment
                            </span>
                          )}
                        </div>
                        {row.leave_type === "Other" && row.other_leave_type && (
                          <div className="text-[11px] text-gray-500 mt-0.5">{row.other_leave_type}</div>
                        )}
                      </td>

                      <td className="py-3.5 px-3.5 border-b border-[#edf2ee] align-middle whitespace-nowrap text-xs">
                        <div className="font-semibold text-gray-900">
                          {formatLeaveDisplayDate(row.start_date)}
                          {row.end_date && row.end_date !== row.start_date
                            ? ` – ${formatLeaveDisplayDate(row.end_date)}`
                            : ""}
                        </div>
                        <div className="text-[11px] text-gray-500 mt-0.5">
                          {row.total_days} {Number(row.total_days) === 1 ? "day" : "days"} •{" "}
                          {formatDurationLabel(row.duration_type)}
                        </div>
                      </td>

                      <td className="py-3.5 px-3.5 border-b border-[#edf2ee] align-middle max-w-[240px]">
                        <div className="text-xs text-gray-700 line-clamp-2" title={row.reason}>
                          {row.reason}
                        </div>
                      </td>

                      <td className="py-3.5 px-3.5 border-b border-[#edf2ee] align-middle whitespace-nowrap">
                        <span
                          className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-bold capitalize border ${badgeCls}`}
                        >
                          {st}
                        </span>
                      </td>

                      <td className="py-3.5 px-3.5 border-b border-[#edf2ee] align-middle">
                        <div className="flex items-center gap-1.5 flex-nowrap">
                          <button
                            type="button"
                            onClick={() => handleOpenPdfModal(row)}
                            className="py-1.5 px-2.5 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold border-none cursor-pointer inline-flex items-center gap-1 whitespace-nowrap"
                          >
                            <FiFileText /> View PDF
                          </button>

                          {!row.archived ? (
                            <>
                              {st !== "approved" && st !== "withdrawn" && (
                                <button
                                  type="button"
                                  disabled={updatingStatus}
                                  onClick={() => handleStatusChange(row, "approved")}
                                  className="py-1.5 px-2.5 rounded-md bg-[#237227] hover:bg-[#1a5a1d] text-white text-xs font-semibold border-none cursor-pointer inline-flex items-center gap-1 whitespace-nowrap disabled:opacity-50"
                                >
                                  <FiCheckCircle /> Approve
                                </button>
                              )}
                              {st !== "rejected" && st !== "withdrawn" && (
                                <button
                                  type="button"
                                  disabled={updatingStatus}
                                  onClick={() => handleStatusChange(row, "rejected")}
                                  className="py-1.5 px-2.5 rounded-md bg-red-600 hover:bg-red-700 text-white text-xs font-semibold border-none cursor-pointer inline-flex items-center gap-1 whitespace-nowrap disabled:opacity-50"
                                >
                                  <FiXCircle /> Reject
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => handleArchiveToggle(row, true)}
                                className="py-1.5 px-2.5 rounded-md bg-white border border-gray-300 text-gray-700 hover:bg-gray-50 text-xs font-semibold cursor-pointer inline-flex items-center gap-1 whitespace-nowrap"
                              >
                                <FiArchive /> Archive
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              onClick={() => handleArchiveToggle(row, false)}
                              className="py-1.5 px-2.5 rounded-md bg-[#237227] text-white text-xs font-semibold border-none cursor-pointer inline-flex items-center gap-1 whitespace-nowrap"
                            >
                              <FiRotateCcw /> Restore
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination Footer */}
        <div className="flex flex-wrap justify-between items-center gap-2 py-4 px-5 bg-white border-t border-[#edf2ee]">
          <div className="text-[#677368] text-xs sm:text-sm">
            Showing <strong>{totalRecords === 0 ? 0 : startIndex + 1}</strong> to{" "}
            <strong>{Math.min(startIndex + itemsPerPage, totalRecords)}</strong> of{" "}
            <strong>{totalRecords}</strong> leave forms
          </div>
          <div className="flex gap-1.5 items-center">
            <button
              type="button"
              disabled={currentPage === 1}
              onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
              className="min-w-[32px] h-8 px-2 rounded-lg border border-[#dce3dd] bg-white text-[#677368] text-xs font-semibold cursor-pointer disabled:opacity-40"
            >
              &lt;
            </button>
            <span className="text-xs font-semibold text-gray-700 px-2">
              Page {currentPage} of {totalPages}
            </span>
            <button
              type="button"
              disabled={currentPage === totalPages}
              onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
              className="min-w-[32px] h-8 px-2 rounded-lg border border-[#dce3dd] bg-white text-[#677368] text-xs font-semibold cursor-pointer disabled:opacity-40"
            >
              &gt;
            </button>
          </div>
        </div>
      </div>

      {/* Inline PDF Viewer & Approval Modal */}
      <LeavePdfModal
        open={Boolean(activeLeaveForPdf)}
        leaveRequest={activeLeaveForPdf}
        loadingDetails={loadingPdfDetails}
        loadingAttachment={loadingPdfDetails}
        onClose={() => {
          setActiveLeaveForPdf(null);
          setLoadingPdfDetails(false);
        }}
        onStatusChange={handleStatusChange}
        updatingStatus={updatingStatus}
      />

      {/* Modern Portal Approve / Reject Confirmation Modal */}
      {statusModalTarget &&
        typeof document !== "undefined" &&
        createPortal(
          (() => {
            const { row, nextStatus } = statusModalTarget;
            const isReject = nextStatus === "rejected";
            const savedMgrSig = getSavedDefaultManagerSignature();
            return (
              <div
                role="dialog"
                aria-modal="true"
                aria-labelledby="leave-status-modal-title"
                className="fixed inset-0 m-0 z-[10050] flex items-center justify-center p-4 bg-slate-900/55 backdrop-blur-sm"
                onClick={() => {
                  if (!updatingStatus) setStatusModalTarget(null);
                }}
              >
                <div
                  className="w-full max-w-lg bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden text-left animate-scaleIn"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="flex items-start justify-between gap-3 px-6 pt-5 pb-4 border-b border-slate-200/80">
                    <div className="flex items-center gap-3">
                      <div
                        className={`w-10 h-10 rounded-xl border flex items-center justify-center shrink-0 text-lg ${
                          isReject
                            ? "bg-rose-50 border-rose-100 text-rose-600"
                            : "bg-emerald-50 border-emerald-100 text-[#237227]"
                        }`}
                      >
                        {isReject ? <FiXCircle /> : <FiCheckCircle />}
                      </div>
                      <div>
                        <h3
                          id="leave-status-modal-title"
                          className="text-base font-bold text-slate-900 m-0"
                        >
                          {isReject ? "Reject Absence Request?" : "Approve Absence Request?"}
                        </h3>
                        <p className="text-xs text-slate-500 m-0 mt-0.5">
                          {formatLeaveRefNo(row.id)} • {row.employee_name}
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      aria-label="Close review modal"
                      disabled={updatingStatus}
                      onClick={() => setStatusModalTarget(null)}
                      className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 bg-transparent border-none cursor-pointer"
                    >
                      <FiX className="text-lg" />
                    </button>
                  </div>

                  <div className="px-6 py-4 space-y-4">
                    {/* Leave Summary Card */}
                    <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 text-xs space-y-1.5">
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-500">Type of Absence</span>
                        <span className="font-bold text-slate-800">
                          {row.leave_type}
                          {row.leave_type === "Other" && row.other_leave_type
                            ? ` (${row.other_leave_type})`
                            : ""}
                        </span>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-500">Dates &amp; Duration</span>
                        <span className="font-semibold text-slate-800">
                          {formatLeaveDisplayDate(row.start_date)}
                          {row.end_date && row.end_date !== row.start_date
                            ? ` – ${formatLeaveDisplayDate(row.end_date)}`
                            : ""}{" "}
                          ({row.total_days}d • {formatDurationLabel(row.duration_type)})
                        </span>
                      </div>
                      {row.reason && (
                        <div className="pt-1 border-t border-slate-200/80 text-slate-600 line-clamp-2">
                          <span className="font-semibold text-slate-700">Reason:</span> {row.reason}
                        </div>
                      )}
                    </div>

                    {/* Email & Attendance Impact */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span
                        className={`inline-flex items-center gap-1.5 text-[11px] font-semibold px-2.5 py-1 rounded-full border ${
                          row.employee_email
                            ? "bg-emerald-50 text-[#237227] border-emerald-200"
                            : "bg-amber-50 text-amber-800 border-amber-200"
                        }`}
                      >
                        <FiMail className="text-xs" />
                        {row.employee_email
                          ? `Will email: ${row.employee_email}`
                          : "No Gmail saved in Persons (email skipped)"}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setStatusModalTarget(null);
                          handleOpenPdfModal(row);
                        }}
                        className="text-xs font-semibold text-indigo-600 hover:underline bg-transparent border-none cursor-pointer p-0"
                      >
                        Open PDF &amp; Signature Editor
                      </button>
                    </div>

                    <p className="text-xs text-slate-600 m-0 leading-relaxed">
                      {isReject
                        ? "Rejecting archives the leave entry from Attendance Records and re-enables automated missing time-in / time-out email alerts for those dates."
                        : "Approving keeps the leave logged in Attendance Records and keeps missing-punch email alerts paused for the covered shift."}
                    </p>

                    {/* Saved Manager Signature Preview */}
                    {savedMgrSig && (
                      <label className="flex items-center justify-between gap-3 p-2.5 rounded-xl bg-emerald-50/50 border border-emerald-200 cursor-pointer">
                        <span className="inline-flex items-center gap-2 text-xs font-semibold text-slate-700">
                          <input
                            type="checkbox"
                            checked={statusModalAttachSig}
                            onChange={(e) => setStatusModalAttachSig(e.target.checked)}
                            className="accent-[#237227] cursor-pointer"
                          />
                          <FiEdit3 className="text-[#237227]" />
                          Attach saved Manager Signature to PDF
                        </span>
                        <img
                          src={savedMgrSig}
                          alt="Saved manager signature"
                          className="h-7 max-w-[96px] object-contain bg-white rounded border border-emerald-200 px-1"
                        />
                      </label>
                    )}

                    {/* Manager Comments */}
                    <div>
                      <label
                        htmlFor="leave-status-remarks"
                        className="block text-xs font-bold text-slate-700 mb-1.5"
                      >
                        Manager Comments{" "}
                        <span className="font-normal text-slate-400">(optional — shown on PDF &amp; email)</span>
                      </label>
                      <textarea
                        id="leave-status-remarks"
                        rows={3}
                        maxLength={1000}
                        value={statusModalRemarks}
                        onChange={(e) => setStatusModalRemarks(e.target.value)}
                        placeholder="Add approval notes or rejection reason..."
                        className="w-full p-3 text-xs sm:text-sm border border-slate-300 rounded-xl bg-white text-slate-800 outline-none focus:border-[#237227] resize-y"
                      />
                    </div>
                  </div>

                  <div className="flex items-center justify-end gap-2.5 px-6 py-4 bg-slate-50 border-t border-slate-200/80">
                    <button
                      type="button"
                      disabled={updatingStatus}
                      onClick={() => setStatusModalTarget(null)}
                      className="px-4 py-2 rounded-xl text-xs font-semibold bg-white text-slate-700 border border-slate-300 hover:bg-slate-100 cursor-pointer disabled:opacity-50"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={updatingStatus}
                      onClick={() =>
                        handleStatusChange(
                          row,
                          nextStatus,
                          statusModalRemarks,
                          savedMgrSig && statusModalAttachSig ? savedMgrSig : undefined
                        )
                      }
                      className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold text-white border-none cursor-pointer shadow-sm disabled:opacity-50 ${
                        isReject
                          ? "bg-rose-600 hover:bg-rose-700"
                          : "bg-[#237227] hover:bg-[#1a5a1d]"
                      }`}
                    >
                      {isReject ? <FiXCircle size={13} /> : <FiCheckCircle size={13} />}
                      {updatingStatus
                        ? "Saving..."
                        : isReject
                        ? "Confirm Reject"
                        : "Confirm Approve"}
                    </button>
                  </div>
                </div>
              </div>
            );
          })(),
          document.body
        )}
    </div>
  );
}
