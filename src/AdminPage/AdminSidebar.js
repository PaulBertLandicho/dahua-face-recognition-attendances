import React, { useState, useEffect, useMemo, useCallback } from "react";
import { useNavigate, useLocation } from "react-router-dom";
import {
  fetchPendingLeaveCount,
  LEAVE_REQUESTS_UPDATED_EVENT,
} from "../utils/leaveApi";

// Icons
import {
  FiLogOut,
  FiUsers,
  FiHome,
  FiMenu,
  FiX,
  FiChevronDown,
  FiSliders,
} from "react-icons/fi";
import {
  MdOutlineAccessTime,
  MdPayments,
} from "react-icons/md";

const NAV_GROUPS = [
  {
    id: "attendance",
    label: "Attendance",
    icon: <MdOutlineAccessTime />,
    defaultOpen: true,
    items: [
      { label: "Attendance Records", path: "/admin/attendance" },
      { label: "Field Site Records", path: "/admin/field-attendance" },
      { label: "Leave Forms", path: "/admin/leave-requests" },
      { label: "Attendance Summary", path: "/admin/attendance-summary" },
    ],
  },
  {
    id: "payroll",
    label: "Payroll",
    icon: <MdPayments />,
    defaultOpen: true,
    items: [
      { label: "View Payroll", path: "/admin/payroll" },
      { label: "13th Month Pay", path: "/admin/thirteenth-month" },
      { label: "Released History Payroll", path: "/admin/released-history" },
      { label: "Payroll Released", path: "/admin/ReleasedPayrollLogs" },
    ],
  },
  {
    id: "organization",
    label: "Organization",
    icon: <FiUsers />,
    defaultOpen: true,
    items: [
      { label: "Persons", path: "/admin/persons" },
      { label: "Department Rates", path: "/admin/department-rates" },
    ],
  },
  {
    id: "settings",
    label: "System Settings",
    icon: <FiSliders />,
    defaultOpen: false,
    items: [
      { label: "Dahua Device & Sync", path: "/admin/device-monitoring" },
      { label: "Work Hours Settings", path: "/admin/settings" },
      { label: "Account Settings", path: "/admin/account-settings" },
    ],
  },
];

function isPathActive(pathname, targetPath) {
  if (!pathname || !targetPath) return false;
  return pathname === targetPath || pathname.startsWith(`${targetPath}/`);
}

export default function AdminSidebar({ onLogout, role }) {
  const navigate = useNavigate();
  const location = useLocation();

  const activeGroupId = useMemo(() => {
    const found = NAV_GROUPS.find((group) =>
      group.items.some((item) => isPathActive(location.pathname, item.path))
    );
    return found ? found.id : null;
  }, [location.pathname]);

  const [openGroups, setOpenGroups] = useState(() => {
    const initial = {};
    NAV_GROUPS.forEach((group) => {
      const hasActive = group.items.some((item) =>
        isPathActive(location.pathname, item.path)
      );
      initial[group.id] = group.defaultOpen || hasActive;
    });
    return initial;
  });

  // Always expand the group containing the currently active route
  useEffect(() => {
    if (activeGroupId) {
      setOpenGroups((prev) =>
        prev[activeGroupId] ? prev : { ...prev, [activeGroupId]: true }
      );
    }
  }, [activeGroupId]);

  const toggleGroup = (groupId) => {
    setOpenGroups((prev) => ({
      ...prev,
      [groupId]: !prev[groupId],
    }));
  };

  const [isMobileOpen, setIsMobileOpen] = useState(false);
  const [pendingLeaveCount, setPendingLeaveCount] = useState(0);
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth <= 760 : false
  );

  const loadPendingLeaveCount = useCallback(async () => {
    try {
      const res = await fetchPendingLeaveCount();
      if (res && typeof res.pending === "number") {
        setPendingLeaveCount(res.pending);
      }
    } catch (_) {
      // Non-critical badge refresh
    }
  }, []);

  useEffect(() => {
    loadPendingLeaveCount();
  }, [location.pathname, loadPendingLeaveCount]);

  useEffect(() => {
    const onRefresh = () => loadPendingLeaveCount();
    window.addEventListener(LEAVE_REQUESTS_UPDATED_EVENT, onRefresh);
    window.addEventListener("focus", onRefresh);
    const interval = setInterval(loadPendingLeaveCount, 60000);
    return () => {
      window.removeEventListener(LEAVE_REQUESTS_UPDATED_EVENT, onRefresh);
      window.removeEventListener("focus", onRefresh);
      clearInterval(interval);
    };
  }, [loadPendingLeaveCount]);

  useEffect(() => {
    function handleResize() {
      setIsMobile(window.innerWidth <= 760);
      if (window.innerWidth > 760) setIsMobileOpen(false);
    }
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  // Close mobile drawer on navigation
  useEffect(() => setIsMobileOpen(false), [location.pathname]);

  const isDashboardActive = isPathActive(location.pathname, "/admin/dashboard");

  return (
    <>
      {/* Mobile Top Bar */}
      {isMobile && (
        <div className="fixed top-3 left-3 right-3 h-14 flex items-center gap-3 z-[120]">
          <button
            type="button"
            aria-label="Open menu"
            onClick={() => setIsMobileOpen(true)}
            className="w-11 h-11 rounded-[10px] bg-[#237227] text-white flex items-center justify-center cursor-pointer text-xl border-none"
          >
            <FiMenu />
          </button>
          <div className="text-base font-bold text-gray-800">
            Multifactors Sales Attendance
          </div>
        </div>
      )}

      {/* Sidebar */}
      <aside
        className={[
          "admin-sidebar flex flex-col fixed left-0 top-0 h-screen max-h-screen bg-white border-r border-gray-200 pt-5 font-sans overflow-hidden",
          isMobile
            ? isMobileOpen
              ? "w-[270px] z-[120] shadow-xl"
              : "hidden"
            : "w-[295px] z-[100] shadow-sm",
        ].join(" ")}
      >
        <style>{`
          .admin-sidebar button,
          .admin-sidebar button:focus,
          .admin-sidebar button:focus-visible,
          .admin-sidebar button:hover,
          .admin-sidebar button:active {
            transform: none !important;
            outline: none !important;
            box-shadow: none !important;
            -webkit-tap-highlight-color: transparent !important;
          }
          .custom-sidebar-scroll::-webkit-scrollbar {
            width: 4px;
          }
          .custom-sidebar-scroll::-webkit-scrollbar-thumb {
            background-color: #e5e7eb;
            border-radius: 4px;
          }
        `}</style>

        {/* Logo Header */}
        <div className="flex items-center justify-between gap-2 px-6 pb-4 mb-3 border-b border-gray-200 flex-shrink-0">
          <img
            src={process.env.PUBLIC_URL + "/image/logosidebar.jpg"}
            alt="Multifactors Sales Attendance Logo"
            className="w-42 h-auto"
          />
          {isMobile && (
            <button
              type="button"
              aria-label="Close menu"
              onClick={() => setIsMobileOpen(false)}
              className="p-1.5 rounded-lg text-gray-500 hover:text-gray-800 hover:bg-gray-100 bg-transparent border-none cursor-pointer flex items-center justify-center"
            >
              <FiX className="text-lg" />
            </button>
          )}
        </div>

        {/* Scrollable Navigation */}
        <nav
          aria-label="Admin Navigation"
          className="flex-1 overflow-y-auto px-3.5 custom-sidebar-scroll pb-4 space-y-1.5 text-sm leading-5"
        >
          {/* Standalone Dashboard Item */}
          <button
            type="button"
            onClick={() => navigate("/admin/dashboard")}
            className={[
              "flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm leading-5 cursor-pointer transition-colors text-left w-full border-none",
              isDashboardActive
                ? "bg-[#237227] text-white font-semibold"
                : "bg-transparent hover:bg-gray-100 text-gray-800 font-semibold",
            ].join(" ")}
          >
            <span
              className={[
                "text-[1.15rem] w-5 flex items-center justify-center flex-shrink-0",
                isDashboardActive ? "text-white" : "text-[#237227]",
              ].join(" ")}
            >
              <FiHome />
            </span>
            <span className="truncate">Dashboard</span>
          </button>

          {/* Collapsible Category Groups */}
          <div className="space-y-1 pt-1">
            {NAV_GROUPS.map((group) => {
              const isOpen = Boolean(openGroups[group.id]);
              const hasActiveChild = activeGroupId === group.id;

              return (
                <div key={group.id} className="pt-1">
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => toggleGroup(group.id)}
                    className={[
                      "flex items-center justify-between w-full rounded-lg px-3 py-2 text-sm leading-5 font-semibold cursor-pointer transition-colors bg-transparent hover:bg-gray-50 border-none text-left",
                      hasActiveChild ? "text-[#1a5a1d]" : "text-gray-800",
                    ].join(" ")}
                  >
                    <span className="flex items-center gap-2.5 min-w-0">
                      <span
                        className={[
                          "text-[1.15rem] w-5 flex items-center justify-center flex-shrink-0",
                          hasActiveChild ? "text-[#237227]" : "text-gray-500",
                        ].join(" ")}
                      >
                        {group.icon}
                      </span>
                      <span className="truncate">{group.label}</span>
                    </span>
                    <FiChevronDown
                      className={[
                        "text-base text-gray-400 flex-shrink-0 transition-transform duration-200",
                        isOpen ? "rotate-0" : "-rotate-90",
                      ].join(" ")}
                    />
                  </button>

                  {isOpen && (
                    <div className="flex flex-col gap-0.5 mt-1 ml-[22px] pl-3 border-l border-gray-200">
                      {group.items.map((item) => {
                        const isActive = isPathActive(
                          location.pathname,
                          item.path
                        );

                        const isLeaveFormsItem = item.path === "/admin/leave-requests";
                        return (
                          <button
                            key={item.path}
                            type="button"
                            onClick={() => navigate(item.path)}
                            className={[
                              "flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm leading-5 cursor-pointer transition-colors text-left w-full border-none",
                              isActive
                                ? "bg-[#237227] text-white font-semibold"
                                : "bg-transparent hover:bg-gray-100 text-gray-600 hover:text-gray-900 font-medium",
                            ].join(" ")}
                          >
                            <span className="truncate">{item.label}</span>
                            {isLeaveFormsItem && pendingLeaveCount > 0 && (
                              <span
                                aria-label={`${pendingLeaveCount} pending leave request${pendingLeaveCount === 1 ? "" : "s"}`}
                                className={[
                                  "inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full text-[11px] font-bold shrink-0",
                                  isActive
                                    ? "bg-white text-[#237227]"
                                    : "bg-indigo-600 text-white",
                                ].join(" ")}
                              >
                                {pendingLeaveCount > 99 ? "99+" : pendingLeaveCount}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </nav>

        {/* Logout Footer */}
        <div className="p-3.5 border-t border-gray-100 flex-shrink-0 bg-white">
          <button
            type="button"
            onClick={onLogout}
            className="flex items-center justify-center gap-2 bg-gray-100 hover:bg-red-600 text-gray-700 hover:text-white border border-gray-200 hover:border-red-600 rounded-lg w-full py-2.5 text-sm leading-5 font-semibold cursor-pointer transition-colors duration-150"
          >
            <FiLogOut className="text-base" />
            <span>Logout</span>
          </button>
        </div>

        {/* Mobile Backdrop */}
        {isMobile && isMobileOpen && (
          <div
            role="button"
            aria-label="Close menu"
            onClick={() => setIsMobileOpen(false)}
            className="fixed inset-0 bg-black/[0.36] z-[119]"
          />
        )}
      </aside>
    </>
  );
}
