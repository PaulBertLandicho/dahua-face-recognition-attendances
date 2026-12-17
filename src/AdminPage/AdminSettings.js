import React, { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import Swal from "sweetalert2";
import { FiSun, FiMoon, FiAlertTriangle, FiCalendar, FiClock, FiDollarSign, FiMail } from "react-icons/fi";
import { supabase } from "../mysqlClient";
import HolidayManagerGlobal from "./HolidayManager";
import EmailNotificationSettings from "./EmailNotificationSettings";

const DEFAULT_SETTINGS = {
  morning_start: "08:00",
  morning_end: "11:59",
  afternoon_start: "13:00",
  afternoon_end: "17:00",
  morning_grace_minutes: 0,
  afternoon_grace_minutes: 0,
  late_count_limit: 5,
  payroll_period_days: 15,
  late_base_fee: 40,
  late_per_minute_fee: 1,
  late_tier_minor_fee: 10,
  late_tier_mid_fee: 25,
  late_tier_major_mode: "employee_hourly",
  late_tier_major_fee: 50,
};

export default function AdminSettings() {
  const [searchParams] = useSearchParams();
  const rawTab = searchParams.get("tab");
  const initialTab =
    rawTab === "holidays"
      ? "holidays"
      : rawTab === "notifications"
      ? "notifications"
      : "work-hours";
  const initialHolidayMonth = searchParams.get("month") || null;

  const [settings, setSettings] = useState(DEFAULT_SETTINGS);
  const [settingId, setSettingId] = useState(1);
  const [saving, setSaving] = useState(false);
  const [activeTab, setActiveTab] = useState(initialTab);

  useEffect(() => {
    const tabParam = searchParams.get("tab");
    if (tabParam === "holidays") {
      setActiveTab("holidays");
    } else if (tabParam === "notifications") {
      setActiveTab("notifications");
    }
  }, [searchParams]);

  useEffect(() => {
    async function fetchSettings() {
      try {
        let localTier = null;
        try {
          const raw = localStorage.getItem("late_tier_settings");
          if (raw) localTier = JSON.parse(raw);
        } catch (e) {}

        const { data, error } = await supabase
          .from("settings")
          .select("*")
          .limit(1)
          .maybeSingle();

        if (!error && data) {
          if (data.id) setSettingId(data.id);
          setSettings({
            morning_start: data.morning_start
              ? data.morning_start.slice(0, 5)
              : DEFAULT_SETTINGS.morning_start,
            morning_end: data.morning_end
              ? data.morning_end.slice(0, 5)
              : DEFAULT_SETTINGS.morning_end,
            afternoon_start: data.afternoon_start
              ? data.afternoon_start.slice(0, 5)
              : DEFAULT_SETTINGS.afternoon_start,
            afternoon_end: data.afternoon_end
              ? data.afternoon_end.slice(0, 5)
              : DEFAULT_SETTINGS.afternoon_end,
            morning_grace_minutes: Number.isFinite(Number(data.morning_grace_minutes))
              ? Number(data.morning_grace_minutes)
              : DEFAULT_SETTINGS.morning_grace_minutes,
            afternoon_grace_minutes: Number.isFinite(
              Number(data.afternoon_grace_minutes),
            )
              ? Number(data.afternoon_grace_minutes)
              : DEFAULT_SETTINGS.afternoon_grace_minutes,
            late_count_limit: Number.isFinite(Number(data.late_count_limit))
              ? Number(data.late_count_limit)
              : DEFAULT_SETTINGS.late_count_limit,
            payroll_period_days: Number.isFinite(Number(data.payroll_period_days))
              ? Number(data.payroll_period_days)
              : DEFAULT_SETTINGS.payroll_period_days,
            late_base_fee:
              data.late_base_fee !== undefined && data.late_base_fee !== null
                ? Number(data.late_base_fee)
                : localTier?.late_base_fee ?? DEFAULT_SETTINGS.late_base_fee,
            late_per_minute_fee:
              data.late_per_minute_fee !== undefined && data.late_per_minute_fee !== null
                ? Number(data.late_per_minute_fee)
                : localTier?.late_per_minute_fee ?? DEFAULT_SETTINGS.late_per_minute_fee,
            late_tier_minor_fee: Number.isFinite(Number(data.late_tier_minor_fee))
              ? Number(data.late_tier_minor_fee)
              : localTier?.late_tier_minor_fee ?? DEFAULT_SETTINGS.late_tier_minor_fee,
            late_tier_mid_fee: Number.isFinite(Number(data.late_tier_mid_fee))
              ? Number(data.late_tier_mid_fee)
              : localTier?.late_tier_mid_fee ?? DEFAULT_SETTINGS.late_tier_mid_fee,
            late_tier_major_mode: data.late_tier_major_mode
              ? data.late_tier_major_mode
              : localTier?.late_tier_major_mode || DEFAULT_SETTINGS.late_tier_major_mode,
            late_tier_major_fee: Number.isFinite(Number(data.late_tier_major_fee))
              ? Number(data.late_tier_major_fee)
              : localTier?.late_tier_major_fee ?? DEFAULT_SETTINGS.late_tier_major_fee,
          });
        } else if (!error) {
          setSettings(DEFAULT_SETTINGS);
        }
      } catch (e) {
        console.error("Error fetching settings:", e);
      }
    }
    fetchSettings();
  }, []);

  const handleChange = (e) => {
    const { name, value, type } = e.target;
    setSettings({
      ...settings,
      [name]: type === "number" ? (value === "" ? 0 : Number(value)) : value,
    });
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

  const handleSave = async () => {
    setSaving(true);

    const payload = {
      morning_start: settings.morning_start,
      morning_end: settings.morning_end,
      afternoon_start: settings.afternoon_start,
      afternoon_end: settings.afternoon_end,
      morning_grace_minutes: Number(settings.morning_grace_minutes) || 0,
      afternoon_grace_minutes: Number(settings.afternoon_grace_minutes) || 0,
      late_count_limit: Number(settings.late_count_limit) || 0,
      payroll_period_days: Number(settings.payroll_period_days) || 15,
      late_base_fee:
        settings.late_base_fee !== undefined ? Number(settings.late_base_fee) : 40,
      late_per_minute_fee:
        settings.late_per_minute_fee !== undefined
          ? Number(settings.late_per_minute_fee)
          : 1,
      late_tier_minor_fee: Number(settings.late_tier_minor_fee) || 10,
      late_tier_mid_fee: Number(settings.late_tier_mid_fee) || 25,
      late_tier_major_mode: settings.late_tier_major_mode || "employee_hourly",
      late_tier_major_fee: Number(settings.late_tier_major_fee) || 50,
      updated_at: new Date().toISOString(),
    };

    // Cache locally as immediate fallback
    try {
      localStorage.setItem(
        "late_tier_settings",
        JSON.stringify({
          late_base_fee: payload.late_base_fee,
          late_per_minute_fee: payload.late_per_minute_fee,
          late_tier_minor_fee: payload.late_tier_minor_fee,
          late_tier_mid_fee: payload.late_tier_mid_fee,
          late_tier_major_mode: payload.late_tier_major_mode,
          late_tier_major_fee: payload.late_tier_major_fee,
        })
      );
    } catch (e) {}

    // Check if existing settings row exists
    const { data: existing } = await supabase
      .from("settings")
      .select("id")
      .limit(1)
      .maybeSingle();

    let saveError = null;
    if (existing && existing.id) {
      // Use UPDATE to avoid triggering PostgreSQL BEFORE INSERT trigger ("Only one settings row is allowed")
      const { error } = await supabase
        .from("settings")
        .update(payload)
        .eq("id", existing.id);
      if (error) {
        const fallbackPayload = {
          morning_start: payload.morning_start,
          morning_end: payload.morning_end,
          afternoon_start: payload.afternoon_start,
          afternoon_end: payload.afternoon_end,
          morning_grace_minutes: payload.morning_grace_minutes,
          afternoon_grace_minutes: payload.afternoon_grace_minutes,
          late_count_limit: payload.late_count_limit,
          payroll_period_days: payload.payroll_period_days,
          updated_at: payload.updated_at,
        };
        const { error: fbErr } = await supabase
          .from("settings")
          .update(fallbackPayload)
          .eq("id", existing.id);
        saveError = fbErr;
      }
    } else {
      // Only INSERT if table is currently empty
      const { error } = await supabase
        .from("settings")
        .insert({ id: settingId || 1, ...payload });
      if (error) {
        const fallbackPayload = {
          id: settingId || 1,
          morning_start: payload.morning_start,
          morning_end: payload.morning_end,
          afternoon_start: payload.afternoon_start,
          afternoon_end: payload.afternoon_end,
          morning_grace_minutes: payload.morning_grace_minutes,
          afternoon_grace_minutes: payload.afternoon_grace_minutes,
          late_count_limit: payload.late_count_limit,
          payroll_period_days: payload.payroll_period_days,
          updated_at: payload.updated_at,
        };
        const { error: fbErr } = await supabase
          .from("settings")
          .insert(fallbackPayload);
        saveError = fbErr;
      }
    }

    if (saveError) {
      showToast(saveError.message || "Failed to save settings", "error");
    } else {
      showToast("Work hours settings saved successfully!", "success");
    }
    setSaving(false);
  };

  return (
    <div className="admin-settings-container w-full mt-0 mb-6 px-4 sm:px-6 py-4 bg-white rounded-[32px] border border-gray-100 text-gray-800 font-sans shadow-none">
      <style>{`
        .admin-settings-container,
        .admin-settings-container * {
          box-shadow: none !important;
        }
        .admin-settings-container button,
        .admin-settings-container button:hover,
        .admin-settings-container button:hover:not(:disabled),
        .admin-settings-container button:focus,
        .admin-settings-container button:active,
        .admin-settings-container div,
        .admin-settings-container input,
        .admin-settings-container input:hover,
        .admin-settings-container input:focus,
        .admin-settings-container input:active {
          transform: none !important;
          outline: none !important;
          box-shadow: none !important;
        }
        .admin-settings-container input:focus {
          border-color: #237227 !important;
          outline: none !important;
          box-shadow: 0 0 0 1px #237227 !important;
        }
        .admin-settings-container .card-box {
          background-color: #f9fafb !important;
          box-shadow: none !important;
          transition: none !important;
        }
        .admin-settings-container .card-box:hover {
          background-color: #f9fafb !important;
          box-shadow: none !important;
          transform: none !important;
        }
      `}</style>

      {/* Header & Tabs */}
      <div className="flex flex-col items-center justify-center mb-10 text-center">
        <h1 className="text-[2.6rem] font-bold text-gray-800 m-0 mb-6">Settings</h1>

        {/* Tab Switcher */}
        <div className="inline-flex items-center p-1.5 bg-gray-100 rounded-2xl border border-gray-200">
          <button
            type="button"
            onClick={() => setActiveTab("work-hours")}
            className={`flex items-center gap-2 px-6 py-2.5 rounded-xl font-semibold text-sm cursor-pointer border-none outline-none focus:outline-none ${
              activeTab === "work-hours"
                ? "bg-[#237227] text-white hover:text-white"
                : "text-gray-600 bg-transparent hover:text-gray-600"
            }`}
          >
            <FiClock className="text-base" />
            Work Hours Settings
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("holidays")}
            className={`flex items-center gap-2 px-6 py-2.5 rounded-xl font-semibold text-sm cursor-pointer border-none outline-none focus:outline-none ${
              activeTab === "holidays"
                ? "bg-[#237227] text-white hover:text-white"
                : "text-gray-600 bg-transparent hover:text-gray-600"
            }`}
          >
            <FiCalendar className="text-base" />
            Manage Holidays
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("notifications")}
            className={`flex items-center gap-2 px-6 py-2.5 rounded-xl font-semibold text-sm cursor-pointer border-none outline-none focus:outline-none ${
              activeTab === "notifications"
                ? "bg-[#237227] text-white hover:text-white"
                : "text-gray-600 bg-transparent hover:text-gray-600"
            }`}
          >
            <FiMail className="text-base" />
            Email Notifications
          </button>
        </div>
      </div>

      {/* Tab 1: Work Hours Settings */}
      {activeTab === "work-hours" && (
        <div>
          {/* Three cards in a row */}
          <div className="grid grid-cols-1 gap-6 mb-8 md:grid-cols-3">
            {/* Morning Shift Card */}
            <div className="flex flex-col p-6 border border-gray-200 card-box bg-gray-50 rounded-3xl sm:p-7">
              <div className="flex items-center gap-3 mb-6">
                <span className="text-[2rem] text-amber-500">
                  <FiSun size={28} aria-label="Morning shift" />
                </span>
                <h2 className="m-0 text-2xl font-semibold text-gray-800">Morning Shift</h2>
              </div>
              <div className="mb-5">
                <label htmlFor="morning_start" className="block mb-2 text-xs font-semibold tracking-wide text-gray-600 uppercase">
                  Start Time
                </label>
                <input
                  type="time"
                  id="morning_start"
                  name="morning_start"
                  value={settings.morning_start}
                  onChange={handleChange}
                  className="w-full px-4 py-3 text-base rounded-2xl border border-gray-300 bg-white text-gray-800 outline-none focus:outline-none focus:ring-0 focus:border-[#237227] box-border cursor-pointer"
                />
              </div>
              <div className="mb-5">
                <label htmlFor="morning_end" className="block mb-2 text-xs font-semibold tracking-wide text-gray-600 uppercase">
                  End Time
                </label>
                <input
                  type="time"
                  id="morning_end"
                  name="morning_end"
                  value={settings.morning_end}
                  onChange={handleChange}
                  disabled
                  className="box-border w-full px-4 py-3 text-base text-gray-500 bg-gray-100 border border-gray-300 outline-none cursor-not-allowed rounded-2xl"
                />
              </div>
              <div className="mb-5">
                <label htmlFor="morning_grace_minutes" className="block mb-2 text-xs font-semibold tracking-wide text-gray-600 uppercase">
                  Grace Period
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    id="morning_grace_minutes"
                    name="morning_grace_minutes"
                    value={settings.morning_grace_minutes}
                    onChange={handleChange}
                    min="0"
                    step="1"
                    className="w-[100px] px-4 py-3 text-base rounded-2xl border border-gray-300 bg-white text-gray-800 outline-none focus:outline-none focus:ring-0 focus:border-[#237227]"
                  />
                  <span className="text-sm font-medium text-gray-500">min</span>
                </div>
                <span className="block text-xs text-gray-500 mt-1.5">
                  Minutes after start considered on-time
                </span>
              </div>
            </div>

            {/* Afternoon Shift Card */}
            <div className="flex flex-col p-6 border border-gray-200 card-box bg-gray-50 rounded-3xl sm:p-7">
              <div className="flex items-center gap-3 mb-6">
                <span className="text-[2rem] text-indigo-500">
                  <FiMoon size={28} aria-label="Afternoon shift" />
                </span>
                <h2 className="m-0 text-2xl font-semibold text-gray-800">Afternoon Shift</h2>
              </div>
              <div className="mb-5">
                <label htmlFor="afternoon_start" className="block mb-2 text-xs font-semibold tracking-wide text-gray-600 uppercase">
                  Start Time
                </label>
                <input
                  type="time"
                  id="afternoon_start"
                  name="afternoon_start"
                  value={settings.afternoon_start}
                  onChange={handleChange}
                  disabled
                  className="box-border w-full px-4 py-3 text-base text-gray-500 bg-gray-100 border border-gray-300 outline-none cursor-not-allowed rounded-2xl"
                />
              </div>
              <div className="mb-5">
                <label htmlFor="afternoon_end" className="block mb-2 text-xs font-semibold tracking-wide text-gray-600 uppercase">
                  End Time
                </label>
                <input
                  type="time"
                  id="afternoon_end"
                  name="afternoon_end"
                  value={settings.afternoon_end}
                  onChange={handleChange}
                  className="w-full px-4 py-3 text-base rounded-2xl border border-gray-300 bg-white text-gray-800 outline-none focus:outline-none focus:ring-0 focus:border-[#237227] box-border cursor-pointer"
                />
              </div>
              <div className="mb-5">
                <label htmlFor="afternoon_grace_minutes" className="block mb-2 text-xs font-semibold tracking-wide text-gray-600 uppercase">
                  Grace Period
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    id="afternoon_grace_minutes"
                    name="afternoon_grace_minutes"
                    value={settings.afternoon_grace_minutes}
                    onChange={handleChange}
                    min="0"
                    step="1"
                    className="w-[100px] px-4 py-3 text-base rounded-2xl border border-gray-300 bg-white text-gray-800 outline-none focus:outline-none focus:ring-0 focus:border-[#237227]"
                  />
                  <span className="text-sm font-medium text-gray-500">min</span>
                </div>
                <span className="block text-xs text-gray-500 mt-1.5">
                  Minutes after start considered on-time
                </span>
              </div>
            </div>

            {/* Late Count Limit & Payroll Length Card */}
            <div className="flex flex-col p-6 border border-gray-200 card-box bg-gray-50 rounded-3xl sm:p-7">
              <div className="flex items-center gap-3 mb-6">
                <span className="text-[2rem] text-amber-600">
                  <FiAlertTriangle size={24} aria-label="Warning" />
                </span>
                <h2 className="m-0 text-2xl font-semibold text-gray-800">Late Count Limit</h2>
              </div>
              <div className="mb-5">
                <label htmlFor="late_count_limit" className="block mb-2 text-xs font-semibold tracking-wide text-gray-600 uppercase">
                  Limit
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    id="late_count_limit"
                    name="late_count_limit"
                    value={settings.late_count_limit}
                    onChange={handleChange}
                    min="1" 
                    step="1"
                    className="w-[100px] px-4 py-3 text-base rounded-2xl border border-gray-300 bg-white text-gray-800 outline-none focus:outline-none focus:ring-0 focus:border-[#237227]"
                  />
                  <span className="text-sm font-medium text-gray-500">occurrences</span>
                </div>
                <span className="block text-xs text-gray-500 mt-1.5">Late occurrences before deduction</span>
              </div>

              <div className="flex items-center gap-3 pt-4 mt-2 mb-4 border-t border-gray-200">
                <span className="text-[1.8rem] text-emerald-700">
                  <FiCalendar size={24} aria-label="Payroll calendar" />
                </span>
                <h2 className="m-0 text-xl font-semibold text-gray-800">Payroll Period Length</h2>
              </div>
              <div className="mb-5">
                <label htmlFor="payroll_period_days" className="block mb-2 text-xs font-semibold tracking-wide text-gray-600 uppercase">
                  Days per Payroll Period
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    id="payroll_period_days"
                    name="payroll_period_days"
                    value={settings.payroll_period_days}
                    onChange={handleChange}
                    min="1"
                    max="31"
                    step="1"
                    className="w-[100px] px-4 py-3 text-base rounded-2xl border border-gray-300 bg-white text-gray-800 outline-none focus:outline-none focus:ring-0 focus:border-[#237227]"
                  />
                  <span className="text-sm font-medium text-gray-500">days</span>
                </div>
                <span className="block text-xs text-gray-500 mt-1.5">
                  Number of days in each payroll period (default: 15)
                </span>
              </div>
            </div>
          </div>

          {/* Late Deduction Tier Rules Card */}
          <div className="p-6 mb-8 bg-white border shadow-sm rounded-3xl sm:p-7 border-[#237227]/20">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-4 mb-6 border-b border-gray-100">
              <div className="flex items-center gap-3">
                <span className="p-2.5 bg-[#237227]/10 text-[#237227] rounded-2xl">
                  <FiDollarSign size={24} aria-label="Late Tiers" />
                </span>
                <div>
                  <h2 className="m-0 text-xl font-bold text-gray-800">Late Deduction Tier Rules</h2>
                  <p className="text-xs text-gray-500 m-0 mt-0.5">
                    Per-minute progressive late penalty: Base Penalty + (Minutes Late × Per-Minute Increment)
                  </p>
                </div>
              </div>
              <span className="px-3 py-1 text-xs font-semibold rounded-full bg-[#237227] text-white">
                ₱{Number(settings.late_base_fee ?? 40)} Base + ₱{Number(settings.late_per_minute_fee ?? 1)}/min
              </span>
            </div>

            <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
              {/* Base Late Penalty */}
              <div className="flex flex-col justify-between p-5 border border-gray-200 bg-gray-50 rounded-2xl">
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs font-bold uppercase tracking-wider text-[#237227] bg-[#237227]/10 px-2 py-0.5 rounded">
                      Step 1 · Base Penalty
                    </span>
                    <span className="text-xs font-semibold text-gray-500">Fixed Starting Fee</span>
                  </div>
                  <h3 className="mb-1 text-base font-semibold text-gray-800">Base Late Deduction</h3>
                  <p className="mb-4 text-xs text-gray-500">
                    Fixed base amount charged immediately as soon as an employee is late (default: ₱40).
                  </p>
                </div>
                <div>
                  <label htmlFor="late_base_fee" className="block text-xs font-semibold text-gray-600 mb-1.5 uppercase tracking-wide">
                    Base Penalty (₱)
                  </label>
                  <div className="flex items-center gap-2">
                    <span className="text-base font-semibold text-gray-500">₱</span>
                    <input
                      type="number"
                      id="late_base_fee"
                      name="late_base_fee"
                      value={settings.late_base_fee}
                      onChange={handleChange}
                      min="0"
                      step="1"
                      className="w-full px-4 py-2.5 text-base rounded-xl border border-gray-300 bg-white text-gray-800 outline-none focus:outline-none focus:ring-0 focus:border-[#237227]"
                    />
                  </div>
                </div>
              </div>

              {/* Per-Minute Increment */}
              <div className="flex flex-col justify-between p-5 border border-gray-200 bg-gray-50 rounded-2xl">
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs font-bold uppercase tracking-wider text-amber-700 bg-amber-50 px-2 py-0.5 rounded">
                      Step 2 · Per-Minute Rate
                    </span>
                    <span className="text-xs font-semibold text-gray-500">+ Per Minute Late</span>
                  </div>
                  <h3 className="mb-1 text-base font-semibold text-gray-800">Per-Minute Increment</h3>
                  <p className="mb-4 text-xs text-gray-500">
                    Additional amount added for every minute past scheduled time (default: ₱1/min).
                  </p>
                </div>
                <div>
                  <label htmlFor="late_per_minute_fee" className="block text-xs font-semibold text-gray-600 mb-1.5 uppercase tracking-wide">
                    Per-Minute Fee (₱ / min)
                  </label>
                  <div className="flex items-center gap-2">
                    <span className="text-base font-semibold text-gray-500">₱</span>
                    <input
                      type="number"
                      id="late_per_minute_fee"
                      name="late_per_minute_fee"
                      value={settings.late_per_minute_fee}
                      onChange={handleChange}
                      min="0"
                      step="0.5"
                      className="w-full px-4 py-2.5 text-base rounded-xl border border-gray-300 bg-white text-gray-800 outline-none focus:outline-none focus:ring-0 focus:border-[#237227]"
                    />
                  </div>
                </div>
              </div>

              {/* Live Formula Preview */}
              <div className="flex flex-col justify-between p-5 border border-[#237227]/25 bg-[#237227]/[0.05] rounded-2xl">
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs font-bold uppercase tracking-wider text-white bg-[#237227] px-2.5 py-0.5 rounded">
                      Live Preview
                    </span>
                    <span className="text-xs font-semibold text-[#237227]">
                      Start: {settings.morning_start || "08:00"}
                    </span>
                  </div>
                  <h3 className="mb-1 text-base font-semibold text-gray-800">Sample Late Deductions</h3>
                  <p className="mb-3 text-xs text-gray-500">
                    Formula: ₱{Number(settings.late_base_fee || 0)} + (Mins Late × ₱{Number(settings.late_per_minute_fee || 0)})
                  </p>
                </div>
                <div className="space-y-1.5 text-xs">
                  {[1, 2, 5, 15, 30].map((sampleMins) => {
                    const base = Number(settings.late_base_fee || 0);
                    const perMin = Number(settings.late_per_minute_fee || 0);
                    const total = base + sampleMins * perMin;
                    const [startH, startM] = String(settings.morning_start || "08:00")
                      .split(":")
                      .map((n) => Number(n || 0));
                    const totalStartMins = startH * 60 + startM + sampleMins;
                    const h24 = Math.floor(totalStartMins / 60) % 24;
                    const m = totalStartMins % 60;
                    const ampm = h24 >= 12 ? "PM" : "AM";
                    const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
                    const timeLabel = `${h12}:${String(m).padStart(2, "0")} ${ampm}`;
                    return (
                      <div
                        key={sampleMins}
                        className="flex items-center justify-between px-3 py-1.5 bg-white rounded-lg border border-[#237227]/20"
                      >
                        <span className="font-medium text-gray-700">
                          {timeLabel} <span className="text-gray-400">({sampleMins}m late)</span>
                        </span>
                        <span className="font-bold text-[#237227]">
                          ₱{total.toFixed(2).replace(/\.00$/, "")}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>

          {/* Action Buttons */}
          <div className="flex flex-wrap items-center justify-center gap-4 mt-8">
            <button
              onClick={handleSave}
              disabled={saving}
              className="px-10 py-3.5 text-base font-semibold rounded-lg border-none cursor-pointer bg-[#237227] text-white inline-flex items-center justify-center min-w-[200px] disabled:opacity-70 disabled:cursor-not-allowed outline-none focus:outline-none"
            >
              {saving ? "Saving..." : "Save Settings"}
            </button>
          </div>
        </div>
      )}

      {/* Tab 2: Manage Holidays */}
      {activeTab === "holidays" && (
        <div>
          <HolidayManagerGlobal initialMonth={initialHolidayMonth} />
        </div>
      )}

      {/* Tab 3: Email Notifications */}
      {activeTab === "notifications" && (
        <div>
          <EmailNotificationSettings />
        </div>
      )}
    </div>
  );
}
