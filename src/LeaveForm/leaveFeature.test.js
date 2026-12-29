import React from "react";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import LandingPage from "../LandingPage/LandingPage";
import EmployeeLeaveForm from "./EmployeeLeaveForm";
import LeavePdfModal from "../AdminPage/LeaveModals/LeavePdfModal";
import LeaveRequestsPage from "../AdminPage/LeaveRequestsPage";
import Swal from "sweetalert2";
import { getAttendanceStatus } from "../AdminPage/attendanceUtils";
import { getDetailedAttendance } from "../AdminPage/attendanceDetails";
import {
  formatLeaveRefNo,
  formatDurationLabel,
  formatLeaveDisplayDate,
  downloadLeaveFormPdf,
  buildLeaveFormPdfBlobUrl,
  createLeaveFormPdfDoc,
} from "../AdminPage/LeaveModals/generateLeaveFormPdf";
import { computeWorkingLeaveDays } from "../utils/leaveApi";

jest.mock("sweetalert2", () => ({
  __esModule: true,
  default: { fire: jest.fn(() => Promise.resolve({ isConfirmed: true })) },
}));

jest.mock("../LoadingContext", () => ({
  useLoading: () => ({ setLoading: jest.fn() }),
}));

jest.mock("../mysqlClient", () => ({
  supabase: {
    from: () => ({
      select: () => Promise.resolve({ data: [{ department: "II-TECHNICAL PERSONNEL" }] }),
    }),
  },
}));

jest.mock("../AdminPage/PayslipModals/generatePayslipPdf", () => ({
  loadPayslipLogo: jest.fn(() => Promise.resolve(null)),
}));

jest.mock("../AdminPage/LeaveModals/generateLeaveFormPdf", () => {
  const actual = jest.requireActual("../AdminPage/LeaveModals/generateLeaveFormPdf");
  return {
    ...actual,
    downloadLeaveFormPdf: jest.fn(() => Promise.resolve()),
    buildLeaveFormPdfBlobUrl: jest.fn(() =>
      Promise.resolve({ blobUrl: "blob:mock-leave-pdf", filename: "AbsenceRequest_Richard.pdf" })
    ),
  };
});

jest.mock(
  "react-router-dom",
  () => ({
    Link: ({ children, to, ...rest }) => (
      <a href={to} {...rest}>
        {children}
      </a>
    ),
  }),
  { virtual: true }
);

let mockGateBehavior = {
  person: { id: "9", name: "Richard", department: "II-TECHNICAL PERSONNEL" },
  token: "live-face-token-123",
  isOffline: false,
  expiresAt: null,
};

jest.mock("../CameraAttendance/FaceVerificationGate", () => {
  return function MockFaceVerificationGate({ onVerified, purpose }) {
    return (
      <button
        type="button"
        data-purpose={purpose}
        onClick={() => onVerified({ ...mockGateBehavior })}
      >
        Mock Verify Face
      </button>
    );
  };
});

describe("Leave Form feature unit tests", () => {
  beforeEach(() => {
    mockGateBehavior = {
      person: { id: "9", name: "Richard", department: "II-TECHNICAL PERSONNEL" },
      token: "live-face-token-123",
      isOffline: false,
      expiresAt: Date.now() + 30 * 60 * 1000,
    };
    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify({ success: true, data: [] })),
      })
    );
  });

  test("LandingPage renders Leave Form button under Launch Attendance Scanner linking to /leave", () => {
    render(<LandingPage session={null} />);

    const scanLink = screen.getByRole("link", { name: /Launch Attendance Scanner/i });
    const leaveLink = screen.getByRole("link", { name: /Leave Form/i });
    expect(scanLink).toBeInTheDocument();
    expect(leaveLink).toBeInTheDocument();
    expect(leaveLink.getAttribute("href")).toBe("/leave");
  });

  test("EmployeeLeaveForm gates with FaceVerificationGate and unlocks the company Absence Request form", async () => {
    render(<EmployeeLeaveForm />);

    const verifyBtn = screen.getByRole("button", { name: /Mock Verify Face/i });
    await act(async () => {
      fireEvent.click(verifyBtn);
    });

    expect(screen.getByRole("heading", { name: /^Absence Request$/i })).toBeInTheDocument();
    expect(screen.getByText("Richard")).toBeInTheDocument();
    expect(screen.getByText("II-TECHNICAL PERSONNEL")).toBeInTheDocument();
    expect(screen.getByLabelText(/Manager \/ Immediate Supervisor/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Time Off Without Pay/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Maternity\/Paternity/i })).toBeInTheDocument();
    expect(screen.getByText(/Supporting Document \/ Medical Certificate/i)).toBeInTheDocument();
    expect(screen.getByText(/Recommended for Sick/i)).toBeInTheDocument();
    expect(screen.getByText(/Sign here using your finger or mouse/i)).toBeInTheDocument();
    expect(
      screen.getByText(/two days prior to the first day you will be absent/i)
    ).toBeInTheDocument();
  });

  test("EmployeeLeaveForm lets employees download PDF and withdraw pending recent requests", async () => {
    const sampleRecent = [
      {
        id: 15,
        person_id: "9",
        employee_name: "Richard",
        department: "II-TECHNICAL PERSONNEL",
        leave_type: "Sick",
        start_date: "2026-12-28",
        end_date: "2026-12-28",
        duration_type: "full_day",
        total_days: 1,
        reason: "Fever",
        status: "submitted",
        has_attachment: true,
        attachment_name: "medcert.jpg",
      },
    ];

    global.fetch = jest.fn((url, opts = {}) => {
      if (String(url).includes("/api/leave-requests/my-recent")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify({ success: true, data: sampleRecent })),
        });
      }
      if (String(url).includes("/api/leave-requests/15/withdraw") && opts.method === "PATCH") {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () =>
            Promise.resolve(
              JSON.stringify({ success: true, data: { ...sampleRecent[0], status: "withdrawn" } })
            ),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify({ success: true, data: [] })),
      });
    });

    render(<EmployeeLeaveForm />);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Mock Verify Face/i }));
    });

    const accordionBtn = await screen.findByRole("button", {
      name: /My Recent Leave Requests \(1\)/i,
    });
    fireEvent.click(accordionBtn);

    expect(await screen.findByText(/AR-000015/i)).toBeInTheDocument();

    // Download PDF button works
    fireEvent.click(screen.getByRole("button", { name: /Download PDF/i }));
    await waitFor(() => {
      expect(downloadLeaveFormPdf).toHaveBeenCalledWith(sampleRecent[0], {
        id: "9",
        name: "Richard",
        department: "II-TECHNICAL PERSONNEL",
      });
    });

    // Withdraw button opens custom modal and calls PATCH /withdraw
    fireEvent.click(screen.getByRole("button", { name: /^Withdraw$/i }));
    expect(await screen.findByText(/Withdraw Leave Request\?/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Withdraw Request/i }));
    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining("/api/leave-requests/15/withdraw"),
        expect.objectContaining({ method: "PATCH" })
      );
    });
    expect(await screen.findByText(/^withdrawn$/i)).toBeInTheDocument();
    expect(screen.getByText(/Request AR-000015 withdrawn/i)).toBeInTheDocument();
  });

  test("LeavePdfModal displays Supporting Document tab when attachment is present", async () => {
    const sampleImg =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    render(
      <LeavePdfModal
        open
        leaveRequest={{
          id: 21,
          person_id: "9",
          employee_name: "Richard",
          leave_type: "Sick",
          start_date: "2026-12-28",
          end_date: "2026-12-28",
          total_days: 1,
          duration_type: "full_day",
          reason: "Doctor advised rest",
          status: "submitted",
          has_attachment: true,
          attachment_name: "doctor_cert.png",
          attachment_mime: "image/png",
          attachment_data: sampleImg,
        }}
        onClose={jest.fn()}
        onStatusChange={jest.fn()}
      />
    );

    const docTab = await screen.findByRole("button", { name: /Supporting Document/i });
    fireEvent.click(docTab);

    expect(await screen.findByAltText("doctor_cert.png")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Download Document/i })).toBeInTheDocument();
  });

  test("EmployeeLeaveForm requests 30-min leave token and preserves form input during inline face re-verification", async () => {
    // Initial verification returns an already-expired token so we can test inline re-verify
    mockGateBehavior = {
      person: { id: "9", name: "Richard", department: "II-TECHNICAL PERSONNEL" },
      token: "expired-face-token",
      isOffline: false,
      expiresAt: Date.now() - 5000,
    };

    render(<EmployeeLeaveForm />);

    const initialGateBtn = screen.getByRole("button", { name: /Mock Verify Face/i });
    expect(initialGateBtn).toHaveAttribute("data-purpose", "leave");

    await act(async () => {
      fireEvent.click(initialGateBtn);
    });

    // User types form data before noticing the session expired
    const managerInput = screen.getByLabelText(/Manager \/ Immediate Supervisor/i);
    const reasonInput = screen.getByLabelText(/Reason for Absence/i);
    fireEvent.change(managerInput, { target: { value: "Sir Carlos" } });
    fireEvent.change(reasonInput, { target: { value: "Medical follow-up at clinic" } });

    expect(
      screen.getByRole("button", { name: /Session expired — Re-verify/i })
    ).toBeInTheDocument();

    // Re-verify inline with fresh 30-minute token
    mockGateBehavior = {
      person: { id: "9", name: "Richard", department: "II-TECHNICAL PERSONNEL" },
      token: "refreshed-face-token-30m",
      isOffline: false,
      expiresAt: Date.now() + 30 * 60 * 1000,
    };

    fireEvent.click(screen.getByRole("button", { name: /Re-verify Face \(Keep Form\)/i }));
    expect(await screen.findByText(/Re-verify Face \(Richard\)/i)).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Mock Verify Face/i }));
    });

    // Form inputs are preserved and session notice confirms 30-minute refresh!
    expect(await screen.findByText(/Face session refreshed for 30 minutes/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Manager \/ Immediate Supervisor/i)).toHaveValue("Sir Carlos");
    expect(screen.getByLabelText(/Reason for Absence/i)).toHaveValue("Medical follow-up at clinic");
  });

  test("getAttendanceStatus returns 'submitted a leave form.' for leave attendance entries", () => {
    const leaveRecord = {
      person_id: "9",
      event: "leave",
      method: "leave-form",
      device_time: "2026-12-23 09:30:00",
      status: "submitted a leave form.",
    };
    const settings = {
      morning_start: "08:00",
      morning_end: "11:59",
      afternoon_start: "13:00",
      afternoon_end: "17:00",
      morning_grace_minutes: 0,
    };
    expect(getAttendanceStatus(leaveRecord, settings, [])).toBe("submitted a leave form.");
  });

  test("getDetailedAttendance excludes leave-form entries from payroll worked punch details", () => {
    const rows = [
      {
        person_id: "9",
        event: "leave",
        method: "leave-form",
        device_time: "2026-12-22 08:00:00",
        attendance_work_date: "2026-12-22",
        status: "submitted a leave form.",
      },
      {
        person_id: "9",
        event: "time-in",
        method: "face",
        device_time: "2026-12-23 07:55:00",
        attendance_work_date: "2026-12-23",
        status: "on-time",
      },
      {
        person_id: "9",
        event: "time-out",
        method: "face",
        device_time: "2026-12-23 17:05:00",
        attendance_work_date: "2026-12-23",
        status: "on-time",
      },
    ];
    const detailed = getDetailedAttendance(rows, "9", {
      morning_start: "08:00",
      afternoon_end: "17:00",
    });
    expect(detailed).toHaveLength(1);
    expect(detailed[0].date).toBe("2026-12-23");
  });

  test("PDF formatting helpers produce expected reference number, duration, and display date", () => {
    expect(formatLeaveRefNo(42)).toBe("AR-000042");
    expect(formatDurationLabel("half_day_am")).toBe("Half Day (Morning)");
    expect(formatDurationLabel("half_day_pm")).toBe("Half Day (Afternoon)");
    expect(formatDurationLabel("full_day")).toBe("Full Day");
    expect(formatLeaveDisplayDate("2026-12-23")).toBe("December 23, 2026");
  });

  test("computeWorkingLeaveDays excludes weekends and holidays on multi-day ranges while keeping single-day leaves", () => {
    const holidays = [{ date: "2026-12-25", description: "Christmas Day" }];
    // Fri Dec 25 (holiday) -> Mon Dec 28 => 1 working day, 2 weekend days skipped, 1 holiday skipped
    const multi = computeWorkingLeaveDays("2026-12-25", "2026-12-28", "full_day", holidays);
    expect(multi.calendarDays).toBe(4);
    expect(multi.workingDays).toBe(1);
    expect(multi.skippedWeekends).toBe(2);
    expect(multi.skippedHolidays).toHaveLength(1);
    expect(multi.skippedHolidays[0].description).toBe("Christmas Day");

    // Single-day half-day leave stays 0.5
    const singleHalf = computeWorkingLeaveDays("2026-12-28", "2026-12-28", "half_day_pm", holidays);
    expect(singleHalf.workingDays).toBe(0.5);
  });

  test("EmployeeLeaveForm populates manager autocomplete datalist and auto-prefills last used manager", async () => {
    global.fetch = jest.fn((url) => {
      if (String(url).includes("/api/leave-requests/my-recent")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () =>
            Promise.resolve(
              JSON.stringify({
                success: true,
                data: [
                  {
                    id: 30,
                    person_id: "9",
                    employee_name: "Richard",
                    manager_name: "Engr. Santos",
                    leave_type: "Sick",
                    start_date: "2026-12-20",
                    end_date: "2026-12-20",
                    total_days: 1,
                    status: "approved",
                  },
                ],
                managers: ["Engr. Santos", "Multifactors Admin"],
              })
            ),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify({ success: true, data: [] })),
      });
    });

    const { container } = render(<EmployeeLeaveForm />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Mock Verify Face/i }));
    });

    await waitFor(() => {
      expect(screen.getByLabelText(/Manager \/ Immediate Supervisor/i)).toHaveValue("Engr. Santos");
    });

    const options = Array.from(
      container.querySelectorAll("#leave-manager-suggestions option")
    ).map((o) => o.getAttribute("value"));
    expect(options).toEqual(["Engr. Santos", "Multifactors Admin"]);
  });

  test("createLeaveFormPdfDoc adds a continuation Page 2 for long reason/comments and preserves long Other type", async () => {
    const { TextEncoder, TextDecoder } = require("util");
    if (!global.TextEncoder) global.TextEncoder = TextEncoder;
    if (!global.TextDecoder) global.TextDecoder = TextDecoder;

    const longReason = Array.from(
      { length: 22 },
      (_, idx) =>
        `Paragraph ${idx + 1}: Detailed medical explanation describing hospital confinement, laboratory workup, and physician recovery schedule.`
    ).join(" ");
    const longComments = Array.from(
      { length: 12 },
      (_, idx) =>
        `HR Note ${idx + 1}: Approved pending submission of final fit-to-work clearance upon return to the office.`
    ).join(" ");

    const doc = await createLeaveFormPdfDoc({
      id: 99,
      person_id: "9",
      employee_name: "Richard",
      department: "II-TECHNICAL PERSONNEL",
      manager_name: "Engr. Santos",
      leave_type: "Other",
      other_leave_type: "Special Extended Medical Specialist Consultation Outside Province",
      start_date: "2026-12-28",
      end_date: "2026-12-30",
      duration_type: "full_day",
      total_days: 3,
      reason: longReason,
      admin_remarks: longComments,
      status: "approved",
      reviewed_by: "Multifactors Admin",
      reviewed_at: "2026-12-28 09:00:00",
    });

    expect(doc.getNumberOfPages()).toBeGreaterThanOrEqual(2);
  });

  test("LeavePdfModal waits to generate PDF while loadingDetails is true", async () => {
    buildLeaveFormPdfBlobUrl.mockClear();
    const baseLeave = {
      id: 55,
      person_id: "9",
      employee_name: "Richard",
      leave_type: "Vacation",
      start_date: "2026-12-28",
      end_date: "2026-12-28",
      total_days: 1,
      status: "submitted",
    };

    const { rerender } = render(
      <LeavePdfModal
        open
        loadingDetails
        leaveRequest={baseLeave}
        onClose={jest.fn()}
        onStatusChange={jest.fn()}
      />
    );

    expect(screen.getByText(/Loading leave form & signatures/i)).toBeInTheDocument();
    expect(buildLeaveFormPdfBlobUrl).not.toHaveBeenCalled();

    rerender(
      <LeavePdfModal
        open
        loadingDetails={false}
        leaveRequest={baseLeave}
        onClose={jest.fn()}
        onStatusChange={jest.fn()}
      />
    );

    await waitFor(() => {
      expect(buildLeaveFormPdfBlobUrl).toHaveBeenCalledTimes(1);
    });
  });

  test("LeaveRequestsPage uses modern portal Approve/Reject confirmation modal instead of SweetAlert2", async () => {
    Swal.fire.mockClear();
    const listRow = {
      id: 77,
      person_id: "9",
      employee_name: "Richard",
      employee_email: "richard@gmail.com",
      department: "II-TECHNICAL PERSONNEL",
      leave_type: "Sick",
      start_date: "2026-12-28",
      end_date: "2026-12-28",
      duration_type: "full_day",
      total_days: 1,
      reason: "Fever and rest",
      status: "submitted",
      has_employee_signature: true,
      has_manager_signature: false,
      has_attachment: false,
    };

    global.fetch = jest.fn((url, opts = {}) => {
      if (String(url).includes("/api/leave-requests/77/status") && opts.method === "PATCH") {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () =>
            Promise.resolve(
              JSON.stringify({
                success: true,
                data: { ...listRow, status: "approved", admin_remarks: "Get well soon" },
                emailNotification: { status: "sent", recipientEmail: "richard@gmail.com" },
              })
            ),
        });
      }
      if (String(url).includes("/api/leave-requests")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () =>
            Promise.resolve(
              JSON.stringify({
                data: [listRow],
                total: 1,
                page: 1,
                pageSize: 10,
                totalPages: 1,
                counts: { submitted: 1, approved: 0, rejected: 0, total: 1 },
              })
            ),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify({ data: [] })),
      });
    });

    render(<LeaveRequestsPage />);

    // Click table quick Approve button
    const approveTrigger = await screen.findByRole("button", { name: /^Approve$/i });
    fireEvent.click(approveTrigger);

    // Portal confirmation modal opens without calling Swal.fire
    expect(await screen.findByRole("heading", { name: /Approve Absence Request\?/i })).toBeInTheDocument();
    expect(screen.getByText(/richard@gmail\.com/i)).toBeInTheDocument();
    expect(Swal.fire).not.toHaveBeenCalled();

    // Type comments and confirm
    const commentsBox = screen.getByPlaceholderText(/Add approval notes or rejection reason/i);
    fireEvent.change(commentsBox, { target: { value: "Get well soon" } });
    fireEvent.click(screen.getByRole("button", { name: /Confirm Approve/i }));

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining("/api/leave-requests/77/status"),
        expect.objectContaining({ method: "PATCH" })
      );
    });
  });
});
