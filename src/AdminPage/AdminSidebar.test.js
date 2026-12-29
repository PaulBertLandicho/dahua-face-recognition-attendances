import React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import AdminSidebar from "./AdminSidebar";

const mockNavigate = jest.fn();
let mockPathname = "/admin/dashboard";

jest.mock(
  "react-router-dom",
  () => ({
    useNavigate: () => mockNavigate,
    useLocation: () => ({ pathname: mockPathname }),
  }),
  { virtual: true }
);

describe("AdminSidebar grouped navigation", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPathname = "/admin/dashboard";
    Object.defineProperty(window, "innerWidth", {
      writable: true,
      configurable: true,
      value: 1280,
    });
  });

  test("renders Dashboard and collapsible groups with View Payroll under Payroll", () => {
    render(<AdminSidebar onLogout={jest.fn()} role="admin" />);

    expect(screen.getByRole("button", { name: "Dashboard" })).toBeInTheDocument();

    // Expanded by default
    expect(screen.getByRole("button", { name: "Attendance Records" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Field Site Records" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Leave Forms" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Attendance Summary" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "View Payroll" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "13th Month Pay" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Released History Payroll" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Payroll Released" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Persons" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Department Rates" })).toBeInTheDocument();

    // System Settings collapsed by default on /admin/dashboard
    expect(screen.queryByRole("button", { name: "Dahua Device & Sync" })).not.toBeInTheDocument();

    // Expand System Settings on click
    fireEvent.click(screen.getByRole("button", { name: "System Settings" }));
    expect(screen.getByRole("button", { name: "Dahua Device & Sync" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Work Hours Settings" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Account Settings" })).toBeInTheDocument();
  });

  test("auto-expands System Settings when visiting a settings route and navigates on click", () => {
    mockPathname = "/admin/settings";
    const onLogout = jest.fn();
    render(<AdminSidebar onLogout={onLogout} role="admin" />);

    const workHoursBtn = screen.getByRole("button", { name: "Work Hours Settings" });
    expect(workHoursBtn).toBeInTheDocument();
    expect(workHoursBtn.className).toContain("bg-[#237227]");

    fireEvent.click(screen.getByRole("button", { name: "View Payroll" }));
    expect(mockNavigate).toHaveBeenCalledWith("/admin/payroll");

    // Collapse Payroll group
    fireEvent.click(screen.getByRole("button", { name: "Payroll" }));
    expect(screen.queryByRole("button", { name: "View Payroll" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Logout" }));
    expect(onLogout).toHaveBeenCalledTimes(1);
  });
});
