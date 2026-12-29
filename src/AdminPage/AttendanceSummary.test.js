import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import AttendanceSummary from "./AttendanceSummary";
import * as XLSX from "xlsx";
import {
  fetchAttendanceSummary,
  fetchAttendanceSummaryBreakdown,
} from "../utils/attendanceApi";

jest.mock("../LoadingContext", () => ({
  useLoading: () => ({ setLoading: jest.fn() }),
}));

jest.mock("xlsx", () => ({
  utils: {
    json_to_sheet: jest.fn(() => ({ "!ref": "A1:P3" })),
    book_new: jest.fn(() => ({})),
    book_append_sheet: jest.fn(),
  },
  writeFile: jest.fn(),
}));

jest.mock("../utils/attendanceApi", () => ({
  fetchAttendanceSummary: jest.fn(),
  fetchAttendanceSummaryBreakdown: jest.fn(),
}));

const sampleMonthlyResponse = {
  period: {
    mode: "monthly",
    year: 2026,
    month: 12,
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    label: "December 2026",
  },
  departments: ["IT-STAFF", "HR ADMIN"],
  availableYears: [2026, 2025],
  rows: [
    {
      personId: "1",
      name: "Aquino, Carlo",
      department: "IT-STAFF",
      presentDays: 12,
      confirmedAbsences: 0,
      paidLeaveDays: 0,
      unpaidLeaveDays: 0,
      scheduledWorkdays: 12,
      daysOffCount: 5,
      holidaysCount: 0,
      regularMinutes: 5760, // 96h 00m
      lateMinutes: 0,
      lateCount: 0,
      earlyOutMinutes: 0,
      earlyOutCount: 0,
      approvedOtMinutes: 120, // 2h 00m
      pendingOtMinutes: 0,
      payableOtMinutes: 120,
      workedMinutes: 5880, // 98h 00m
    },
    {
      personId: "2",
      name: "Bautista, Ana",
      department: "HR ADMIN",
      presentDays: 10,
      confirmedAbsences: 1,
      paidLeaveDays: 2,
      unpaidLeaveDays: 0,
      scheduledWorkdays: 12,
      daysOffCount: 5,
      holidaysCount: 0,
      regularMinutes: 4800, // 80h 00m
      lateMinutes: 15, // 00:15
      lateCount: 1,
      earlyOutMinutes: 30, // 00:30
      earlyOutCount: 1,
      approvedOtMinutes: 0,
      pendingOtMinutes: 0,
      payableOtMinutes: 0,
      workedMinutes: 4800, // 80h 00m
    },
  ],
  totals: {
    employeeCount: 2,
    presentDays: 22,
    confirmedAbsences: 1,
    paidLeaveDays: 2,
    unpaidLeaveDays: 0,
    scheduledWorkdays: 24,
    daysOffCount: 10,
    holidaysCount: 0,
    regularMinutes: 10560, // 176h 00m
    lateMinutes: 15,
    lateCount: 1,
    earlyOutMinutes: 30,
    earlyOutCount: 1,
    approvedOtMinutes: 120,
    pendingOtMinutes: 0,
    payableOtMinutes: 120,
    workedMinutes: 10680, // 178h 00m
  },
};

describe("AttendanceSummary page", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    fetchAttendanceSummary.mockResolvedValue(sampleMonthlyResponse);
  });

  test("renders Monthly Summary employee totals and grand TOTAL footer row", async () => {
    render(<AttendanceSummary />);

    expect(await screen.findByText("Aquino, Carlo")).toBeInTheDocument();
    expect(screen.getByText("Bautista, Ana")).toBeInTheDocument();
    expect(screen.getByText("December 2026 · Employee Totals")).toBeInTheDocument();
    expect(screen.getByText("96h 00m")).toBeInTheDocument();
    expect(screen.getByText("98h 00m")).toBeInTheDocument();
    expect(screen.getByText("TOTAL (2 employees)")).toBeInTheDocument();
    expect(screen.getByText("178h 00m")).toBeInTheDocument();
  });

  test("switches to Annual Summary tab, hides Month selector, and re-fetches with mode=annual", async () => {
    render(<AttendanceSummary />);
    await screen.findByText("Aquino, Carlo");

    expect(screen.getByLabelText("Month")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Annual Summary" }));

    await waitFor(() => {
      expect(fetchAttendanceSummary).toHaveBeenLastCalledWith(
        expect.objectContaining({ mode: "annual", month: undefined }),
        expect.any(Object)
      );
    });
    expect(screen.queryByLabelText("Month")).not.toBeInTheDocument();
  });

  test("applies Search & Department filters and exports Excel", async () => {
    render(<AttendanceSummary />);
    await screen.findByText("Aquino, Carlo");

    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "Carlo" } });
    fireEvent.change(screen.getByLabelText("Department"), { target: { value: "IT-STAFF" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => {
      expect(fetchAttendanceSummary).toHaveBeenLastCalledWith(
        expect.objectContaining({ search: "Carlo", department: "IT-STAFF" }),
        expect.any(Object)
      );
    });

    fireEvent.click(screen.getByRole("button", { name: /Export/i }));
    fireEvent.click(screen.getByRole("button", { name: /Export Excel/i }));
    expect(XLSX.writeFile).toHaveBeenCalledTimes(1);
  });

  test("opens employee daily Breakdown modal when clicking the calendar icon", async () => {
    fetchAttendanceSummaryBreakdown.mockResolvedValue({
      period: sampleMonthlyResponse.period,
      employee: {
        ...sampleMonthlyResponse.rows[0],
        dailyBreakdown: [
          {
            date: "2026-12-01",
            dayOfWeek: "Tue",
            status: "present",
            timeIn: "08:00 AM",
            timeOut: "07:00 PM",
            dayCredit: 1,
            lateMinutes: 0,
            earlyOutMinutes: 0,
            otMinutes: 120,
            approvedOtMinutes: 120,
            payableOtMinutes: 120,
            otStatus: "approved",
            leaveLabel: null,
            holidayName: null,
          },
        ],
      },
    });

    render(<AttendanceSummary />);
    await screen.findByText("Aquino, Carlo");

    fireEvent.click(screen.getByRole("button", { name: "View breakdown for Aquino, Carlo" }));

    expect(await screen.findByText("Aquino, Carlo — Attendance Breakdown")).toBeInTheDocument();
    expect(screen.getByText("2026-12-01")).toBeInTheDocument();
    expect(screen.getByText("08:00 AM")).toBeInTheDocument();
    expect(screen.getByText("07:00 PM")).toBeInTheDocument();
    expect(fetchAttendanceSummaryBreakdown).toHaveBeenCalledWith(
      expect.objectContaining({ personId: "1", mode: "monthly" })
    );
  });
});
