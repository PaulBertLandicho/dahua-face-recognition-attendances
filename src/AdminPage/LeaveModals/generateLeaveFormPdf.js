// src/AdminPage/LeaveModals/generateLeaveFormPdf.js
// Generates the official Multifactors Sales "Absence Request" PDF
// mirroring the company's printed Absence Request form layout.
import { loadPayslipLogo } from "../PayslipModals/generatePayslipPdf";

const COMPANY_ADDRESS_LINE_1 = "0005 JUAN C. LEGASPI ST., UBALDO LAYA, ILIGAN CITY";
const COMPANY_SUB_LINE = "MULTIFACTORS SALES — ATTENDANCE & HR MANAGEMENT";
const LOGO_ASPECT = 244 / 1024; // height / width of /image/logosidebar.jpg

const COLOR_BLUE = [75, 137, 184]; // Corporate slate-blue matching the official form headings
const COLOR_TEXT = [33, 37, 41];
const COLOR_MUTED = [100, 108, 116];
const COLOR_LINE = [130, 138, 146];
const COLOR_DARK_LINE = [65, 70, 76];
const COLOR_GREEN = [35, 114, 39];

const MONTHS_LONG = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

const ABSENCE_TYPE_ROWS = [
  ["Sick", "Vacation", "Bereavement", "Time Off Without Pay"],
  ["Military", "Jury Duty", "Maternity/Paternity", "Other"],
];

const POLICY_NOTICE_TEXT =
  "You must submit requests for absences, other than sick leave, two days prior to the first day you will be absent.";

function parseYMD(value) {
  if (!value) return null;
  const m = String(value).match(/(\d{4})[-/](\d{2})[-/](\d{2})/);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function formatLeaveDisplayDate(value) {
  const d = parseYMD(value);
  if (!d) return "";
  return `${MONTHS_LONG[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

export function formatLeaveRefNo(id) {
  const n = Number(id || 0);
  return n > 0 ? `AR-${String(n).padStart(6, "0")}` : "AR-DRAFT";
}

export function formatDurationLabel(durationType) {
  if (durationType === "half_day_am") return "Half Day (Morning)";
  if (durationType === "half_day_pm") return "Half Day (Afternoon)";
  return "Full Day";
}

function sanitizePdfFilenamePart(name, fallback = "employee") {
  const cleaned = String(name || "")
    .trim()
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\s+/g, "_")
    .trim();
  return cleaned || fallback;
}

async function loadJsPdf() {
  const mod = await import("jspdf");
  const JsPdfCtor = mod?.jsPDF || mod?.default;
  if (!JsPdfCtor) {
    throw new Error("jsPDF constructor unavailable after loading module.");
  }
  return JsPdfCtor;
}

function drawCheckbox(doc, x, y, size, checked) {
  doc.setDrawColor(COLOR_LINE[0], COLOR_LINE[1], COLOR_LINE[2]);
  doc.setLineWidth(0.35);
  doc.rect(x, y, size, size);

  if (checked) {
    doc.setDrawColor(COLOR_GREEN[0], COLOR_GREEN[1], COLOR_GREEN[2]);
    doc.setLineWidth(0.65);
    // Crisp checkmark inside the box
    doc.line(x + size * 0.2, y + size * 0.55, x + size * 0.43, y + size * 0.8);
    doc.line(x + size * 0.43, y + size * 0.8, x + size * 0.85, y + size * 0.22);
  }
}

function loadSignatureImageMetrics(dataUrl) {
  return new Promise((resolve) => {
    if (!dataUrl || typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/")) {
      resolve(null);
      return;
    }
    if (typeof window === "undefined" || typeof Image === "undefined") {
      resolve({ dataUrl, aspect: 0.35, format: "PNG" });
      return;
    }
    const img = new Image();
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width || 400;
        const h = img.naturalHeight || img.height || 140;
        // Normalize via canvas to PNG so jsPDF handles PNG/JPG/WEBP reliably
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        ctx.clearRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0);
        resolve({
          dataUrl: canvas.toDataURL("image/png"),
          aspect: h / w,
          format: "PNG",
        });
      } catch (_) {
        resolve({ dataUrl, aspect: 0.35, format: "PNG" });
      }
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

function drawSignatureAboveLine(doc, sigMetrics, x, lineY, maxW = 58, maxH = 18) {
  if (!sigMetrics || !sigMetrics.dataUrl) return false;
  const aspect = sigMetrics.aspect && Number.isFinite(sigMetrics.aspect) ? sigMetrics.aspect : 0.35;
  let drawW = maxW;
  let drawH = drawW * aspect;
  if (drawH > maxH) {
    drawH = maxH;
    drawW = drawH / aspect;
  }
  const drawY = lineY - drawH - 1.2;
  try {
    doc.addImage(sigMetrics.dataUrl, sigMetrics.format || "PNG", x, drawY, drawW, drawH);
    return true;
  } catch (_) {
    return false;
  }
}

export async function createLeaveFormPdfDoc(leaveRequest, person = null) {
  if (!leaveRequest) {
    throw new Error("Leave request data is required to generate PDF.");
  }

  const JsPDF = await loadJsPdf();
  const doc = new JsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  const [logo, empSigMetrics, mgrSigMetrics] = await Promise.all([
    loadPayslipLogo(),
    loadSignatureImageMetrics(leaveRequest.employee_signature),
    loadSignatureImageMetrics(leaveRequest.manager_signature),
  ]);

  const pageWidth = doc.internal.pageSize.getWidth(); // 210mm
  const L = 20;
  const R = pageWidth - 20;
  const contentWidth = R - L;
  const centerX = pageWidth / 2;

  const setFont = (family, style, sizePt, color = COLOR_TEXT) => {
    doc.setFont(family, style);
    doc.setFontSize(sizePt);
    doc.setTextColor(color[0], color[1], color[2]);
  };

  // ---------- 1. Centered Company Logo & Letterhead ----------
  let y = 12;
  if (logo && logo.dataUrl) {
    const logoW = 64;
    const logoH = logoW * (logo.aspect || LOGO_ASPECT);
    try {
      doc.addImage(logo.dataUrl, "PNG", centerX - logoW / 2, y, logoW, logoH);
      y += logoH + 3;
    } catch (_) {
      setFont("times", "bold", 18, COLOR_GREEN);
      doc.text("MULTIFACTORS SALES", centerX, y + 7, { align: "center" });
      y += 11;
    }
  } else {
    setFont("times", "bold", 18, COLOR_GREEN);
    doc.text("MULTIFACTORS SALES", centerX, y + 7, { align: "center" });
    y += 11;
  }

  setFont("helvetica", "normal", 7.8, COLOR_MUTED);
  doc.text(COMPANY_ADDRESS_LINE_1, centerX, y, { align: "center" });
  y += 3.6;
  doc.text(COMPANY_SUB_LINE, centerX, y, { align: "center" });
  y += 9;

  // ---------- 2. Title: Absence Request ----------
  setFont("helvetica", "bold", 15.5, COLOR_BLUE);
  doc.text("Absence Request", centerX, y, { align: "center" });

  // Subtle top-right ref code
  setFont("helvetica", "normal", 8, COLOR_MUTED);
  doc.text(`Ref: ${formatLeaveRefNo(leaveRequest.id)}`, R, y, { align: "right" });
  y += 8.5;

  // ---------- 3. Section: Absence Information ----------
  setFont("helvetica", "bold", 11.5, COLOR_BLUE);
  doc.text("Absence Information", L, y);
  y += 7.5;

  const employeeName =
    leaveRequest.employee_name || person?.name || `Employee ${leaveRequest.person_id || ""}`;
  const employeeNumber = String(leaveRequest.person_id || person?.id || "");
  const department = leaveRequest.department || person?.department || "—";
  const managerName = leaveRequest.manager_name || "—";

  const drawUnderlinedField = (label, value, lineStartOffset = 38) => {
    setFont("helvetica", "bold", 9.8, COLOR_TEXT);
    doc.text(label, L, y);

    const lineX1 = L + lineStartOffset;
    setFont("helvetica", "normal", 10, COLOR_TEXT);
    if (value) {
      doc.text(String(value), lineX1 + 2, y - 0.5);
    }

    doc.setDrawColor(COLOR_LINE[0], COLOR_LINE[1], COLOR_LINE[2]);
    doc.setLineWidth(0.28);
    doc.line(lineX1, y + 1.2, R, y + 1.2);
    y += 8.5;
  };

  drawUnderlinedField("Employee Name:", employeeName, 38);
  drawUnderlinedField("Employee Number:", employeeNumber, 38);
  drawUnderlinedField("Department:", department, 38);
  drawUnderlinedField("Manager:", managerName, 38);

  y += 4;

  // ---------- 4. Type of Absence Requested (4 x 2 checkbox grid) ----------
  setFont("helvetica", "bold", 10, COLOR_TEXT);
  doc.text("Type of Absence Requested:", L, y);
  y += 7;

  const selectedTypeNorm = String(leaveRequest.leave_type || "").trim().toLowerCase();
  const colWidths = [35, 39, 44, 52]; // sum = 170mm = contentWidth
  const boxSize = 3.8;

  for (let rowIdx = 0; rowIdx < ABSENCE_TYPE_ROWS.length; rowIdx++) {
    let colX = L + 2;
    const rowItems = ABSENCE_TYPE_ROWS[rowIdx];
    for (let colIdx = 0; colIdx < rowItems.length; colIdx++) {
      const label = rowItems[colIdx];
      const isChecked = label.toLowerCase() === selectedTypeNorm;
      drawCheckbox(doc, colX, y - 3.2, boxSize, isChecked);

      setFont("helvetica", isChecked ? "bold" : "normal", 9.4, COLOR_TEXT);
      doc.text(label, colX + boxSize + 2.5, y);
      colX += colWidths[colIdx];
    }
    y += 8.2;
  }

  // Render full "Other" specification on its own dedicated line (never truncated at 22 chars)
  if (selectedTypeNorm === "other" && leaveRequest.other_leave_type) {
    const otherFull = String(leaveRequest.other_leave_type).trim();
    setFont("helvetica", "bold", 9.2, COLOR_TEXT);
    doc.text("Other (Specified):", L + 2, y);
    setFont("helvetica", "normal", 9.2, COLOR_TEXT);
    const otherWrapped = doc.splitTextToSize(otherFull, contentWidth - 36);
    doc.text(otherWrapped, L + 34, y);
    y += Math.max(6.5, otherWrapped.length * 4.6 + 2);
  }

  y += 4;

  // ---------- 5. Dates of Absence: From / To ----------
  setFont("helvetica", "bold", 10, COLOR_TEXT);
  doc.text("Dates of Absence:  From:", L, y);

  const fromLineX1 = L + 44;
  const fromLineX2 = L + 98;
  const toLabelX = L + 104;
  const toLineX1 = L + 114;
  const toLineX2 = R;

  const fromDisplay = formatLeaveDisplayDate(leaveRequest.start_date) || leaveRequest.start_date || "";
  const toDisplay = formatLeaveDisplayDate(leaveRequest.end_date) || leaveRequest.end_date || "";

  setFont("helvetica", "normal", 10, COLOR_TEXT);
  doc.text(fromDisplay, fromLineX1 + 2, y - 0.5);

  doc.setDrawColor(COLOR_LINE[0], COLOR_LINE[1], COLOR_LINE[2]);
  doc.setLineWidth(0.28);
  doc.line(fromLineX1, y + 1.2, fromLineX2, y + 1.2);

  setFont("helvetica", "bold", 10, COLOR_TEXT);
  doc.text("To:", toLabelX, y);

  setFont("helvetica", "normal", 10, COLOR_TEXT);
  doc.text(toDisplay, toLineX1 + 2, y - 0.5);
  doc.line(toLineX1, y + 1.2, toLineX2, y + 1.2);

  y += 6.2;
  const daysNum = Number(leaveRequest.total_days || 1);
  const daysLabel = `${daysNum} ${daysNum === 1 ? "day" : "days"} — ${formatDurationLabel(leaveRequest.duration_type)}`;
  const contactStr = leaveRequest.contact_number || person?.phone_number || "";
  setFont("helvetica", "normal", 8.5, COLOR_MUTED);
  doc.text(
    `Duration: ${daysLabel}${contactStr ? `   |   Contact No.: ${contactStr}` : ""}`,
    L,
    y
  );

  y += 9;

  // ---------- 6. Reason for Absence ----------
  setFont("helvetica", "bold", 10, COLOR_TEXT);
  doc.text("Reason for Absence:", L, y);
  y += 6.5;

  const reasonText = String(leaveRequest.reason || "—").trim();
  const isLongReason = reasonText.length > 380;
  const reasonFontSize = isLongReason ? 8.6 : 9.8;
  const reasonLineStep = isLongReason ? 4.4 : 5.2;
  setFont("helvetica", "normal", reasonFontSize, COLOR_TEXT);
  const wrappedReason = doc.splitTextToSize(reasonText, contentWidth - 5);
  const maxReasonPage1Lines = isLongReason ? 10 : 7;
  const reasonOverflowLines =
    wrappedReason.length > maxReasonPage1Lines
      ? wrappedReason.slice(maxReasonPage1Lines - 1)
      : [];
  const reasonLinesToDraw =
    reasonOverflowLines.length > 0
      ? [...wrappedReason.slice(0, maxReasonPage1Lines - 1), "(continued on Page 2...)"]
      : wrappedReason;

  // Subtle bordered area keeping layout neat and readable
  const reasonBoxHeight = Math.max(20, reasonLinesToDraw.length * reasonLineStep + 5);
  doc.setDrawColor(220, 224, 228);
  doc.setLineWidth(0.25);
  doc.roundedRect(L, y - 4, contentWidth, reasonBoxHeight, 1.5, 1.5);
  doc.text(reasonLinesToDraw, L + 2.5, y + 1.2);

  y += reasonBoxHeight + 5;

  // ---------- 7. Company Policy Notice (verbatim) ----------
  setFont("helvetica", "italic", 9.2, COLOR_TEXT);
  const policyLines = doc.splitTextToSize(POLICY_NOTICE_TEXT, contentWidth);
  doc.text(policyLines, L, y);
  y += policyLines.length * 5 + 12;

  // ---------- 8. Employee Signature & Date ----------
  const dateColX = R - 46;
  const submittedDateDisplay = formatLeaveDisplayDate(leaveRequest.submitted_at) || formatLeaveDisplayDate(new Date());

  // Reserve room above line for drawn/uploaded signature image
  if (empSigMetrics) {
    y += 6;
    drawSignatureAboveLine(doc, empSigMetrics, L + 2, y, 60, 18);
  } else {
    setFont("helvetica", "italic", 9, COLOR_MUTED);
    doc.text(`Electronically submitted & face-verified by ${employeeName}`, L + 1, y - 2);
  }
  setFont("helvetica", "normal", 9.5, COLOR_TEXT);
  doc.text(submittedDateDisplay, dateColX + 1, y - 2);

  doc.setDrawColor(COLOR_DARK_LINE[0], COLOR_DARK_LINE[1], COLOR_DARK_LINE[2]);
  doc.setLineWidth(0.45);
  doc.line(L, y, R, y);

  y += 5;
  setFont("helvetica", "bold", 10.2, COLOR_TEXT);
  doc.text("Employee Signature", L, y);
  doc.text("Date", dateColX, y);
  if (empSigMetrics) {
    setFont("helvetica", "normal", 7.8, COLOR_MUTED);
    doc.text(employeeName, L + 36, y);
  }

  y += 13;

  // ---------- 9. Section: Manager Approval ----------
  setFont("helvetica", "bold", 11.5, COLOR_BLUE);
  doc.text("Manager Approval", L, y);
  y += 8;

  const statusNorm = String(leaveRequest.status || "submitted").trim().toLowerCase();
  const isApproved = statusNorm === "approved";
  const isRejected = statusNorm === "rejected";

  drawCheckbox(doc, L + 3, y - 3.3, 4, isApproved);
  setFont("helvetica", isApproved ? "bold" : "normal", 10, COLOR_TEXT);
  doc.text("Approved", L + 10, y);

  y += 8.2;
  drawCheckbox(doc, L + 3, y - 3.3, 4, isRejected);
  setFont("helvetica", isRejected ? "bold" : "normal", 10, COLOR_TEXT);
  doc.text("Rejected", L + 10, y);

  y += 12;

  // Comments
  setFont("helvetica", "bold", 10, COLOR_TEXT);
  doc.text("Comments:", L, y);
  y += 5.5;

  const commentsText = String(leaveRequest.admin_remarks || "").trim();
  let commentsOverflowLines = [];
  if (commentsText) {
    const isLongComments = commentsText.length > 260;
    const commentsFontSize = isLongComments ? 8.5 : 9.6;
    const commentsLineStep = isLongComments ? 4.4 : 5.2;
    setFont("helvetica", "normal", commentsFontSize, COLOR_TEXT);
    const wrappedCommentsAll = doc.splitTextToSize(commentsText, contentWidth - 4);
    const maxCommentsPage1Lines = isLongComments ? 6 : 4;
    if (wrappedCommentsAll.length > maxCommentsPage1Lines) {
      commentsOverflowLines = wrappedCommentsAll.slice(maxCommentsPage1Lines - 1);
      const page1Comments = [
        ...wrappedCommentsAll.slice(0, maxCommentsPage1Lines - 1),
        "(continued on Page 2...)",
      ];
      doc.text(page1Comments, L + 2, y);
      y += Math.max(14, page1Comments.length * commentsLineStep + 5);
    } else {
      doc.text(wrappedCommentsAll, L + 2, y);
      y += Math.max(14, wrappedCommentsAll.length * commentsLineStep + 5);
    }
  } else {
    y += 16;
  }

  // Manager Signature & Date
  const reviewedByDisplay = leaveRequest.reviewed_by || "";
  const reviewedDateDisplay = leaveRequest.reviewed_at
    ? formatLeaveDisplayDate(leaveRequest.reviewed_at)
    : "";

  if (mgrSigMetrics) {
    y += 5;
    drawSignatureAboveLine(doc, mgrSigMetrics, L + 2, y, 60, 18);
  } else if (reviewedByDisplay) {
    setFont("helvetica", "normal", 9.5, COLOR_TEXT);
    doc.text(reviewedByDisplay, L + 1, y - 2);
  }
  if (reviewedDateDisplay) {
    setFont("helvetica", "normal", 9.5, COLOR_TEXT);
    doc.text(reviewedDateDisplay, dateColX + 1, y - 2);
  }

  doc.setDrawColor(COLOR_DARK_LINE[0], COLOR_DARK_LINE[1], COLOR_DARK_LINE[2]);
  doc.setLineWidth(0.45);
  doc.line(L, y, R, y);

  y += 5;
  setFont("helvetica", "bold", 10.2, COLOR_TEXT);
  doc.text("Manager Signature", L, y);
  doc.text("Date", dateColX, y);
  if (mgrSigMetrics && reviewedByDisplay) {
    setFont("helvetica", "normal", 7.8, COLOR_MUTED);
    doc.text(reviewedByDisplay, L + 34, y);
  }

  // ---------- 10. Continuation Page (only if long Reason or Comments overflowed Page 1) ----------
  if (reasonOverflowLines.length > 0 || commentsOverflowLines.length > 0) {
    doc.addPage();
    let cy = 20;
    setFont("helvetica", "bold", 13, COLOR_BLUE);
    doc.text("Absence Request — Continuation Sheet", L, cy);
    setFont("helvetica", "normal", 8.5, COLOR_MUTED);
    doc.text(`Ref: ${formatLeaveRefNo(leaveRequest.id)}  |  ${employeeName}`, R, cy, { align: "right" });
    cy += 4;
    doc.setDrawColor(COLOR_LINE[0], COLOR_LINE[1], COLOR_LINE[2]);
    doc.setLineWidth(0.3);
    doc.line(L, cy, R, cy);
    cy += 9;

    if (reasonOverflowLines.length > 0) {
      setFont("helvetica", "bold", 10, COLOR_TEXT);
      doc.text("Reason for Absence (Full Text):", L, cy);
      cy += 6;
      setFont("helvetica", "normal", 9.5, COLOR_TEXT);
      const fullReasonWrapped = doc.splitTextToSize(reasonText, contentWidth - 4);
      doc.text(fullReasonWrapped, L + 2, cy);
      cy += fullReasonWrapped.length * 5 + 10;
    }

    if (commentsOverflowLines.length > 0) {
      setFont("helvetica", "bold", 10, COLOR_TEXT);
      doc.text("Manager Comments (Full Text):", L, cy);
      cy += 6;
      setFont("helvetica", "normal", 9.5, COLOR_TEXT);
      const fullCommentsWrapped = doc.splitTextToSize(commentsText, contentWidth - 4);
      doc.text(fullCommentsWrapped, L + 2, cy);
    }
  }

  return doc;
}

export async function buildLeaveFormPdfBlobUrl(leaveRequest, person = null) {
  const doc = await createLeaveFormPdfDoc(leaveRequest, person);
  const blob = doc.output("blob");
  const blobUrl = URL.createObjectURL(blob);
  const safeName = sanitizePdfFilenamePart(
    leaveRequest.employee_name || person?.name || leaveRequest.person_id,
    "employee"
  );
  const datePart = String(leaveRequest.start_date || "leave").slice(0, 10);
  const filename = `AbsenceRequest_${safeName}_${datePart}.pdf`;
  return { blobUrl, filename, blob };
}

export async function downloadLeaveFormPdf(leaveRequest, person = null) {
  const doc = await createLeaveFormPdfDoc(leaveRequest, person);
  const safeName = sanitizePdfFilenamePart(
    leaveRequest.employee_name || person?.name || leaveRequest.person_id,
    "employee"
  );
  const datePart = String(leaveRequest.start_date || "leave").slice(0, 10);
  doc.save(`AbsenceRequest_${safeName}_${datePart}.pdf`);
}
