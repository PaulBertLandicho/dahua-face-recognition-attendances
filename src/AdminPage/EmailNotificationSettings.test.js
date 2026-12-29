import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import EmailNotificationSettings from "./EmailNotificationSettings";
import {
  fetchEmailNotificationSettings,
  saveEmailNotificationSettings,
  fetchEmailNotificationLogs,
  previewDeleteEmailNotificationLogs,
  deleteEmailNotificationLog,
  clearEmailNotificationLogs,
  previewMissingPunchNotifications,
} from "../utils/adminLazyApi";

jest.mock("../utils/adminLazyApi", () => ({
  fetchEmailNotificationSettings: jest.fn(),
  saveEmailNotificationSettings: jest.fn(),
  fetchEmailNotificationLogs: jest.fn(),
  previewDeleteEmailNotificationLogs: jest.fn(),
  deleteEmailNotificationLog: jest.fn(),
  clearEmailNotificationLogs: jest.fn(),
  sendTestNotificationEmail: jest.fn(),
  previewMissingPunchNotifications: jest.fn(),
  runMissingPunchNotifications: jest.fn(),
}));

jest.mock("sweetalert2", () => ({
  fire: jest.fn(() => Promise.resolve({ isConfirmed: false })),
}));

describe("EmailNotificationSettings", () => {
  beforeEach(() => {
    fetchEmailNotificationSettings.mockResolvedValue({
      settings: {
        enabled: true,
        send_to_admin: true,
        send_to_employee: true,
        admin_emails: "multifactors-sales@gmail.com",
        missing_in_enabled: true,
        missing_in_time: "10:00",
        missing_in_end_time: "11:00",
        missing_out_enabled: true,
        missing_out_time: "22:00",
        missing_out_end_time: "23:59",
        missing_out_scope: "same_day",
        skip_weekends: true,
        skip_holidays: true,
        exclude_departments: ["ON CALL- TECHNICAL PERSONNEL I"],
      },
      resendConfigured: true,
      fromEmail: "Multifactors Attendance <noreply@attendance.multifactors-sales.com>",
      availableDepartments: ["II-TECHNICAL PERSONNEL", "UTILITY", "ON CALL- TECHNICAL PERSONNEL I"],
      cronEndpoint: "https://attendance.multifactors-sales.com/api/notifications/missing-punch/run",
    });

    fetchEmailNotificationLogs.mockResolvedValue({
      data: [
        {
          id: 1,
          work_date: "2026-12-16",
          notification_type: "missing_time_in",
          target_person_name: "Richard",
          recipient_email: "richard@gmail.com",
          status: "sent",
          provider_message_id: "re_12345",
          sent_at: "2026-12-16T00:05:00Z",
        },
      ],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });

    saveEmailNotificationSettings.mockResolvedValue({ success: true });
    previewDeleteEmailNotificationLogs.mockResolvedValue({
      total: 3,
      breakdown: { sent: 1, failed: 0, skipped: 2 },
    });
    deleteEmailNotificationLog.mockResolvedValue({ success: true, deletedId: 1, deletedCount: 1 });
    clearEmailNotificationLogs.mockResolvedValue({ success: true, deletedCount: 2, status: "skipped" });
    previewMissingPunchNotifications.mockResolvedValue({
      dryRun: true,
      checks: [
        {
          checkType: "missing_in",
          workDate: "2026-12-16",
          skippedReason: null,
          totalChecked: 2,
          flagged: [
            { personId: "9", name: "Richard", department: "II-TECHNICAL PERSONNEL", email: "richard@gmail.com" },
            { personId: "11", name: "Roy", department: "UTILITY", email: null },
          ],
        },
      ],
    });
  });

  test("renders Resend connection status, start-end time windows, logs, and dry-run preview", async () => {
    render(<EmailNotificationSettings />);

    expect(await screen.findByText(/Resend API Connected/i)).toBeInTheDocument();
    expect(screen.getByText(/noreply@attendance\.multifactors-sales\.com/i)).toBeInTheDocument();
    expect(screen.getByLabelText("Missing Time-In Check Time")).toHaveValue("10:00");
    expect(screen.getByLabelText("Missing Time-In End Time")).toHaveValue("11:00");
    expect(screen.getByLabelText("Missing Time-Out Check Time")).toHaveValue("22:00");
    expect(screen.getByLabelText("Missing Time-Out End Time")).toHaveValue("23:59");
    expect(screen.getByLabelText("Missing Time-Out Check Scope")).toHaveValue("same_day");
    expect(screen.getByText("re_12345")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Preview Missing Punches/i }));

    expect(await screen.findByText(/Dry-Run Preview/i)).toBeInTheDocument();
    expect(screen.getByText(/No email on file/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Save Notification Settings/i }));
    await waitFor(() => {
      expect(saveEmailNotificationSettings).toHaveBeenCalledTimes(2);
    });
  });

  test("deletes an individual log entry and supports customized bulk delete history modal", async () => {
    render(<EmailNotificationSettings />);

    expect(await screen.findByText("re_12345")).toBeInTheDocument();

    // Single-row custom modal delete
    fireEvent.click(screen.getByRole("button", { name: /Delete notification log 1/i }));
    expect(await screen.findByText(/Delete Notification Log\?/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Delete Log/i }));
    await waitFor(() => {
      expect(deleteEmailNotificationLog).toHaveBeenCalledWith(1);
    });

    // Customized bulk delete modal
    fireEvent.click(screen.getByRole("button", { name: /Delete History/i }));
    expect(await screen.findByText(/Delete Notification History/i)).toBeInTheDocument();
    await waitFor(() => {
      expect(previewDeleteEmailNotificationLogs).toHaveBeenCalled();
    });

    // Select "Skipped Only" preset and confirm delete
    fireEvent.click(screen.getByRole("button", { name: /Skipped Only/i }));
    await waitFor(() => {
      expect(previewDeleteEmailNotificationLogs).toHaveBeenLastCalledWith(
        { statuses: ["skipped"], types: [] },
        expect.any(Object)
      );
    });

    fireEvent.click(screen.getByRole("button", { name: /Delete 3 Records/i }));
    await waitFor(() => {
      expect(clearEmailNotificationLogs).toHaveBeenCalledWith({
        statuses: ["skipped"],
        types: [],
      });
    });
  });
});
