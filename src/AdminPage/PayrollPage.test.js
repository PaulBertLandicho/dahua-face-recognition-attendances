import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import PayrollPage from "./PayrollPage";
import { supabase } from "../mysqlClient";
import {
  fetchPayrollPeriodData,
  syncPayrollPeriodRows,
} from "../utils/payrollApi";
import { saveActiveCutoffPeriod } from "../utils/cutoffPeriod";

jest.mock("react-router-dom", () => ({
  useNavigate: () => jest.fn(),
}), { virtual: true });

jest.mock("sweetalert2", () => ({
  fire: jest.fn(),
  showLoading: jest.fn(),
  update: jest.fn(),
}));

jest.mock("xlsx", () => ({
  utils: {
    json_to_sheet: jest.fn(() => ({})),
    book_new: jest.fn(() => ({})),
    book_append_sheet: jest.fn(),
  },
  writeFile: jest.fn(),
}));

jest.mock("./PayslipModals/generatePayslipPdf", () => ({
  generateAllPayslipsPdf: jest.fn(),
}));

jest.mock("../utils/payrollApi", () => ({
  fetchPayrollPeriodData: jest.fn(),
  syncPayrollPeriodRows: jest.fn(),
}));

jest.mock("../mysqlClient", () => ({
  supabase: {
    from: jest.fn(),
  },
}));

describe("PayrollPage cutoff-scoped lazy loading", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    supabase.from.mockImplementation((table) => {
      throw new Error(`Unexpected direct supabase.from("${table}") bulk query on mount`);
    });
  });

  test("loads ONLY the active cutoff period on mount, skips no-op DB sync, lazily loads previous period, and uses cache when returning", async () => {
    const decBundle = {
      period: { startDate: "2026-12-01", endDate: "2026-12-15", key: "2026-12-01_to_2026-12-15" },
      attendance: [
        {
          id: 10,
          person_id: "1",
          name: "Alice Reyes",
          event: "time-in",
          method: "face",
          device_time: "2026-12-10 08:00:00",
          status: "on-time",
          ot_status: "pending",
          archived: 0,
        },
        {
          id: 11,
          person_id: "1",
          name: "Alice Reyes",
          event: "time-out",
          method: "face",
          device_time: "2026-12-10 17:00:00",
          status: "on-time",
          ot_status: "pending",
          archived: 0,
        },
      ],
      payrollPeriods: [
        {
          id: "pp-1",
          person_id: "1",
          period: "2026-12-01_to_2026-12-15",
          days_present: 1,
          daily_rate: 500,
          late_penalty: 10,
          late_count: 0,
          gross: 500,
          total_late_deduction: 0,
          total_deductions: 0,
          net: 500,
          released: false,
        },
      ],
      expenses: [],
      meta: {
        persons: [
          {
            id: "1",
            name: "Alice Reyes",
            department: "IT-STAFF",
            daily_rate: 500,
            late_penalty: 10,
            sss: "",
            pag_ibig: "",
            philhealth: "",
            cash_advance: 0,
          },
        ],
        departmentRates: [{ department: "IT-STAFF", daily_rate: 500 }],
        settings: { morning_start: "08:00", afternoon_end: "17:00", morning_grace_minutes: 15 },
        holidays: [],
      },
    };

    const novBundle = {
      period: { startDate: "2026-11-16", endDate: "2026-11-30", key: "2026-11-16_to_2026-11-30" },
      attendance: [
        {
          id: 20,
          person_id: "1",
          name: "Alice Reyes",
          event: "time-in",
          method: "face",
          device_time: "2026-11-20 08:00:00",
          status: "on-time",
          ot_status: "pending",
          archived: 0,
        },
      ],
      payrollPeriods: [
        {
          id: "pp-2",
          person_id: "1",
          period: "2026-11-16_to_2026-11-30",
          days_present: 0.5,
          daily_rate: 500,
          late_penalty: 10,
          late_count: 0,
          gross: 250,
          total_late_deduction: 0,
          total_deductions: 0,
          net: 250,
          released: true,
        },
      ],
      expenses: [],
    };

    fetchPayrollPeriodData.mockImplementation(async ({ startDate, includeMeta }) => {
      if (includeMeta) return decBundle;
      if (startDate === "2026-11-16") return novBundle;
      return decBundle;
    });

    syncPayrollPeriodRows.mockResolvedValue({ payrollPeriods: [], synced: 0 });

    render(<PayrollPage />);

    // Initial load: 1 request with includeMeta: true, Alice rendered, 0 no-op DB sync writes!
    await waitFor(() => {
      expect(screen.getByText("Alice Reyes")).toBeInTheDocument();
    });
    expect(fetchPayrollPeriodData).toHaveBeenCalledTimes(1);
    expect(fetchPayrollPeriodData).toHaveBeenCalledWith(
      { includeMeta: true },
      expect.objectContaining({ signal: expect.anything() })
    );
    expect(syncPayrollPeriodRows).not.toHaveBeenCalled();

    // Navigate to Previous Period (Nov 16 - Nov 30) -> lazily fetches with includeMeta: false
    fireEvent.click(screen.getByTitle("Previous Period"));

    await waitFor(() => {
      expect(fetchPayrollPeriodData).toHaveBeenCalledTimes(2);
    });
    expect(fetchPayrollPeriodData).toHaveBeenLastCalledWith(
      { startDate: "2026-11-16", endDate: "2026-11-30", includeMeta: false },
      expect.objectContaining({ signal: expect.anything() })
    );
    await waitFor(() => {
      expect(
        screen.getByText(/Active Period:\s*November 16, 2026 to November 30, 2026/i)
      ).toBeInTheDocument();
    });

    // Navigate back to Next Period (Dec 1 - Dec 15) -> served from cache with 0 additional fetches!
    fireEvent.click(screen.getByTitle("Next Period"));

    await waitFor(() => {
      expect(
        screen.getByText(/Active Period:\s*December 01, 2026 to December 15, 2026/i)
      ).toBeInTheDocument();
    });
    expect(fetchPayrollPeriodData).toHaveBeenCalledTimes(2);
  });

  test("restores the last applied custom cutoff period on mount instead of resetting to 1-15 / 16-end", async () => {
    saveActiveCutoffPeriod("2026-11-27", "2026-12-11");

    fetchPayrollPeriodData.mockResolvedValue({
      period: {
        startDate: "2026-11-27",
        endDate: "2026-12-11",
        key: "2026-11-27_to_2026-12-11",
      },
      attendance: [],
      payrollPeriods: [],
      expenses: [],
      meta: {
        persons: [],
        departmentRates: [],
        settings: { morning_start: "08:00", afternoon_end: "17:00" },
        holidays: [],
      },
    });
    syncPayrollPeriodRows.mockResolvedValue({ payrollPeriods: [], synced: 0 });

    render(<PayrollPage />);

    await waitFor(() => {
      expect(
        screen.getByText(/Active Period:\s*November 27, 2026 to December 11, 2026/i)
      ).toBeInTheDocument();
    });
    expect(fetchPayrollPeriodData).toHaveBeenCalledWith(
      { startDate: "2026-11-27", endDate: "2026-12-11", includeMeta: true },
      expect.objectContaining({ signal: expect.anything() })
    );
  });
});
