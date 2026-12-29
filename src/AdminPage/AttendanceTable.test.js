import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import AttendanceTable from "./AttendanceTable";
import { supabase } from "../mysqlClient";
import {
  fetchAttendanceRecordsPage,
  fetchAttendanceRecordsExport,
} from "../utils/attendanceApi";

jest.mock("../LoadingContext", () => ({
  useLoading: () => ({ setLoading: jest.fn() }),
}));

jest.mock("sweetalert2", () => ({
  fire: jest.fn(),
}));

jest.mock("xlsx", () => ({
  utils: {
    json_to_sheet: jest.fn(() => ({ "!ref": "A1:G2" })),
    book_new: jest.fn(() => ({})),
    book_append_sheet: jest.fn(),
  },
  writeFile: jest.fn(),
}));

jest.mock("../utils/dahuaApi", () => ({
  syncDahuaAttendance: jest.fn(),
  deleteDahuaAttendance: jest.fn(),
}));

jest.mock("../utils/attendanceApi", () => ({
  fetchAttendanceRecordsPage: jest.fn(),
  fetchAttendanceRecordsExport: jest.fn(),
}));

jest.mock("../mysqlClient", () => ({
  supabase: {
    from: jest.fn(),
  },
}));

describe("AttendanceTable server-side lazy pagination", () => {
  beforeEach(() => {
    jest.clearAllMocks();

    supabase.from.mockImplementation((table) => {
      if (table === "persons") {
        return {
          select: () =>
            Promise.resolve({
              data: [
                { id: "1", name: "Alice Reyes", department: "IT-STAFF", registration_photo: null },
                { id: "2", name: "Bob Santos", department: "SALES", registration_photo: null },
              ],
              error: null,
            }),
        };
      }
      if (table === "settings") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () =>
                Promise.resolve({
                  data: {
                    id: 1,
                    morning_start: "08:00:00",
                    morning_end: "11:59:00",
                    afternoon_start: "13:00:00",
                    afternoon_end: "17:00:00",
                    morning_grace_minutes: 15,
                    afternoon_grace_minutes: 0,
                  },
                  error: null,
                }),
            }),
          }),
        };
      }
      if (table === "department_rates") {
        return {
          select: () => Promise.resolve({ data: [], error: null }),
        };
      }
      throw new Error(`Unexpected direct supabase.from("${table}") query during initial load`);
    });
  });

  test("loads only page 1 (10 records) initially and fetches page 2 on pagination click", async () => {
    const page1Rows = Array.from({ length: 10 }, (_, idx) => ({
      id: idx + 1,
      person_id: "1",
      name: "Alice Reyes",
      department: "IT-STAFF",
      event: "time-in",
      method: "face",
      device_time: `2026-12-10 08:0${idx}:00`,
      status: "on-time",
      archived: 0,
      photo: null,
    }));

    const page2Rows = [
      {
        id: 11,
        person_id: "2",
        name: "Bob Santos",
        department: "SALES",
        event: "time-in",
        method: "face",
        device_time: "2026-12-09 08:05:00",
        status: "on-time",
        archived: 0,
        photo: null,
      },
    ];

    fetchAttendanceRecordsPage
      .mockResolvedValueOnce({
        data: page1Rows,
        total: 11,
        page: 1,
        pageSize: 10,
        totalPages: 2,
      })
      .mockResolvedValueOnce({
        data: page2Rows,
        total: 11,
        page: 2,
        pageSize: 10,
        totalPages: 2,
      });

    const now = new Date();
    const expectedToday = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

    render(<AttendanceTable />);

    await waitFor(() => {
      expect(fetchAttendanceRecordsPage).toHaveBeenCalledWith(
        expect.objectContaining({
          page: 1,
          pageSize: 10,
          archived: false,
          date: expectedToday,
        }),
        expect.any(Object)
      );
    });

    // Confirm no full-table supabase.from("attendance") read occurred
    expect(supabase.from).not.toHaveBeenCalledWith("attendance");
    expect(await screen.findByText("11 records")).toBeInTheDocument();
    expect(screen.getAllByText("Alice Reyes").length).toBe(10);

    // Click page 2
    fireEvent.click(screen.getByRole("button", { name: "2" }));

    await waitFor(() => {
      expect(fetchAttendanceRecordsPage).toHaveBeenCalledWith(
        expect.objectContaining({ page: 2, pageSize: 10 }),
        expect.any(Object)
      );
    });

    expect(await screen.findByText("Bob Santos")).toBeInTheDocument();
  });

  test("Export Excel calls fetchAttendanceRecordsExport on demand", async () => {
    fetchAttendanceRecordsPage.mockResolvedValue({
      data: [
        {
          id: 1,
          person_id: "1",
          name: "Alice Reyes",
          department: "IT-STAFF",
          event: "time-in",
          method: "face",
          device_time: "2026-12-10 08:00:00",
          status: "on-time",
          archived: 0,
          photo: null,
        },
      ],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });

    fetchAttendanceRecordsExport.mockResolvedValue({
      data: [
        {
          id: 1,
          person_id: "1",
          name: "Alice Reyes",
          department: "IT-STAFF",
          event: "time-in",
          method: "face",
          device_time: "2026-12-10 08:00:00",
          status: "on-time",
          archived: 0,
        },
      ],
    });

    render(<AttendanceTable />);
    await screen.findByText("Alice Reyes");

    fireEvent.click(screen.getByRole("button", { name: /Export Excel/i }));

    await waitFor(() => {
      expect(fetchAttendanceRecordsExport).toHaveBeenCalledTimes(1);
    });
  });

  test("Show All Records button clears today's date filter and toggles to Show Today", async () => {
    const now = new Date();
    const expectedToday = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

    fetchAttendanceRecordsPage.mockResolvedValue({
      data: [],
      total: 0,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });

    render(<AttendanceTable />);

    await waitFor(() => {
      expect(fetchAttendanceRecordsPage).toHaveBeenCalledWith(
        expect.objectContaining({ date: expectedToday, page: 1, pageSize: 10 }),
        expect.any(Object)
      );
    });

    fireEvent.click(screen.getByRole("button", { name: /Show All Records/i }));

    await waitFor(() => {
      expect(fetchAttendanceRecordsPage).toHaveBeenCalledWith(
        expect.objectContaining({ date: "", page: 1, pageSize: 10 }),
        expect.any(Object)
      );
    });

    fireEvent.click(screen.getByRole("button", { name: /Show Today/i }));

    await waitFor(() => {
      expect(fetchAttendanceRecordsPage).toHaveBeenLastCalledWith(
        expect.objectContaining({ date: expectedToday, page: 1, pageSize: 10 }),
        expect.any(Object)
      );
    });
  });

  test("Edit Time sets manually_edited = 1 without changing attendance method (e.g. face remains face)", async () => {
    const Swal = require("sweetalert2");
    Swal.fire.mockResolvedValueOnce({
      value: { date: "2026-12-29", time: "08:00:00", event: "time-in" },
    });

    const updateEqMock = jest.fn().mockResolvedValue({ error: null });
    const updateMock = jest.fn(() => ({ eq: updateEqMock }));

    const baseImpl = supabase.from.getMockImplementation();
    supabase.from.mockImplementation((table) => {
      if (table === "attendance") {
        return { update: updateMock };
      }
      return baseImpl(table);
    });

    fetchAttendanceRecordsPage.mockResolvedValue({
      data: [
        {
          id: 42,
          person_id: "1",
          name: "Alice Reyes",
          department: "IT-STAFF",
          event: "time-in",
          method: "face",
          device_time: "2026-12-29 08:15:00",
          status: "late",
          archived: 0,
          photo: null,
        },
      ],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });

    render(<AttendanceTable />);
    await screen.findByText("Alice Reyes");

    fireEvent.click(screen.getByRole("button", { name: /Edit Time/i }));

    await waitFor(() => {
      expect(updateMock).toHaveBeenCalledWith(
        expect.objectContaining({
          device_time: "2026-12-29 08:00:00",
          event: "time-in",
          manually_edited: 1,
        })
      );
    });

    // Confirm method is NOT overwritten (stays "face")
    const updatePayload = updateMock.mock.calls[0][0];
    expect(updatePayload).not.toHaveProperty("method");
    expect(updateEqMock).toHaveBeenCalledWith("id", 42);
  });
});
