import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import FieldAttendanceTable from "./FieldAttendanceTable";
import { supabase } from "../mysqlClient";
import {
  fetchFieldAttendanceDays,
  fetchFieldAttendanceDayCards,
  fetchFieldAttendancePage,
} from "../utils/attendanceApi";

jest.mock("../LoadingContext", () => ({
  useLoading: () => ({ setLoading: jest.fn() }),
}));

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

jest.mock("../utils/attendanceApi", () => ({
  fetchFieldAttendanceDays: jest.fn(),
  fetchFieldAttendanceDayCards: jest.fn(),
  fetchFieldAttendancePage: jest.fn(),
  fetchFieldAttendanceExport: jest.fn(),
}));

jest.mock("../mysqlClient", () => ({
  supabase: {
    from: jest.fn(),
  },
}));

describe("FieldAttendanceTable server-side lazy loading", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    supabase.from.mockImplementation((table) => {
      if (table === "persons") {
        return {
          select: () =>
            Promise.resolve({
              data: [
                { id: "1", name: "Alice Reyes", department: "IT-STAFF", registration_photo: null },
              ],
              error: null,
            }),
        };
      }
      throw new Error(`Unexpected direct supabase.from("${table}") call`);
    });
  });

  test("Cards view loads only day summaries initially and lazily fetches photos when a day is expanded (cached on re-open)", async () => {
    fetchFieldAttendanceDays.mockResolvedValue({
      days: [
        {
          dateKey: "2026-12-10",
          cardCount: 1,
          recordCount: 1,
          timeInCount: 1,
          timeOutCount: 0,
          uniqueMembers: [{ id: "1", name: "Alice Reyes" }],
        },
      ],
      totalDays: 1,
      totalRecords: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });

    fetchFieldAttendanceDayCards.mockResolvedValue({
      cardsByDate: {
        "2026-12-10": [
          {
            id: 501,
            photo: "data:image/jpeg;base64,LAZY_STORE_PROOF",
            event: "time-in",
            device_time: "2026-12-10 08:15:00",
            point: "",
            method: "field-site",
            members: [
              {
                id: 501,
                person_id: "1",
                name: "Alice Reyes",
                department: "IT-STAFF",
                event: "time-in",
                device_time: "2026-12-10 08:15:00",
              },
            ],
          },
        ],
      },
    });

    render(<FieldAttendanceTable />);

    await waitFor(() => {
      expect(fetchFieldAttendanceDays).toHaveBeenCalledWith(
        expect.objectContaining({ page: 1, pageSize: 10, datePreset: "all" }),
        expect.any(Object)
      );
    });

    // Photos must NOT be fetched until the user expands a day section
    expect(fetchFieldAttendanceDayCards).not.toHaveBeenCalled();
    expect(supabase.from).not.toHaveBeenCalledWith("attendance");

    const dayButton = await screen.findByRole("button", { expanded: false });
    fireEvent.click(dayButton);

    await waitFor(() => {
      expect(fetchFieldAttendanceDayCards).toHaveBeenCalledTimes(1);
      expect(fetchFieldAttendanceDayCards).toHaveBeenCalledWith(
        expect.objectContaining({ dates: ["2026-12-10"] })
      );
    });

    expect(await screen.findByAltText("Store proof")).toHaveAttribute(
      "src",
      "data:image/jpeg;base64,LAZY_STORE_PROOF"
    );

    // Collapse and re-expand -> served from cache without a duplicate network request
    fireEvent.click(dayButton);
    fireEvent.click(dayButton);
    expect(fetchFieldAttendanceDayCards).toHaveBeenCalledTimes(1);
  });

  test("Table view paginates 10 records per page from the server", async () => {
    fetchFieldAttendanceDays.mockResolvedValue({
      days: [],
      totalDays: 0,
      totalRecords: 0,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });

    fetchFieldAttendancePage
      .mockResolvedValueOnce({
        data: [
          {
            id: 1,
            person_id: "1",
            name: "Alice Reyes",
            department: "IT-STAFF",
            event: "time-in",
            method: "field-site",
            point: "",
            device_time: "2026-12-10 08:00:00",
            photo: "data:image/jpeg;base64,ROW_1",
          },
        ],
        total: 12,
        page: 1,
        pageSize: 10,
        totalPages: 2,
      })
      .mockResolvedValueOnce({
        data: [
          {
            id: 11,
            person_id: "1",
            name: "Alice Reyes",
            department: "IT-STAFF",
            event: "time-out",
            method: "field-site",
            point: "",
            device_time: "2026-12-09 17:00:00",
            photo: "data:image/jpeg;base64,ROW_11",
          },
        ],
        total: 12,
        page: 2,
        pageSize: 10,
        totalPages: 2,
      });

    render(<FieldAttendanceTable />);
    await waitFor(() => expect(fetchFieldAttendanceDays).toHaveBeenCalledTimes(1));

    // Switch to Table view
    fireEvent.click(screen.getByRole("button", { name: /Table/i }));

    await waitFor(() => {
      expect(fetchFieldAttendancePage).toHaveBeenCalledWith(
        expect.objectContaining({ page: 1, pageSize: 10 }),
        expect.any(Object)
      );
    });

    expect(await screen.findByText("12 records")).toBeInTheDocument();

    // Navigate to page 2
    fireEvent.click(screen.getByRole("button", { name: "2" }));

    await waitFor(() => {
      expect(fetchFieldAttendancePage).toHaveBeenCalledWith(
        expect.objectContaining({ page: 2, pageSize: 10 }),
        expect.any(Object)
      );
    });
  });
});
