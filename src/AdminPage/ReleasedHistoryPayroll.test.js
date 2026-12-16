import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import ReleasedHistoryPayroll from "./ReleasedHistoryPayroll";
import {
  fetchReleasedHistoryPage,
  fetchReleasedHistoryDetail,
} from "../utils/adminLazyApi";
import {
  parseCutoffPeriod,
  filterAttendanceToPeriod,
  saveActiveCutoffPeriod,
  ACTIVE_CUTOFF_PERIOD_STORAGE_KEY,
} from "../utils/cutoffPeriod";

jest.mock("sweetalert2", () => ({
  fire: jest.fn(),
}));

jest.mock("xlsx", () => ({
  utils: {
    json_to_sheet: jest.fn(() => ({})),
    book_new: jest.fn(() => ({})),
    book_append_sheet: jest.fn(),
  },
  writeFile: jest.fn(),
}));

import { generatePayslipPdf } from "./PayslipModals/generatePayslipPdf";

jest.mock("./PayslipModals/generatePayslipPdf", () => ({
  generatePayslipPdf: jest.fn(),
  isChunkLoadError: jest.fn(() => false),
}));

jest.mock("../utils/adminLazyApi", () => ({
  fetchReleasedHistoryPage: jest.fn(),
  fetchReleasedHistoryDetail: jest.fn(),
}));

import { supabase } from "../mysqlClient";

jest.mock("../mysqlClient", () => ({
  supabase: {
    from: jest.fn(),
  },
}));

describe("cutoffPeriod helpers", () => {
  test("parseCutoffPeriod parses YYYY-MM-DD_to_YYYY-MM-DD into local dates without timezone shift", () => {
    const bounds = parseCutoffPeriod("2026-11-27_to_2026-12-11");
    expect(bounds).not.toBeNull();
    expect(bounds.startStr).toBe("2026-11-27");
    expect(bounds.endStr).toBe("2026-12-11");
    expect(bounds.startDate.getFullYear()).toBe(2026);
    expect(bounds.startDate.getMonth()).toBe(10); // November
    expect(bounds.startDate.getDate()).toBe(27);
    expect(bounds.endDate.getMonth()).toBe(11); // December
    expect(bounds.endDate.getDate()).toBe(11);
  });

  test("filterAttendanceToPeriod excludes adjacent cutoff records and preserves overnight checkouts inside cutoff", () => {
    const rows = [
      { id: 1, device_time: "2026-11-26 19:00:00", attendance_work_date: "2026-11-26", ot_status: "approved" },
      { id: 2, device_time: "2026-11-27 08:00:00", attendance_work_date: "2026-11-27", ot_status: "pending" },
      { id: 3, device_time: "2026-12-09 01:00:00", attendance_work_date: "2026-12-08", ot_status: "approved" },
      { id: 4, device_time: "2026-12-12 01:00:00", attendance_work_date: null, ot_status: "approved" },
      { id: 5, device_time: "2026-12-12 08:00:00", attendance_work_date: "2026-12-12", ot_status: "approved" },
    ];
    const scoped = filterAttendanceToPeriod(rows, "2026-11-27_to_2026-12-11");
    expect(scoped.map((r) => r.id)).toEqual([2, 3, 4]);
  });
});

describe("ReleasedHistoryPayroll cutoff scoping", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    const makeChain = (resolvedData = []) => {
      const chain = {
        select: jest.fn(() => chain),
        eq: jest.fn(() => chain),
        gte: jest.fn(() => chain),
        lte: jest.fn(() => chain),
        order: jest.fn(() => Promise.resolve({ data: resolvedData, error: null })),
        single: jest.fn(() => Promise.resolve({ data: null, error: null })),
        then: (resolve) => resolve({ data: resolvedData, error: null }),
      };
      return chain;
    };
    supabase.from.mockImplementation((table) => {
      if (table === "holidays") {
        return makeChain([
          {
            id: 6,
            department: null,
            date: "2026-11-30",
            type: "regular",
            description: "Bonifacio Day",
          },
        ]);
      }
      if (table === "department_rates") {
        return {
          select: jest.fn(() => ({
            eq: jest.fn(() => ({
              single: jest.fn(() =>
                Promise.resolve({
                  data: {
                    department: "IT-STAFF",
                    regular_holiday_rate: 100,
                    special_holiday_rate: 30,
                  },
                  error: null,
                })
              ),
            })),
          })),
        };
      }
      return makeChain([]);
    });
  });

  test("follows saved active cutoff period and prevents ±14d OT and late records outside the cutoff from leaking into the released payslip modal", async () => {
    saveActiveCutoffPeriod("2026-11-27", "2026-12-11");

    const releasedRow = {
      id: "hist-1",
      payroll_period_id: "pp-1",
      person_id: "1",
      person_name: "Paul Bert",
      department: "IT-STAFF",
      period: "2026-11-27_to_2026-12-11",
      days_present: 2,
      daily_rate: 400,
      late_penalty: 50,
      late_count: 0,
      gross: 1300, // 2*400 basic (800) + 2h OT on Dec 9 (100) + Nov 30 Bonifacio Day holiday (400)
      total_late_deduction: 0,
      total_deductions: 0,
      net: 1300,
      released: 1,
      action: "Period Released",
      released_by: "admin@test.local",
      released_at: "2026-12-15 09:00:05",
    };

    fetchReleasedHistoryPage.mockResolvedValue({
      data: [releasedRow],
      total: 1,
      totalNet: 1300,
      page: 1,
      pageSize: 10,
      totalPages: 1,
      departments: ["IT-STAFF"],
      periods: ["2026-12-01_to_2026-12-15", "2026-11-27_to_2026-12-11"],
    });

    // Backend returns ±14 days attendance (including approved OT & lates OUTSIDE Nov 27 - Dec 11)
    fetchReleasedHistoryDetail.mockResolvedValue({
      record: releasedRow,
      person: {
        id: "1",
        name: "Paul Bert",
        department: "IT-STAFF",
        daily_rate: 400,
        late_penalty: 50,
        sss: null,
        pag_ibig: null,
        philhealth: null,
        cash_advance: 0,
      },
      settings: {
        morning_start: "08:00:00",
        afternoon_end: "17:00:00",
        morning_grace_minutes: 0,
        afternoon_grace_minutes: 30,
        late_base_fee: 40,
        late_per_minute_fee: 1,
      },
      departmentRates: [
        {
          department: "IT-STAFF",
          daily_rate: 400,
          ot_rate: 0,
          regular_holiday_rate: 100,
          special_holiday_rate: 30,
        },
      ],
      attendance: [
        // OUTSIDE CUTOFF (previous cutoff Nov 20): 3h approved OT + 25m late — MUST NOT LEAK
        { id: 100, person_id: "1", event: "time-in", device_time: "2026-11-20 08:25:00", attendance_work_date: "2026-11-20", ot_status: "approved" },
        { id: 101, person_id: "1", event: "time-out", device_time: "2026-11-20 20:00:00", attendance_work_date: "2026-11-20", ot_status: "approved" },
        // INSIDE CUTOFF (Nov 27): normal day (also makes Nov 30 Bonifacio Day eligible)
        { id: 102, person_id: "1", event: "time-in", device_time: "2026-11-27 08:00:00", attendance_work_date: "2026-11-27", ot_status: "pending" },
        { id: 103, person_id: "1", event: "time-out", device_time: "2026-11-27 17:00:00", attendance_work_date: "2026-11-27", ot_status: "pending" },
        // INSIDE CUTOFF (Dec 1): 2h approved OT = 100.00 (400 / 8 * 2)
        { id: 104, person_id: "1", event: "time-in", device_time: "2026-12-01 08:00:00", attendance_work_date: "2026-12-01", ot_status: "approved" },
        { id: 105, person_id: "1", event: "time-out", device_time: "2026-12-01 19:00:00", attendance_work_date: "2026-12-01", ot_status: "approved" },
        // OUTSIDE CUTOFF (next cutoff Dec 14): 4h approved OT + 30m late — MUST NOT LEAK
        { id: 106, person_id: "1", event: "time-in", device_time: "2026-12-14 08:30:00", attendance_work_date: "2026-12-14", ot_status: "approved" },
        { id: 107, person_id: "1", event: "time-out", device_time: "2026-12-14 21:00:00", attendance_work_date: "2026-12-14", ot_status: "approved" },
      ],
    });

    render(<ReleasedHistoryPayroll />);

    // Auto-selects the saved active cutoff period 2026-11-27_to_2026-12-11
    await waitFor(() => {
      expect(fetchReleasedHistoryPage).toHaveBeenCalledWith(
        expect.objectContaining({ period: "2026-11-27_to_2026-12-11" }),
        expect.anything()
      );
    });
    expect(localStorage.getItem(ACTIVE_CUTOFF_PERIOD_STORAGE_KEY)).toContain("2026-11-27_to_2026-12-11");

    // Open payslip modal
    const viewBtn = await screen.findByRole("button", { name: "View" });
    fireEvent.click(viewBtn);

    // Wait for PayslipModal to render with holiday pay loaded
    await waitFor(() => {
      expect(screen.getByText(/Payslip Released/i)).toBeInTheDocument();
      expect(screen.getAllByText(/Bonifacio Day/i).length).toBeGreaterThan(0);
    });

    // Only the 2h OT inside Nov 27 - Dec 11 (₱100.00) should be counted — NOT Nov 20 (+₱150) or Dec 14 (+₱200)
    expect(screen.getByText("₱100.00")).toBeInTheDocument();
    // Gross = 800 basic + 100 OT + 400 Bonifacio Day holiday = ₱1,300.00 (NOT ₱1,650.00!)
    expect(screen.getByText("Net Pay: ₱1,300.00")).toBeInTheDocument();
    // Late records from Nov 20 and Dec 14 must NOT appear in All Late Records
    expect(screen.getByText(/No late records for this period/i)).toBeInTheDocument();
    expect(screen.queryByText("2026-11-20")).not.toBeInTheDocument();
    expect(screen.queryByText("2026-12-14")).not.toBeInTheDocument();
  });

  test("locks finalized released Gross, Total Deductions, and Net Pay in modal and PDF even after profile or rule changes", async () => {
    const releasedRow = {
      id: "hist-dexter",
      payroll_period_id: "pp-dexter",
      person_id: "5",
      person_name: "Dexter",
      department: "IT-TECHNICAL",
      period: "2026-11-12_to_2026-11-26",
      days_present: 2,
      daily_rate: 500,
      late_penalty: 50,
      late_count: 1,
      gross: 1050, // e.g. included historical 50.00 OT adjustment at release time
      total_late_deduction: 50,
      total_deductions: 337.5, // 50 late + 287.50 SSS deducted at release time
      net: 712.5,
      released: 1,
      action: "Period Released",
      released_by: "admin@test.local",
      released_at: "2026-12-02 08:09:39",
    };

    fetchReleasedHistoryPage.mockResolvedValue({
      data: [releasedRow],
      total: 1,
      totalNet: 712.5,
      page: 1,
      pageSize: 10,
      totalPages: 1,
      departments: ["IT-TECHNICAL"],
      periods: ["2026-11-12_to_2026-11-26"],
    });

    // Person's SSS was later cleared (sss: null) and attendance shows 0 approved OT under current rules
    fetchReleasedHistoryDetail.mockResolvedValue({
      record: releasedRow,
      person: {
        id: "5",
        name: "Dexter",
        department: "IT-TECHNICAL",
        daily_rate: 500,
        late_penalty: 50,
        sss: null,
        pag_ibig: null,
        philhealth: null,
        cash_advance: 0,
      },
      settings: {
        morning_start: "08:00:00",
        afternoon_end: "17:00:00",
        morning_grace_minutes: 0,
        afternoon_grace_minutes: 30,
        late_base_fee: 40,
        late_per_minute_fee: 1,
      },
      departmentRates: [
        { department: "IT-TECHNICAL", daily_rate: 500, sss: 287.5, pag_ibig: 100, philhealth: 0 },
      ],
      attendance: [
        { id: 201, person_id: "5", event: "time-in", device_time: "2026-11-12 08:10:00", attendance_work_date: "2026-11-12", ot_status: "pending" },
        { id: 202, person_id: "5", event: "time-out", device_time: "2026-11-12 17:00:00", attendance_work_date: "2026-11-12", ot_status: "pending" },
        { id: 203, person_id: "5", event: "time-in", device_time: "2026-11-13 08:00:00", attendance_work_date: "2026-11-13", ot_status: "pending" },
        { id: 204, person_id: "5", event: "time-out", device_time: "2026-11-13 17:00:00", attendance_work_date: "2026-11-13", ot_status: "pending" },
      ],
    });

    render(<ReleasedHistoryPayroll />);
    const viewBtn = await screen.findByRole("button", { name: "View" });
    fireEvent.click(viewBtn);

    await waitFor(() => {
      expect(screen.getByText(/Payslip Released/i)).toBeInTheDocument();
    });

    // Modal must keep the finalized released totals (Gross ₱1,050.00, Deductions ₱337.50, Net ₱712.50)
    expect(screen.getByText("₱1,050.00")).toBeInTheDocument();
    expect(screen.getByText("₱337.50")).toBeInTheDocument();
    expect(screen.getByText("Net Pay: ₱712.50")).toBeInTheDocument();
    expect(screen.getByText(/Released Snapshot Adjustment \(locked earnings at release\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Released Snapshot Adjustment \(locked deductions at release\)/i)).toBeInTheDocument();

    // Clicking PDF must pass the locked released Gross, Total Deductions, and Net to generatePayslipPdf
    fireEvent.click(screen.getByRole("button", { name: /PDF/i }));
    await waitFor(() => {
      expect(generatePayslipPdf).toHaveBeenCalledWith(
        expect.objectContaining({
          gross: 1050,
          totalDeductions: 337.5,
          net: 712.5,
        })
      );
    });
  });
});
