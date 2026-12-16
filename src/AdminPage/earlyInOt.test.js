import { determineAttendanceStatus, getAttendanceStatus } from "./attendanceUtils";
import { getDetailedAttendance } from "./attendanceDetails";
import { calculatePayroll } from "./Payroll";

const globalSettings = {
  morning_start: "08:00",
  morning_end: "11:59",
  afternoon_start: "13:00",
  afternoon_end: "17:00",
  morning_grace_minutes: 0,
  afternoon_grace_minutes: 30,
};

const utilityDeptRates = [
  {
    department: "UTILITY",
    has_custom_workhours: 1,
    morning_start: "07:00:00",
    morning_end: "11:59:00",
    afternoon_start: "13:00:00",
    afternoon_end: "17:00:00",
    on_time_until: "08:00:00",
    ot_rate: 100,
  },
  {
    department: "IT-TECHNICAL",
    has_custom_workhours: 0,
    ot_rate: 100,
  },
];

describe("Early-in window (3:00 AM - 7:00 AM) and early-in OT rules", () => {
  test("standard department status: 3:00 AM - 7:00 AM is early-in; 7:01 AM - 8:00 AM is on-time", () => {
    expect(determineAttendanceStatus("03:00", "time-in", globalSettings)).toBe("early-in");
    expect(determineAttendanceStatus("06:30", "time-in", globalSettings)).toBe("early-in");
    expect(determineAttendanceStatus("07:00", "time-in", globalSettings)).toBe("early-in");
    expect(determineAttendanceStatus("07:01", "time-in", globalSettings)).toBe("on-time");
    expect(determineAttendanceStatus("07:30", "time-in", globalSettings)).toBe("on-time");
    expect(determineAttendanceStatus("08:00", "time-in", globalSettings)).toBe("on-time");
    expect(determineAttendanceStatus("08:01", "time-in", globalSettings)).toBe("late");

    expect(
      getAttendanceStatus(
        { department: "IT-TECHNICAL", event: "time-in", device_time: "2026-11-10 07:00:00" },
        globalSettings,
        utilityDeptRates
      )
    ).toBe("early-in");

    expect(
      getAttendanceStatus(
        { department: "IT-TECHNICAL", event: "time-in", device_time: "2026-11-10 07:01:00" },
        globalSettings,
        utilityDeptRates
      )
    ).toBe("on-time");
  });

  test("UTILITY department keeps 7:00 AM - 8:00 AM on-time with no early-in OT", () => {
    expect(
      getAttendanceStatus(
        { department: "UTILITY", event: "time-in", device_time: "2026-11-10 07:00:00" },
        globalSettings,
        utilityDeptRates
      )
    ).toBe("on-time");

    expect(
      getAttendanceStatus(
        { department: "UTILITY", event: "time-in", device_time: "2026-11-10 07:30:00" },
        globalSettings,
        utilityDeptRates
      )
    ).toBe("on-time");

    const utilityPerson = { id: "11", name: "Roy", department: "UTILITY", daily_rate: 486 };
    const utilityAtt = [
      { id: 1, person_id: "11", department: "UTILITY", event: "time-in", device_time: "2026-11-10 07:00:00", ot_status: "approved" },
      { id: 2, person_id: "11", department: "UTILITY", event: "time-out", device_time: "2026-11-10 17:00:00", ot_status: "approved" },
    ];
    const details = getDetailedAttendance(utilityAtt, "11", globalSettings, utilityDeptRates, utilityPerson);
    expect(details[0].morningInStatus).toBe("on-time");
    expect(details[0].otHours).toBe(0);

    const payroll = calculatePayroll(utilityAtt, [utilityPerson], utilityDeptRates, globalSettings);
    expect(payroll[0].otHours).toBe(0);
  });

  test("standard department computes early-in OT for 3:00 AM - 7:00 AM only and 0 for 7:01 AM - 8:00 AM", () => {
    const person = { id: "1", name: "Paul", department: "IT-TECHNICAL", daily_rate: 800 };
    const attendance = [
      // 06:30 AM -> 1.5h early-in OT
      { id: 10, person_id: "1", department: "IT-TECHNICAL", event: "time-in", device_time: "2026-11-10 06:30:00", ot_status: "approved" },
      { id: 11, person_id: "1", department: "IT-TECHNICAL", event: "time-out", device_time: "2026-11-10 17:00:00", ot_status: "approved" },
      // 07:00 AM -> 1.0h early-in OT
      { id: 12, person_id: "1", department: "IT-TECHNICAL", event: "time-in", device_time: "2026-11-11 07:00:00", ot_status: "approved" },
      { id: 13, person_id: "1", department: "IT-TECHNICAL", event: "time-out", device_time: "2026-11-11 17:00:00", ot_status: "approved" },
      // 07:01 AM -> 0h early-in OT (on-time)
      { id: 14, person_id: "1", department: "IT-TECHNICAL", event: "time-in", device_time: "2026-11-12 07:01:00", ot_status: "approved" },
      { id: 15, person_id: "1", department: "IT-TECHNICAL", event: "time-out", device_time: "2026-11-12 17:00:00", ot_status: "approved" },
      // 07:30 AM (even with stale DB status "early-in") -> 0h early-in OT, on-time
      { id: 16, person_id: "1", department: "IT-TECHNICAL", event: "time-in", status: "early-in", device_time: "2026-11-13 07:30:00", ot_status: "approved" },
      { id: 17, person_id: "1", department: "IT-TECHNICAL", event: "time-out", device_time: "2026-11-13 17:00:00", ot_status: "approved" },
      // 08:00 AM -> on-time
      { id: 18, person_id: "1", department: "IT-TECHNICAL", event: "time-in", device_time: "2026-11-14 08:00:00", ot_status: "approved" },
      { id: 19, person_id: "1", department: "IT-TECHNICAL", event: "time-out", device_time: "2026-11-14 17:00:00", ot_status: "approved" },
      // 08:01 AM -> late (1m late)
      { id: 24, person_id: "1", department: "IT-TECHNICAL", event: "time-in", device_time: "2026-11-15 08:01:00", ot_status: "approved" },
      { id: 25, person_id: "1", department: "IT-TECHNICAL", event: "time-out", device_time: "2026-11-15 17:00:00", ot_status: "approved" },
    ];

    const details = getDetailedAttendance(attendance, "1", globalSettings, utilityDeptRates, person);
    expect(details[0].morningInStatus).toBe("early-in");
    expect(details[0].otHours).toBe(1.5);
    expect(details[1].morningInStatus).toBe("early-in");
    expect(details[1].otHours).toBe(1);
    expect(details[2].morningInStatus).toBe("on-time");
    expect(details[2].otHours).toBe(0);
    expect(details[3].morningInStatus).toBe("on-time");
    expect(details[3].otHours).toBe(0);
    expect(details[4].morningInStatus).toBe("on-time");
    expect(details[4].lateCount).toBe(0);
    expect(details[5].morningInStatus).toBe("late");
    expect(details[5].lateCount).toBe(1);
    expect(details[5].lateDetails[0].minutesLate).toBe(1);

    const payroll = calculatePayroll(attendance, [person], utilityDeptRates, globalSettings);
    expect(payroll[0].otHours).toBe(2.5);
    expect(payroll[0].otPay).toBe(250);
  });

  test("afternoon overtime pay starts strictly at 5:31 PM (5:30 PM is on-time with 0 OT)", () => {
    const person = { id: "2", name: "Alex", department: "IT-TECHNICAL", daily_rate: 800 };
    const attendance = [
      // 05:30 PM -> on-time, 0 OT
      { id: 20, person_id: "2", department: "IT-TECHNICAL", event: "time-in", device_time: "2026-11-10 08:00:00", ot_status: "approved" },
      { id: 21, person_id: "2", department: "IT-TECHNICAL", event: "time-out", device_time: "2026-11-10 17:30:00", ot_status: "approved" },
      // 05:31 PM -> overtime, 31 mins (0.52h) OT
      { id: 22, person_id: "2", department: "IT-TECHNICAL", event: "time-in", device_time: "2026-11-11 08:00:00", ot_status: "approved" },
      { id: 23, person_id: "2", department: "IT-TECHNICAL", event: "time-out", device_time: "2026-11-11 17:31:00", ot_status: "approved" },
    ];

    expect(determineAttendanceStatus("17:30", "time-out", globalSettings)).toBe("on-time");
    expect(determineAttendanceStatus("17:31", "time-out", globalSettings)).toBe("overtime");

    const details = getDetailedAttendance(attendance, "2", globalSettings, utilityDeptRates, person);
    expect(details[0].otHours).toBe(0);
    expect(details[1].otHours).toBe(0.52);

    const payroll = calculatePayroll(attendance, [person], utilityDeptRates, globalSettings);
    expect(payroll[0].otHours).toBe(0.52);
  });

  test("stale localStorage OT approval never overrides pending database ot_status", () => {
    localStorage.setItem(
      "dahua_ot_approvals_v2",
      JSON.stringify({ "9|2026-12-01": "approved" })
    );
    const person = { id: "9", name: "Richard", department: "II-TECHNICAL PERSONNEL", daily_rate: 600 };
    const attendance = [
      { id: 4118215, person_id: "9", department: "II-TECHNICAL PERSONNEL", event: "time-in", device_time: "2026-12-01 07:00:00", attendance_work_date: "2026-12-01", ot_status: "pending" },
      { id: 4118233, person_id: "9", department: "II-TECHNICAL PERSONNEL", event: "time-out", device_time: "2026-12-01 18:00:00", attendance_work_date: "2026-12-01", ot_status: "pending" },
    ];

    const details = getDetailedAttendance(attendance, "9", globalSettings, utilityDeptRates, person);
    expect(details).toHaveLength(1);
    expect(details[0].otHours).toBe(2);
    expect(details[0].otApprovalStatus).toBe("pending");

    const payroll = calculatePayroll(attendance, [person], utilityDeptRates, globalSettings);
    expect(payroll[0].otHours).toBe(0);
    expect(payroll[0].otPay).toBe(0);

    localStorage.removeItem("dahua_ot_approvals_v2");
  });
});
