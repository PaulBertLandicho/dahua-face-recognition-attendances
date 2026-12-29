import { useEffect, useState, useCallback, useRef, useMemo } from "react";
import { useLoading } from "../LoadingContext";
import { supabase } from "../mysqlClient";
import { getAttendanceStatus, determineAttendanceStatus } from "./attendanceUtils";
import * as XLSX from "xlsx";
import Swal from "sweetalert2";
import { syncDahuaAttendance, deleteDahuaAttendance } from "../utils/dahuaApi";
import { formatAttendanceDateTime, parseAttendanceTime } from "../utils/attendanceTime";
import {
  fetchAttendanceRecordsPage,
  fetchAttendanceRecordsExport,
} from "../utils/attendanceApi";
import {
  FiSearch,
  FiDownload,
  FiArchive,
  FiRotateCcw,
  FiRefreshCw,
  FiMapPin,
  FiList,
  FiCalendar,
  FiFileText,
} from "react-icons/fi";
import { fetchAdminLeaveRequestById, updateLeaveRequestStatus } from "../utils/leaveApi";
import LeavePdfModal from "./LeaveModals/LeavePdfModal";

function getLocalTodayKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

export default function AttendanceTable() {
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [departmentFilter, setDepartmentFilter] = useState("");
  const [methodFilter, setMethodFilter] = useState("");
  const [sortOrder, setSortOrder] = useState("desc");
  const [selectedDate, setSelectedDate] = useState(() => getLocalTodayKey());
  const [showArchived, setShowArchived] = useState(false);
  const [records, setRecords] = useState([]);
  const [totalRecords, setTotalRecords] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [isPageLoading, setIsPageLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [persons, setPersons] = useState([]);
  const [departmentRates, setDepartmentRates] = useState([]);
  const [photoModal, setPhotoModal] = useState({ visible: false, src: "", title: "" });
  const [leavePdfModal, setLeavePdfModal] = useState({ open: false, leaveRequest: null, updating: false });
  const { setLoading } = useLoading();
  const [settings, setSettings] = useState(null);
  const [error, setError] = useState(null);
  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 10;
  const [selectedRecords, setSelectedRecords] = useState(new Set());

  const abortControllerRef = useRef(null);
  const requestSeqRef = useRef(0);
  const hasLoadedOnceRef = useRef(false);
  const setLoadingRef = useRef(setLoading);
  setLoadingRef.current = setLoading;

  // Debounce search text to avoid firing a server query on every keystroke
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search.trim());
    }, 300);
    return () => clearTimeout(timer);
  }, [search]);

  // Reset to page 1 whenever filters or sort change
  useEffect(() => {
    setCurrentPage(1);
    setSelectedRecords(new Set());
  }, [debouncedSearch, statusFilter, departmentFilter, methodFilter, selectedDate, showArchived, sortOrder]);

  // Clear selection when navigating between pages so unseen rows cannot be batch-deleted accidentally
  useEffect(() => {
    setSelectedRecords(new Set());
  }, [currentPage]);

  const personsById = useMemo(() => {
    const map = new Map();
    for (const p of persons) {
      map.set(String(p.id), p);
    }
    return map;
  }, [persons]);

  const departmentOptions = useMemo(() => {
    return Array.from(new Set(persons.map((p) => p.department).filter(Boolean)));
  }, [persons]);

  const formatDateTime = (value) => {
    return formatAttendanceDateTime(value);
  };

  const showToast = (title, icon = "success") => {
    Swal.fire({
      toast: true,
      position: "top-end",
      icon,
      title,
      showConfirmButton: false,
      timer: 2500,
      timerProgressBar: true,
      iconColor: icon === "success" ? "#237227" : undefined,
      customClass: {
        popup: "!rounded-2xl !shadow-[0_12px_30px_rgba(0,0,0,0.12)] !border !border-gray-200 !px-4 !py-3 !bg-white font-sans",
        title: "!text-sm !font-semibold !text-gray-800 !m-0 !leading-tight",
        timerProgressBar: "!bg-[#237227]",
      },
    });
  };

  const Icons = {
    download: <FiDownload />,
    archive: <FiArchive />,
    restore: <FiRotateCcw />,
  };

  const [syncingDahua, setSyncingDahua] = useState(false);
  const dahuaAttendanceSyncInFlightRef = useRef(false);

  // Fetch reference metadata (persons, settings, department_rates) once on mount
  useEffect(() => {
    let active = true;
    const loadReferenceData = async () => {
      try {
        const [personsRes, settingsRes, deptRatesRes] = await Promise.all([
          supabase.from("persons").select("id, name, department, registration_photo"),
          supabase.from("settings").select("*").eq("id", 1).maybeSingle(),
          supabase
            .from("department_rates")
            .select("department, has_custom_workhours, morning_start, morning_end, afternoon_start, afternoon_end, on_time_until"),
        ]);

        if (!active) return;
        if (personsRes.error) throw personsRes.error;
        if (settingsRes.error) throw settingsRes.error;

        setPersons(personsRes.data || []);
        setSettings(settingsRes.data || null);
        if (!deptRatesRes.error && Array.isArray(deptRatesRes.data)) {
          setDepartmentRates(deptRatesRes.data);
        }
      } catch (err) {
        if (active) setError(err.message);
      }
    };

    loadReferenceData();
    return () => {
      active = false;
    };
  }, []);

  const fetchAttendancePageData = useCallback(
    async (pageToLoad, { silent = false } = {}) => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      const controller = new AbortController();
      abortControllerRef.current = controller;
      const reqId = ++requestSeqRef.current;

      if (!silent) {
        setIsPageLoading(true);
      }

      try {
        setError(null);
        const result = await fetchAttendanceRecordsPage(
          {
            page: pageToLoad,
            pageSize: itemsPerPage,
            search: debouncedSearch,
            status: statusFilter,
            department: departmentFilter,
            method: methodFilter,
            date: selectedDate,
            archived: showArchived,
            sortOrder,
          },
          { signal: controller.signal }
        );

        if (reqId !== requestSeqRef.current) return;

        const nextRows = Array.isArray(result?.data) ? result.data : [];
        const nextTotal = Number(result?.total || 0);
        const nextTotalPages = Math.max(1, Number(result?.totalPages || Math.ceil(nextTotal / itemsPerPage) || 1));

        setRecords(nextRows);
        setTotalRecords(nextTotal);
        setTotalPages(nextTotalPages);

        if (result?.page && Number(result.page) !== pageToLoad) {
          setCurrentPage(Number(result.page));
        }
      } catch (err) {
        if (err && err.name === "AbortError") return;
        if (reqId !== requestSeqRef.current) return;
        setError(err.message || "Failed to load attendance records.");
      } finally {
        if (reqId === requestSeqRef.current) {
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
      departmentFilter,
      methodFilter,
      selectedDate,
      showArchived,
      sortOrder,
    ]
  );

  // Fetch active page whenever page number or filters change
  useEffect(() => {
    fetchAttendancePageData(currentPage);
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, [currentPage, fetchAttendancePageData]);

  // Silent background refresh of ONLY the current page (10 records) every 60 seconds
  useEffect(() => {
    const interval = setInterval(() => {
      if (typeof document === "undefined" || !document.hidden) {
        fetchAttendancePageData(currentPage, { silent: true });
      }
    }, 60_000);
    return () => clearInterval(interval);
  }, [currentPage, fetchAttendancePageData]);

  const handleSyncDahuaAttendance = async () => {
    if (dahuaAttendanceSyncInFlightRef.current) return;
    dahuaAttendanceSyncInFlightRef.current = true;
    setSyncingDahua(true);
    Swal.fire({
      title: "Syncing Dahua Logs...",
      html: "Fetching face recognition and card logs from <b>DHI-ASA3213GL-MW</b>",
      allowOutsideClick: false,
      customClass: {
        popup: "!rounded-3xl !shadow-[0_24px_60px_rgba(0,0,0,0.15)] !px-8 !py-8 !max-w-[400px]",
        title: "!text-gray-800 !text-[1.35rem] !font-bold",
      },
      didOpen: () => {
        Swal.showLoading();
      },
    });

    try {
      const data = await syncDahuaAttendance(5000);

      Swal.fire({
        icon: "success",
        title: "Attendance Synced!",
        html: `<b>${data.count || 0}</b> new attendance scan(s) synced successfully.<br/><small style="color:#64748b">${data.message || ""}</small>`,
        timer: 3500,
        showConfirmButton: true,
        confirmButtonText: "OK",
        confirmButtonColor: "#237227",
        customClass: {
          popup: "!rounded-3xl !shadow-[0_24px_60px_rgba(0,0,0,0.15)] !px-8 !py-8 !max-w-[400px]",
          title: "!text-gray-800 !text-[1.35rem] !font-bold",
          confirmButton: "!bg-[#237227] hover:!bg-[#1a5a1d] !text-white !font-semibold !rounded-lg !px-6 !py-2.5 !text-sm cursor-pointer !m-0 !min-w-[100px]",
        },
        buttonsStyling: false,
      });

      await fetchAttendancePageData(currentPage);
    } catch (err) {
      Swal.fire({
        icon: "error",
        title: "Sync Failed",
        text: err.message || "Could not reach Dahua device.",
        confirmButtonText: "OK",
        customClass: {
          popup: "!rounded-3xl !shadow-[0_24px_60px_rgba(0,0,0,0.15)] !px-8 !py-8 !max-w-[400px]",
          title: "!text-gray-800 !text-[1.35rem] !font-bold",
          confirmButton: "!bg-red-500 hover:!bg-red-600 !text-white !font-semibold !rounded-lg !px-6 !py-2.5 !text-sm cursor-pointer !m-0 !min-w-[100px]",
        },
        buttonsStyling: false,
      });
    } finally {
      dahuaAttendanceSyncInFlightRef.current = false;
      setSyncingDahua(false);
    }
  };

  function openPhotoModal(src, title) {
    if (!src) return;
    setPhotoModal({ visible: true, src, title: title || "" });
  }

  function closePhotoModal() {
    setPhotoModal({ visible: false, src: "", title: "" });
  }

  const handleOpenLeavePdf = async (row) => {
    if (!row?.leave_request_id) {
      showToast("No linked leave form PDF found for this row.", "warning");
      return;
    }
    try {
      const res = await fetchAdminLeaveRequestById(row.leave_request_id);
      if (!res?.data) throw new Error("Leave form not found.");
      setLeavePdfModal({ open: true, leaveRequest: res.data, updating: false });
    } catch (err) {
      showToast(err?.message || "Failed to load leave form PDF.", "error");
    }
  };

  const handleLeavePdfStatusChange = async (leaveRow, nextStatus, remarks, managerSignature) => {
    setLeavePdfModal((prev) => ({ ...prev, updating: true }));
    try {
      const res = await updateLeaveRequestStatus(leaveRow.id, {
        status: nextStatus,
        admin_remarks: remarks,
        manager_signature: managerSignature,
      });
      setLeavePdfModal((prev) => ({
        ...prev,
        leaveRequest: res?.data ? { ...prev.leaveRequest, ...res.data } : prev.leaveRequest,
        updating: false,
      }));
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
        showToast(baseMsg);
      }
      fetchAttendancePageData(currentPage, { silent: true });
    } catch (err) {
      setLeavePdfModal((prev) => ({ ...prev, updating: false }));
      showToast(err?.message || "Failed to update leave status.", "error");
    }
  };

  useEffect(() => {
    if (!photoModal.visible) return;
    function onKey(e) {
      if (e.key === "Escape") closePhotoModal();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [photoModal.visible]);

  if (error) {
    return <p className="text-red-500">{error}</p>;
  }



  const handleEdit = async (rec) => {
    try {
      const pad = (n) => String(n).padStart(2, "0");
      const parsed = rec.device_time ? parseAttendanceTime(rec.device_time) : { date: new Date(), wallClock: false };
      const d = parsed.date;
      const defaultDate = parsed.wallClock
        ? `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
        : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      const defaultTime = parsed.wallClock
        ? `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
        : `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

      const { value: formValues } = await Swal.fire({
        title: "Edit Attendance",
        html: `
          <div style="text-align: left; margin-top: 1.25rem;">
            <!-- 2-Column Grid for Date and Time -->
            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 0.85rem; margin-bottom: 1rem;">
              <div>
                <label style="display: block; font-size: 0.85rem; font-weight: 600; color: #374151; margin-bottom: 0.35rem;">
                  Date
                </label>
                <input 
                  id="swal-date" 
                  type="date"
                  value="${defaultDate}" 
                  style="display: block; width: 100%; padding: 0.65rem 0.85rem; font-size: 0.95rem; border: 1.5px solid #d1d5db; border-radius: 0.75rem; outline: none; box-sizing: border-box; background: #ffffff; color: #1f2937; cursor: pointer; transition: all 0.15s ease;"
                  onfocus="this.style.borderColor='#237227'; this.style.outline='none'; this.style.boxShadow='0 0 0 1px #237227';"
                  onblur="this.style.borderColor='#d1d5db'; this.style.outline='none'; this.style.boxShadow='none';"
                />
              </div>
              <div>
                <label style="display: block; font-size: 0.85rem; font-weight: 600; color: #374151; margin-bottom: 0.35rem;">
                  Time
                </label>
                <input 
                  id="swal-time" 
                  type="time"
                  step="1"
                  value="${defaultTime}" 
                  style="display: block; width: 100%; padding: 0.65rem 0.85rem; font-size: 0.95rem; border: 1.5px solid #d1d5db; border-radius: 0.75rem; outline: none; box-sizing: border-box; background: #ffffff; color: #1f2937; cursor: pointer; transition: all 0.15s ease;"
                  onfocus="this.style.borderColor='#237227'; this.style.outline='none'; this.style.boxShadow='0 0 0 1px #237227';"
                  onblur="this.style.borderColor='#d1d5db'; this.style.outline='none'; this.style.boxShadow='none';"
                />
              </div>
            </div>

            <!-- Full Width Event Field -->
            <div style="margin-bottom: 0.5rem;">
              <label style="display: block; font-size: 0.85rem; font-weight: 600; color: #374151; margin-bottom: 0.35rem;">
                Attendance Event
              </label>
              <select 
                id="swal-event" 
                style="display: block; width: 100%; padding: 0.65rem 0.85rem; font-size: 0.95rem; border: 1.5px solid #d1d5db; border-radius: 0.75rem; outline: none; box-sizing: border-box; background: #ffffff; color: #1f2937; cursor: pointer; transition: all 0.15s ease;"
                onfocus="this.style.borderColor='#237227'; this.style.outline='none'; this.style.boxShadow='0 0 0 1px #237227';"
                onblur="this.style.borderColor='#d1d5db'; this.style.outline='none'; this.style.boxShadow='none';"
              >
                <option value="time-in" ${rec.event === "time-in" ? "selected" : ""}>Time In</option>
                <option value="time-out" ${rec.event === "time-out" ? "selected" : ""}>Time Out</option>
              </select>
            </div>
          </div>
        `,
        focusConfirm: false,
        showCancelButton: true,
        confirmButtonText: "Save",
        confirmButtonColor: "#237227",
        cancelButtonColor: "#E5E7EB",
        customClass: {
          popup: "!rounded-3xl !shadow-[0_24px_60px_rgba(0,0,0,0.15)] !px-8 !py-8 !max-w-[460px]",
          title: "!text-gray-800 !text-[1.4rem] !font-bold !mt-1 !mb-0",
          actions: "!flex !items-center !justify-center !gap-4 !mt-6 !w-full",
          confirmButton: "!bg-[#237227] hover:!bg-[#1a5a1d] !text-white !font-semibold !rounded-lg !px-7 !py-2.5 !text-sm cursor-pointer !m-0 !min-w-[100px] !transform-none hover:!transform-none focus:!outline-none focus:!ring-0 focus:!shadow-none",
          cancelButton: "!bg-white !border !border-gray-300 !text-gray-700 !font-semibold !rounded-lg !px-7 !py-2.5 !text-sm cursor-pointer !m-0 !min-w-[100px] !transform-none hover:!transform-none focus:!outline-none focus:!ring-0 focus:!border-gray-300 focus:!shadow-none active:!outline-none active:!shadow-none !outline-none !shadow-none",
        },
        buttonsStyling: false,
        didOpen: () => {
          ["swal-date", "swal-time"].forEach((id) => {
            const el = document.getElementById(id);
            if (el) {
              el.addEventListener("click", () => {
                try {
                  if (typeof el.showPicker === "function") el.showPicker();
                } catch (err) {}
              });
            }
          });
        },
        preConfirm: () => {
          const dateVal = document.getElementById("swal-date").value.trim();
          const timeVal = document.getElementById("swal-time").value.trim();
          const eventVal = document.getElementById("swal-event").value;

          if (!dateVal) {
            Swal.showValidationMessage("Date is required");
            return false;
          }
          if (!timeVal) {
            Swal.showValidationMessage("Time is required");
            return false;
          }
          const fullTime = timeVal.length === 5 ? `${timeVal}:00` : timeVal;
          return { date: dateVal, time: fullTime, event: eventVal };
        },
      });

      if (!formValues) return;
      let { date, time, event } = formValues;
      const updatedTime = `${date} ${time}`;
      const hhmm = time.slice(0, 5);
      const [hStr] = hhmm.split(":");
      const hours = parseInt(hStr, 10);
      if (hours < 3) {
        event = "time-out";
      } else if (!event) {
        event = rec.event || "time-in";
      }

      let currentSettings = settings;
      if (!currentSettings) {
        try {
          const { data: sData } = await supabase.from("settings").select("*").eq("id", 1).maybeSingle();
          if (sData) {
            currentSettings = sData;
            setSettings(sData);
          }
        } catch (_) {}
      }

      const updatedStatus = determineAttendanceStatus(hhmm, event, currentSettings || {}, false);

      let { error } = await supabase
        .from("attendance")
        .update({ device_time: updatedTime, event, status: updatedStatus, manually_edited: 1 })
        .eq("id", rec.id);

      if (error && String(error.message || "").includes("manually_edited")) {
        const retryRes = await supabase
          .from("attendance")
          .update({ device_time: updatedTime, event, status: updatedStatus })
          .eq("id", rec.id);
        error = retryRes.error;
      }

      if (error) {
        Swal.fire({
          title: "Error",
          text: error.message,
          icon: "error",
          confirmButtonText: "OK",
          customClass: {
            popup: "!rounded-3xl !shadow-[0_24px_60px_rgba(0,0,0,0.15)] !px-8 !py-8 !max-w-[380px]",
            confirmButton: "!bg-red-500 hover:!bg-red-600 !text-white !font-semibold !rounded-lg !px-8 !py-2.5 !text-sm",
          },
          buttonsStyling: false,
        });
        return;
      }
      setRecords((prev) =>
        prev.map((r) => (r.id === rec.id ? { ...r, device_time: updatedTime, event, status: updatedStatus } : r))
      );
      showToast("Attendance updated successfully!");
      fetchAttendancePageData(currentPage, { silent: true });
    } catch (e) {
      console.error('handleEdit failed', e);
      Swal.fire({
        title: 'Error',
        text: e.message || String(e),
        icon: 'error',
        confirmButtonText: 'OK',
        customClass: {
          popup: '!rounded-3xl !shadow-[0_24px_60px_rgba(0,0,0,0.15)] !px-8 !py-8 !max-w-[380px]',
          confirmButton: '!bg-red-500 hover:!bg-red-600 !text-white !font-semibold !rounded-lg !px-8 !py-2.5 !text-sm',
        },
        buttonsStyling: false,
      });
    }
  };

  const refreshAfterRemoval = (removedCount = 1) => {
    if (records.length <= removedCount && currentPage > 1) {
      setCurrentPage((p) => Math.max(1, p - 1));
    } else {
      fetchAttendancePageData(currentPage, { silent: true });
    }
  };

  const handleArchive = async (rec) => {
    const confirm = await Swal.fire({
      title: "Archive Attendance",
      text: "Are you sure you want to archive this record?",
      icon: "warning",
      showCancelButton: true,
      confirmButtonText: "Archive",
      confirmButtonColor: "#237227",
      cancelButtonColor: "#ffffff",
      customClass: {
        popup: "!rounded-3xl !shadow-[0_24px_60px_rgba(0,0,0,0.15)] !px-8 !py-8 !max-w-[380px]",
        title: "!text-gray-800 !text-[1.35rem] !font-bold !mt-2",
        actions: "!flex !items-center !justify-center !gap-4 !mt-6 !w-full",
        confirmButton: "!bg-[#237227] hover:!bg-[#1a5a1d] !text-white !font-semibold !rounded-lg !px-6 !py-2.5 !text-sm cursor-pointer !m-0 !min-w-[100px]",
        cancelButton: "!bg-white !border !border-gray-300 !text-gray-700 !font-semibold !rounded-lg !px-6 !py-2.5 !text-sm cursor-pointer !m-0 !min-w-[100px]",
      },
      buttonsStyling: false,
    });
    if (confirm.isConfirmed) {
      const { error: archErr } = await supabase
        .from("attendance")
        .update({ archived: true })
        .eq("id", rec.id);
      if (archErr) {
        Swal.fire({
          title: "Error",
          text: archErr.message,
          icon: "error",
          confirmButtonText: "OK",
          customClass: {
            popup: "!rounded-3xl !shadow-[0_24px_60px_rgba(0,0,0,0.15)] !px-8 !py-8 !max-w-[380px]",
            confirmButton: "!bg-red-500 hover:!bg-red-600 !text-white !font-semibold !rounded-lg !px-8 !py-2.5 !text-sm",
          },
          buttonsStyling: false,
        });
      } else {
        showToast("Attendance archived successfully!");
        refreshAfterRemoval(1);
      }
    }
  };

  const handleRestore = async (rec) => {
    const { error: resErr } = await supabase
      .from("attendance")
      .update({ archived: false })
      .eq("id", rec.id);
    if (resErr) {
      Swal.fire({
        title: "Error",
        text: resErr.message,
        icon: "error",
        confirmButtonText: "OK",
        customClass: {
          popup: "!rounded-3xl !shadow-[0_24px_60px_rgba(0,0,0,0.15)] !px-8 !py-8 !max-w-[380px]",
          confirmButton: "!bg-red-500 hover:!bg-red-600 !text-white !font-semibold !rounded-lg !px-8 !py-2.5 !text-sm",
        },
        buttonsStyling: false,
      });
    } else {
      showToast("Attendance restored successfully!");
      refreshAfterRemoval(1);
    }
  };

  const handleDeleteFromDahua = async (rec) => {
    const confirm = await Swal.fire({
      title: "Delete from Dahua?",
      text: "This permanently deletes the matching attendance record from the Dahua device and this website.",
      icon: "warning",
      showCancelButton: true,
      confirmButtonText: "Delete from Dahua",
      confirmButtonColor: "#dc2626",
      cancelButtonColor: "#ffffff",
      customClass: {
        popup: "!rounded-3xl !shadow-[0_24px_60px_rgba(0,0,0,0.15)] !px-8 !py-8 !max-w-[380px]",
        title: "!text-gray-800 !text-[1.35rem] !font-bold !mt-2",
        actions: "!flex !items-center !justify-center !gap-4 !mt-6 !w-full",
        confirmButton: "!bg-[#dc2626] hover:!bg-red-700 !text-white !font-semibold !rounded-lg !px-6 !py-2.5 !text-sm cursor-pointer !m-0 !min-w-[100px]",
        cancelButton: "!bg-white !border !border-gray-300 !text-gray-700 !font-semibold !rounded-lg !px-6 !py-2.5 !text-sm cursor-pointer !m-0 !min-w-[100px]",
      },
      buttonsStyling: false,
    });
    if (!confirm.isConfirmed) return;

    try {
      const data = await deleteDahuaAttendance(rec.person_id, rec.device_time, rec.id);

      if (data && data.error) {
        throw new Error(data.error);
      }

      const { error: dbError } = await supabase.from("attendance").delete().eq("id", rec.id);
      if (dbError) {
        throw new Error(dbError.message || "Could not delete the website record.");
      }

      showToast("Attendance deleted from Dahua successfully!");
      refreshAfterRemoval(1);
    } catch (err) {
      Swal.fire({
        title: "Delete failed",
        text: err.message || "Could not delete the Dahua record.",
        icon: "error",
        confirmButtonText: "OK",
        customClass: {
          popup: "!rounded-3xl !shadow-[0_24px_60px_rgba(0,0,0,0.15)] !px-8 !py-8 !max-w-[380px]",
          confirmButton: "!bg-red-500 hover:!bg-red-600 !text-white !font-semibold !rounded-lg !px-8 !py-2.5 !text-sm",
        },
        buttonsStyling: false,
      });
    }
  };

  const handleBatchDeleteFromDahua = async () => {
    if (selectedRecords.size === 0) return;
    
    const confirm = await Swal.fire({
      title: `Delete ${selectedRecords.size} records from Dahua?`,
      text: "This permanently deletes the matching attendance records from the Dahua device and this website.",
      icon: "warning",
      showCancelButton: true,
      confirmButtonText: "Delete from Dahua",
      confirmButtonColor: "#dc2626",
      cancelButtonColor: "#ffffff",
      customClass: {
        popup: "!rounded-3xl !shadow-[0_24px_60px_rgba(0,0,0,0.15)] !px-8 !py-8 !max-w-[380px]",
        title: "!text-gray-800 !text-[1.35rem] !font-bold !mt-2",
        actions: "!flex !items-center !justify-center !gap-4 !mt-6 !w-full",
        confirmButton: "!bg-[#dc2626] hover:!bg-red-700 !text-white !font-semibold !rounded-lg !px-6 !py-2.5 !text-sm cursor-pointer !m-0 !min-w-[100px]",
        cancelButton: "!bg-white !border !border-gray-300 !text-gray-700 !font-semibold !rounded-lg !px-6 !py-2.5 !text-sm cursor-pointer !m-0 !min-w-[100px]",
      },
      buttonsStyling: false,
    });
    if (!confirm.isConfirmed) return;

    Swal.fire({
      title: "Deleting...",
      html: `Deleting ${selectedRecords.size} record(s) from Dahua and database...`,
      allowOutsideClick: false,
      didOpen: () => {
        Swal.showLoading();
      }
    });

    let successCount = 0;
    let failCount = 0;
    
    const recordsToDelete = Array.from(selectedRecords).map(id => records.find(r => r.id === id)).filter(Boolean);

    for (const rec of recordsToDelete) {
      try {
        const data = await deleteDahuaAttendance(rec.person_id, rec.device_time, rec.id);
        if (data && data.error) throw new Error(data.error);

        const { error: dbError } = await supabase.from("attendance").delete().eq("id", rec.id);
        if (dbError) throw new Error(dbError.message || "Could not delete the website record.");
        
        successCount++;
      } catch (err) {
        failCount++;
        console.error("Failed to delete record:", rec.id, err);
      }
    }
    
    setSelectedRecords(new Set());
    
    if (failCount > 0) {
      Swal.fire("Delete completed with errors", `Successfully deleted ${successCount} records. Failed to delete ${failCount} records.`, "warning");
    } else {
      showToast(`Successfully deleted ${successCount} record(s) from Dahua!`);
    }
    if (successCount > 0) {
      refreshAfterRemoval(successCount);
    }
  };

  const startIndex = (currentPage - 1) * itemsPerPage;
  const currentRecords = records;

  const handleToggleSelectAll = (e) => {
    if (e.target.checked) {
      const pageIds = currentRecords.map((r) => r.id);
      setSelectedRecords(new Set(pageIds));
    } else {
      setSelectedRecords(new Set());
    }
  };

  const handleToggleSelect = (id) => {
    setSelectedRecords(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const columns = [
    { key: "photo", label: "Photo" },
    { key: "device_time", label: "Attendance Time" },
    { key: "person_id", label: "Person ID" },
    { key: "name", label: "Employee Name" },
    { key: "department", label: "Department" },
    { key: "work_hours", label: "Work Hours" },
    { key: "status", label: "Attendance Status" },
    { key: "method", label: "Attendance Method" },
  ];

  const handleExportExcel = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const result = await fetchAttendanceRecordsExport({
        search: debouncedSearch,
        status: statusFilter,
        department: departmentFilter,
        method: methodFilter,
        date: selectedDate,
        archived: showArchived,
        sortOrder,
      });
      const exportRows = Array.isArray(result?.data) ? result.data : [];
      if (exportRows.length === 0) {
        showToast("No attendance records to export.", "info");
        return;
      }

      const exportData = exportRows.map((row) => {
        const person = personsById.get(String(row.person_id)) || {};
        return {
          "Date & Time": row.device_time ? formatDateTime(row.device_time) : "",
          "Person ID": row.person_id || "",
          "Employee Name": person.name || row.name || "",
          Department: person.department || row.department || "",
          "Attendance Event": row.event || "",
          "Attendance Status":
            getAttendanceStatus(
              { ...row, department: row.department || person.department },
              settings,
              departmentRates
            ) ||
            row.status ||
            "",
          "Attendance Method": row.method || "",
        };
      });

      const ws = XLSX.utils.json_to_sheet(exportData);

      const colWidths = Object.keys(exportData[0]).map((key) => {
        let maxLen = key ? String(key).length : 10;
        exportData.forEach((row) => {
          const val = row[key];
          if (val !== undefined && val !== null) {
            const len = String(val).length;
            if (len > maxLen) maxLen = len;
          }
        });
        return { wch: Math.max(maxLen + 4, 14) };
      });
      ws["!cols"] = colWidths;
      if (ws["!ref"]) ws["!autofilter"] = { ref: ws["!ref"] };

      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Attendance Records");
      XLSX.writeFile(wb, "attendance_records.xlsx");
    } catch (err) {
      Swal.fire({
        title: "Export Failed",
        text: err.message || "Could not export attendance records.",
        icon: "error",
        confirmButtonText: "OK",
      });
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="attendance-table-root mx-auto pt-0 pb-6 px-0 max-w-full font-sans bg-white min-h-screen text-[#2c382d]">
      <style>{`
        .attendance-table-root button,
        .attendance-table-root button:hover,
        .attendance-table-root button:hover:not(:disabled),
        .attendance-table-root button:focus,
        .attendance-table-root button:active,
        .attendance-table-root input,
        .attendance-table-root input:focus,
        .attendance-table-root select,
        .attendance-table-root select:focus,
        .attendance-table-root *:focus,
        .attendance-table-root div,
        .attendance-table-root img,
        .attendance-table-root a {
          transform: none !important;
          outline: none !important;
          box-shadow: none !important;
        }
        .attendance-table-root input:focus,
        .attendance-table-root select:focus {
          border-color: #dce3dd !important;
          outline: none !important;
          box-shadow: none !important;
        }
        .attendance-table-root button:focus,
        .attendance-table-root button:focus-visible {
          outline: none !important;
          box-shadow: none !important;
        }
        .attendance-table-root table tbody tr,
        .attendance-table-root table tbody tr td {
          transition: none !important;
        }
        .attendance-table-root table tbody tr:nth-child(odd),
        .attendance-table-root table tbody tr:nth-child(odd):hover,
        .attendance-table-root table tbody tr:nth-child(odd):hover td {
          background-color: #ffffff !important;
        }
        .attendance-table-root table tbody tr:nth-child(even),
        .attendance-table-root table tbody tr:nth-child(even):hover,
        .attendance-table-root table tbody tr:nth-child(even):hover td {
          background-color: #f9fafb !important;
        }
        .attendance-table-root table th,
        .attendance-table-root table th:hover {
          background-color: #ffffff !important;
        }

        /* SweetAlert2 Dialog Overrides */
        .swal2-container .swal2-popup button,
        .swal2-container .swal2-popup button:hover,
        .swal2-container .swal2-popup button:hover:not(:disabled),
        .swal2-container .swal2-popup button:focus,
        .swal2-container .swal2-popup button:active,
        .swal2-container .swal2-actions button,
        .swal2-container .swal2-actions button:hover,
        .swal2-container .swal2-actions button:focus {
          transform: none !important;
          outline: none !important;
          box-shadow: none !important;
        }
        .swal2-container .swal2-popup input,
        .swal2-container .swal2-popup select,
        .swal2-container #swal-time,
        .swal2-container #swal-event,
        .swal2-container #swal-status {
          outline: none !important;
          box-shadow: none !important;
        }
        .swal2-container .swal2-popup input:focus,
        .swal2-container .swal2-popup select:focus,
        .swal2-container #swal-time:focus,
        .swal2-container #swal-event:focus,
        .swal2-container #swal-status:focus {
          border-color: #237227 !important;
          outline: none !important;
          box-shadow: 0 0 0 1px #237227 !important;
        }
      `}</style>
      <div className="mb-6 flex flex-col items-start gap-1.5">
        <h1 className="text-[2.5rem] font-extrabold m-0 tracking-[-0.02em]">
          <span className="text-[#2c382d]">Attendance </span>
          <span className="text-[#237227]">Records</span>
        </h1>
      </div>

      {/* Filter Bar */}
      <div className="flex flex-nowrap justify-between items-center gap-3.5 mb-5 py-3 px-4 bg-white rounded-xl shadow-[0_1px_4px_rgba(0,0,0,0.04)] border border-[#edf2ee] overflow-x-auto">
        <div className="flex flex-nowrap gap-2.5 items-center">
          <div className="relative">
            <FiSearch className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm" />
            <input
              type="text"
              placeholder="Search name or ID"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="py-2 pr-3.5 pl-9 text-[0.85rem] rounded-md border border-[#dce3dd] bg-white text-[#2c382d] min-w-[180px] outline-none focus:border-[#237227] focus:ring-0 transition-colors"
            />
          </div>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="py-2 px-3 text-[0.85rem] rounded-md border border-[#dce3dd] bg-white text-[#2c382d] cursor-pointer min-w-[130px] outline-none focus:border-[#237227] focus:ring-0 transition-colors"
          >
            <option value="">All Status</option>
            <option value="early-in">early-in</option>
            <option value="on-time">on-time</option>
            <option value="late">late</option>
            <option value="early-out">early-out</option>
            <option value="overtime">overtime</option>
            <option value="submitted a leave form.">submitted a leave form.</option>
          </select>
          <select
            value={departmentFilter}
            onChange={(e) => setDepartmentFilter(e.target.value)}
            className="py-2 px-3 text-[0.85rem] rounded-md border border-[#dce3dd] bg-white text-[#2c382d] cursor-pointer min-w-[130px] outline-none focus:border-[#237227] focus:ring-0 transition-colors"
          >
            <option value="">All Departments</option>
            {departmentOptions.map((dept) => (
              <option key={dept} value={dept}>
                {dept}
              </option>
            ))}
          </select>
          <select
            value={methodFilter}
            onChange={(e) => setMethodFilter(e.target.value)}
            className="py-2 px-3 text-[0.85rem] rounded-md border border-[#dce3dd] bg-white text-[#2c382d] cursor-pointer min-w-[130px] outline-none focus:border-[#237227] focus:ring-0 transition-colors"
          >
            <option value="">All Methods</option>
            <option value="face">face</option>
            <option value="field-site">field-site</option>
            <option value="admin-entry">admin-entry</option>
            <option value="leave-form">leave-form</option>
          </select>
          <input
            type="date"
            value={selectedDate}
            onChange={(e) => setSelectedDate(e.target.value)}
            className="py-2 px-3 text-[0.85rem] rounded-md border border-[#dce3dd] bg-white text-[#2c382d] cursor-pointer min-w-[130px] outline-none focus:border-[#237227] focus:ring-0 transition-colors"
          />
          <button
            aria-label="Toggle sort order"
            onClick={() => setSortOrder((s) => (s === "asc" ? "desc" : "asc"))}
            className="py-2 px-4 rounded-md bg-[#237227] text-white text-[0.85rem] cursor-pointer font-semibold min-w-[60px] text-center outline-none focus:outline-none"
          >
            {sortOrder === "asc" ? "Asc" : "Desc"}
          </button>
        </div>

        <div className="flex gap-2.5 flex-nowrap items-center">
          <div className="inline-flex items-center justify-center py-[7px] px-3.5 rounded-md bg-white border border-[#237227] text-[#237227] text-[0.85rem] font-semibold whitespace-nowrap">
            {totalRecords + " records"}
          </div>
          <button
            type="button"
            onClick={() =>
              setSelectedDate((prev) => (prev ? "" : getLocalTodayKey()))
            }
            className={`inline-flex items-center gap-1.5 py-2 px-4 rounded-md text-[0.85rem] font-semibold cursor-pointer whitespace-nowrap border border-[#237227] shadow-[0_1px_2px_rgba(0,0,0,0.03)] outline-none focus:outline-none ${
              !selectedDate
                ? "bg-[#f0f7f0] text-[#237227]"
                : "bg-white text-[#237227]"
            }`}
          >
            {selectedDate ? (
              <>
                <FiList /> Show All Records
              </>
            ) : (
              <>
                <FiCalendar /> Show Today
              </>
            )}
          </button>
          <button
            onClick={() => setShowArchived((a) => !a)}
            className="inline-flex items-center gap-1.5 py-2 px-4 rounded-md text-[0.85rem] font-semibold cursor-pointer whitespace-nowrap bg-white text-[#237227] border border-[#237227] shadow-[0_1px_2px_rgba(0,0,0,0.03)] outline-none focus:outline-none"
          >
            {Icons.archive} {showArchived ? "Show Active" : "Show Archived"}
          </button>
          <button
            onClick={handleExportExcel}
            disabled={exporting}
            className="inline-flex items-center gap-1.5 py-2 px-4 rounded-md text-[0.85rem] font-semibold cursor-pointer whitespace-nowrap bg-[#237227] text-white shadow-[0_1px_4px_rgba(35,114,39,0.2)] border-none disabled:opacity-70 disabled:cursor-not-allowed outline-none focus:outline-none"
          >
            {Icons.download} {exporting ? "Exporting..." : "Export Excel"}
          </button>
          {selectedRecords.size > 0 && (
            <button
              onClick={handleBatchDeleteFromDahua}
              className="inline-flex items-center gap-1.5 py-2 px-4 rounded-md text-[0.85rem] font-semibold cursor-pointer whitespace-nowrap bg-red-600 hover:bg-red-700 text-white shadow-[0_1px_4px_rgba(220,38,38,0.2)] border-none outline-none focus:outline-none"
            >
              Delete Selected from Dahua ({selectedRecords.size})
            </button>
          )}
          <button
            onClick={handleSyncDahuaAttendance}
            disabled={syncingDahua}
            className="inline-flex items-center gap-1.5 py-2 px-4 rounded-md text-[0.85rem] font-semibold cursor-pointer whitespace-nowrap bg-gradient-to-br from-[#059669] to-[#1d5e20] text-white shadow-[0_1px_4px_rgba(5,150,105,0.2)] border-none disabled:opacity-70 disabled:cursor-not-allowed outline-none focus:outline-none"
          >
            <FiRefreshCw className="mr-1.5" /> Sync Dahua
          </button>
        </div>
      </div>

      {/* Table */}
      <div className="relative rounded-2xl overflow-hidden shadow-[0_2px_14px_rgba(44,56,45,0.06)] bg-white border-none min-h-[540px] flex flex-col justify-between">
        {isPageLoading && currentRecords.length > 0 && (
          <div className="absolute inset-x-0 top-0 z-20 flex items-center justify-center py-2 bg-[#f0f7f0]/95 border-b border-[#c3e3c3] text-[#237227] text-xs font-semibold">
            Loading page {currentPage}...
          </div>
        )}
        <div className="overflow-x-auto flex-1">
          <table className="w-full border-collapse text-[0.875rem] min-w-[1200px]">
            <thead>
              <tr>
                <th className="sticky top-0 z-10 bg-white text-black font-bold py-3.5 px-3.5 text-center border-b-2 border-gray-200 w-12">
                  <input 
                    type="checkbox" 
                    onChange={handleToggleSelectAll} 
                    checked={currentRecords.length > 0 && selectedRecords.size === currentRecords.length}
                    className="cursor-pointer rounded border-gray-300 text-[#237227] focus:ring-[#237227]"
                  />
                </th>
                {columns.map((col) => (
                  <th key={col.key} className="sticky top-0 z-10 bg-white text-black font-bold py-3.5 px-3.5 text-left border-b-2 border-gray-200 tracking-wide uppercase text-xs whitespace-nowrap">
                    {col.label}
                  </th>
                ))}
                <th className="sticky top-0 z-10 bg-white text-black font-bold py-3.5 px-3.5 text-left border-b-2 border-gray-200 tracking-wide uppercase text-xs whitespace-nowrap">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody>
              {isPageLoading && currentRecords.length === 0 ? (
                <tr>
                  <td colSpan={columns.length + 2} className="text-center py-[72px] px-5 text-[#677368] text-base">
                    Loading attendance records...
                  </td>
                </tr>
              ) : currentRecords.length === 0 ? (
                <tr>
                  <td colSpan={columns.length + 2} className="text-center py-[72px] px-5 text-[#677368] text-base">
                    {showArchived
                      ? "No archived attendance records found."
                      : "No attendance records found."}
                  </td>
                </tr>
              ) : (
                currentRecords.map((row) => {
                  const person = personsById.get(String(row.person_id)) || {};
                  
                  return (
                    <tr key={row.id} className="odd:bg-white even:bg-[#f9fafb]">
                      <td className="py-[13px] px-3.5 border-b border-[#edf2ee] text-center align-middle w-12">
                        <input 
                          type="checkbox"
                          checked={selectedRecords.has(row.id)}
                          onChange={() => handleToggleSelect(row.id)}
                          className="cursor-pointer rounded border-gray-300 text-[#237227] focus:ring-[#237227]"
                        />
                      </td>
                      {columns.map((col) => {
                        if (col.key === "photo") {
                          const displayPhoto = row.photo || person.registration_photo;
                          return (
                            <td key="photo" className="py-[13px] px-3.5 border-b border-[#edf2ee] align-middle">
                              {displayPhoto ? (
                                <div className="flex flex-col items-center gap-1">
                                  <div className="relative group inline-block">
                                    <img
                                      src={displayPhoto}
                                      alt="attendance record"
                                      className="w-[52px] h-[52px] object-cover rounded-[10px] border-2 border-[#edf2ee] shadow-[0_2px_6px_rgba(0,0,0,0.06)] cursor-pointer hover:border-[#237227] transition-all"
                                      onClick={() => openPhotoModal(displayPhoto, (person.name || row.name || row.person_id) + (row.photo ? " (Store Proof)" : ""))}
                                    />
                                    {row.photo && (
                                      <span className="absolute -bottom-1 -right-1 bg-[#237227] text-white text-[8px] font-bold px-1 py-0.2 rounded-full shadow">
                                        Store
                                      </span>
                                    )}
                                  </div>
                                  <span className="text-[0.68rem] text-[#677368] font-medium">
                                    {row.device_time
                                      ? new Date(row.device_time).toLocaleString(undefined, {
                                          hour: "2-digit",
                                          minute: "2-digit",
                                          second: "2-digit",
                                        })
                                      : ""}
                                  </span>
                                </div>
                              ) : (
                                <span className="text-gray-400">No photo</span>
                              )}
                            </td>
                          );
                        }
                        
                        let value = row[col.key];
                        if (col.key === "name") value = person.name || row.name || "";
                        if (col.key === "department") value = person.department || row.department || "";
                        if (col.key === "status") value = getAttendanceStatus({ ...row, department: row.department || person.department }, settings, departmentRates);
                        if (col.key === "device_time" && row[col.key]) value = formatDateTime(row[col.key]);
                        if (col.key === "shift") {
                          if (!settings) value = "N/A";
                          else {
                            const time = new Date(row.device_time);
                            const hour = time.getHours();
                            const minute = time.getMinutes();
                            const totalMinutes = hour * 60 + minute;
                            const morningEnd = settings.morning_end ? settings.morning_end.split(":").map(Number) : [0, 0];
                            const afternoonStart = settings.afternoon_start ? settings.afternoon_start.split(":").map(Number) : [0, 0];
                            const morningEndMin = morningEnd[0] * 60 + morningEnd[1];
                            const afternoonStartMin = afternoonStart[0] * 60 + afternoonStart[1];
                            
                            if (totalMinutes < 3 * 60) value = "Afternoon Shift";
                            else if (totalMinutes <= morningEndMin) value = "Morning Shift";
                            else if (totalMinutes >= afternoonStartMin) value = "Afternoon Shift";
                            else value = "N/A";
                          }
                        }
                        if (col.key === "work_hours") {
                          if (
                            String(row.event || "").toLowerCase() === "leave" ||
                            String(row.method || "").toLowerCase() === "leave-form"
                          ) {
                            value = "Leave Form";
                          } else if (!settings) {
                            value = "N/A";
                          } else {
                            let label = "";
                            let configTime = "";
                            if (row.event === "time-in" || row.event === "time-out") {
                              const rowDate = row.device_time ? new Date(row.device_time) : null;
                              const rowHour = rowDate && !isNaN(rowDate.getTime()) ? rowDate.getHours() : -1;
                              const rowMins = rowDate && !isNaN(rowDate.getTime()) ? rowHour * 60 + rowDate.getMinutes() : -1;
                              const mEndParts = settings.morning_end ? settings.morning_end.split(":").map(Number) : [11, 59];
                              const mEndMins = mEndParts[0] * 60 + (mEndParts[1] || 0);
                              if (rowHour >= 0 && rowHour < 3) {
                                label = "Afternoon Out";
                                configTime = settings.afternoon_end;
                              } else if (row.event === "time-in") {
                                if (rowMins > mEndMins) {
                                  label = "Afternoon In";
                                  configTime = settings.afternoon_start || "13:00:00";
                                } else {
                                  label = "Morning In";
                                  configTime = settings.morning_start;
                                }
                              } else {
                                label = "Afternoon Out";
                                configTime = settings.afternoon_end;
                              }
                            } else {
                              value = "N/A";
                            }
                            value = label && configTime ? `${label}: ${configTime}` : "N/A";
                          }
                        }

                        if (col.key === "status") {
                          let badgeClass = "bg-gray-100 text-gray-700 border border-gray-200";
                          const lowerVal = String(value || "").toLowerCase().trim();

                          if (lowerVal === "on-time" || lowerVal === "on time") {
                            badgeClass = "bg-[#237227]/10 text-[#237227] border border-[#237227]/30";
                          } else if (lowerVal === "early-in" || lowerVal === "early in") {
                            badgeClass = "bg-[#237227] text-white border border-[#237227]";
                          } else if (lowerVal === "late") {
                            badgeClass = "bg-red-50 text-red-600 border border-red-200";
                          } else if (lowerVal === "early-out" || lowerVal === "early out") {
                            badgeClass = "bg-orange-50 text-orange-600 border border-orange-200";
                          } else if (lowerVal === "overtime") {
                            badgeClass = "bg-[#97D7FF] text-white border border-[#97D7FF]";
                          } else if (lowerVal === "submitted a leave form.") {
                            badgeClass = "bg-indigo-50 text-indigo-700 border border-indigo-200";
                          }

                          return (
                            <td 
                              key={col.key} 
                              className="py-[13px] px-3.5 border-b border-[#edf2ee] align-middle"
                            >
                              {value && value !== "-" && value !== "N/A" ? (
                                <span className={`inline-flex items-center justify-center px-2.5 py-0.5 rounded-full text-xs font-semibold ${badgeClass}`}>
                                  {value}
                                </span>
                              ) : (
                                "N/A"
                              )}
                            </td>
                          );
                        }

                        if (col.key === "method") {
                          return (
                            <td key="method" className="py-[13px] px-3.5 border-b border-[#edf2ee] align-middle text-[#2c382d]">
                              <div className="flex items-center gap-1.5">
                                <span className="inline-block px-2.5 py-0.5 rounded text-xs font-semibold bg-gray-50 border border-gray-200 text-gray-700">
                                  {value || "N/A"}
                                </span>
                                {row.point && (
                                  <a
                                    href={"https://www.google.com/maps?q=" + encodeURIComponent(row.point)}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    title={"GPS: " + row.point + " - Open in Google Maps"}
                                    className="text-blue-600 hover:text-blue-800 text-sm"
                                  >
                                    <FiMapPin />
                                  </a>
                                )}
                              </div>
                            </td>
                          );
                        }

                        return (
                          <td 
                            key={col.key} 
                            className={`py-[13px] px-3.5 border-b border-[#edf2ee] align-middle text-[#2c382d] font-normal ${col.key === 'person_id' ? 'font-mono' : ''} ${col.key === 'point' ? 'max-w-[220px] break-words' : 'whitespace-normal'}`}
                          >
                            {value || "N/A"}
                          </td>
                        );
                      })}
                      
                      <td className="py-[13px] px-3.5 border-b border-[#edf2ee] align-middle text-[#2c382d]">
                        <div className="flex flex-row gap-2 flex-nowrap items-center justify-start">
                          {String(row.event || "").toLowerCase() === "leave" ||
                          String(row.method || "").toLowerCase() === "leave-form" ? (
                            <>
                              {row.leave_request_id && (
                                <button
                                  type="button"
                                  onClick={() => handleOpenLeavePdf(row)}
                                  className="py-1.5 px-2.5 rounded-md border-none text-xs font-semibold cursor-pointer inline-flex items-center gap-1 bg-indigo-600 hover:bg-indigo-700 text-white tracking-[0.01em] whitespace-nowrap outline-none focus:outline-none"
                                >
                                  <FiFileText /> View Leave PDF
                                </button>
                              )}
                              {!row.archived ? (
                                <button
                                  onClick={() => handleArchive(row)}
                                  className="py-1.5 px-2.5 rounded-md border border-gray-300 text-xs font-semibold cursor-pointer inline-flex items-center gap-1 bg-white text-[#2c382d] tracking-[0.01em] whitespace-nowrap outline-none focus:outline-none"
                                >
                                  {Icons.archive} Archive
                                </button>
                              ) : (
                                <button
                                  onClick={() => handleRestore(row)}
                                  className="py-1.5 px-2.5 rounded-md border-none text-xs font-semibold cursor-pointer inline-flex items-center gap-1 bg-[#237227] hover:bg-[#1a5a1d] text-white tracking-[0.01em] whitespace-nowrap outline-none focus:outline-none"
                                >
                                  {Icons.restore} Restore
                                </button>
                              )}
                            </>
                          ) : !row.archived ? (
                            <>
                              <button
                                onClick={() => handleEdit(row)}
                                className="py-1.5 px-2.5 rounded-md border-none text-xs font-semibold cursor-pointer inline-flex items-center gap-1 bg-[#237227] text-[#ffffff] tracking-[0.01em] whitespace-nowrap outline-none focus:outline-none"
                              >
                                Edit Time
                              </button>
                              <button
                                onClick={() => handleArchive(row)}
                                className="py-1.5 px-2.5 rounded-md border border-gray-300 text-xs font-semibold cursor-pointer inline-flex items-center gap-1 bg-white text-[#2c382d] tracking-[0.01em] whitespace-nowrap outline-none focus:outline-none"
                              >
                                {Icons.archive} Archive
                              </button>
                              <button
                                onClick={() => handleDeleteFromDahua(row)}
                                className="py-1.5 px-2.5 rounded-md border-none text-xs font-semibold cursor-pointer inline-flex items-center gap-1 bg-[#dc2626] text-white tracking-[0.01em] whitespace-nowrap outline-none focus:outline-none"
                              >
                                Delete from Dahua
                              </button>
                            </>
                          ) : (
                            <button
                              onClick={() => handleRestore(row)}
                              className="py-1.5 px-2.5 rounded-md border-none text-xs font-semibold cursor-pointer inline-flex items-center gap-1 bg-[#237227] hover:bg-[#1a5a1d] text-white tracking-[0.01em] whitespace-nowrap outline-none focus:outline-none"
                            >
                              {Icons.restore} Restore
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
        <div className="flex justify-between items-center py-4 px-5 bg-white border-t border-[#edf2ee] rounded-b-xl">
          <div className="text-[#677368] text-[0.875rem]">
            Showing <strong>{totalRecords === 0 ? 0 : startIndex + 1}</strong> to <strong>{Math.min(startIndex + itemsPerPage, totalRecords)}</strong> of <strong>{totalRecords}</strong> records
          </div>
          <div className="flex gap-1.5 items-center">
            <button 
              className="flex items-center justify-center min-w-[32px] h-8 px-1.5 rounded-lg border border-[#dce3dd] bg-white text-[#677368] text-[0.85rem] font-semibold cursor-pointer outline-none focus:outline-none disabled:opacity-40 disabled:cursor-not-allowed"
              onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
              disabled={currentPage === 1}
            >
              &lt;
            </button>
            
            {Array.from({ length: totalPages }, (_, i) => i + 1)
              .filter(p => p === 1 || p === totalPages || Math.abs(currentPage - p) <= 1)
              .map((p, idx, arr) => {
                const isActive = p === currentPage;
                const renderButton = (
                  <button
                    key={p}
                    className={`flex items-center justify-center min-w-[32px] h-8 px-1.5 rounded-lg border text-[0.85rem] font-semibold cursor-pointer outline-none focus:outline-none ${
                      isActive 
                        ? "!bg-[#237227] !text-white !border-[#237227]" 
                        : "border-[#dce3dd] bg-white text-[#677368]"
                    }`}
                    onClick={() => setCurrentPage(p)}
                  >
                    {p}
                  </button>
                );

                if (idx > 0 && arr[idx] - arr[idx - 1] > 1) {
                  return (
                    <div key={`group-${p}`} className="flex items-center gap-1.5">
                      <span className="text-[#677368] px-0.5">...</span>
                      {renderButton}
                    </div>
                  );
                }
                return renderButton;
              })}
            
            <button 
              className="flex items-center justify-center min-w-[32px] h-8 px-1.5 rounded-lg border border-[#dce3dd] bg-white text-[#677368] text-[0.85rem] font-semibold cursor-pointer outline-none focus:outline-none disabled:opacity-40 disabled:cursor-not-allowed"
              onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
              disabled={currentPage === totalPages}
            >
              &gt;
            </button>
          </div>
        </div>
      </div>
      
      {/* Leave Form PDF Modal */}
      <LeavePdfModal
        open={leavePdfModal.open}
        leaveRequest={leavePdfModal.leaveRequest}
        updatingStatus={leavePdfModal.updating}
        onClose={() => setLeavePdfModal({ open: false, leaveRequest: null, updating: false })}
        onStatusChange={handleLeavePdfStatusChange}
      />

      {/* Photo modal */}
      {photoModal.visible && (
        <div
          onClick={() => closePhotoModal()}
          className="fixed inset-0 bg-black/60 z-[10000] flex items-center justify-center p-5"
        >
          <div 
            onClick={(e) => e.stopPropagation()} 
            className="max-w-[90%] max-h-[90%] rounded-lg overflow-hidden bg-white p-3 shadow-[0_12px_40px_rgba(2,6,23,0.4)]"
          >
            <div className="flex justify-end">
              <button 
                onClick={() => closePhotoModal()} 
                aria-label="Close photo" 
                className="bg-transparent border-none text-slate-900 text-[22px] cursor-pointer"
              >
                ×
              </button>
            </div>
            <div className="text-center">
              <img 
                src={photoModal.src} 
                alt={photoModal.title} 
                className="max-w-full max-h-[80vh] block mx-auto" 
              />
              {photoModal.title && <div className="mt-2 text-slate-900">{photoModal.title}</div>}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}