// src/AdminPage/PayslipModals/generateThirteenthMonthPdf.js
// Generates single and bulk A4 PDF 13th Month Pay slips matching Multifactors Sales branding.

import jsPDF from "jspdf";
import { loadPayslipLogo } from "./generatePayslipPdf";

const COMPANY_NAME = "MULTIFACTORS SALES";
const COMPANY_ADDRESS = "0005 JUAN C. LEGASPI ST., UBALDO LAYA, ILIGAN CITY";
const COLOR_TEXT = [33, 33, 33];
const COLOR_MUTED = [95, 95, 95];
const COLOR_GREEN = [35, 114, 39];
const COLOR_LINE = [195, 205, 198];

function formatMoney(n) {
  const v = Number(n || 0);
  const sign = v < 0 ? "-" : "";
  return `${sign}PHP ${Math.abs(v).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatEmployeeCode(id) {
  if (id === null || id === undefined || id === "") return "";
  const s = String(id).trim();
  return /^\d+$/.test(s) ? `E-${s.padStart(3, "0")}` : s;
}

function drawThirteenthMonthSlip(doc, record, logo, startY = 14) {
  const pageWidth = doc.internal.pageSize.getWidth();
  const marginX = 16;
  const contentWidth = pageWidth - marginX * 2;
  let y = startY;

  // Outer card frame
  const slipHeight = 128;
  doc.setDrawColor(...COLOR_LINE);
  doc.setLineWidth(0.35);
  doc.roundedRect(marginX - 4, y - 4, contentWidth + 8, slipHeight, 2, 2);

  // Header: Logo + Title
  if (logo && logo.dataUrl) {
    const logoW = 36;
    const logoH = logoW * (logo.aspect || 0.24);
    try {
      doc.addImage(logo.dataUrl, "PNG", marginX, y, logoW, logoH);
    } catch (e) {}
  }

  doc.setTextColor(...COLOR_TEXT);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(12);
  doc.text(COMPANY_NAME, pageWidth / 2, y + 4, { align: "center" });

  doc.setFont("helvetica", "normal");
  doc.setFontSize(7.5);
  doc.setTextColor(...COLOR_MUTED);
  doc.text(COMPANY_ADDRESS, pageWidth / 2, y + 8.5, { align: "center" });

  doc.setFont("helvetica", "bold");
  doc.setFontSize(10.5);
  doc.setTextColor(...COLOR_GREEN);
  doc.text(`13TH MONTH PAY SLIP — ${record.year}`, pageWidth / 2, y + 14.5, { align: "center" });

  y += 18;
  doc.setDrawColor(...COLOR_LINE);
  doc.line(marginX, y, marginX + contentWidth, y);
  y += 5;

  // Employee Details Row
  doc.setFontSize(8.5);
  doc.setTextColor(...COLOR_MUTED);
  doc.setFont("helvetica", "normal");
  doc.text("Employee:", marginX, y);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(...COLOR_TEXT);
  doc.text(`${record.name} (${formatEmployeeCode(record.personId)})`, marginX + 19, y);

  doc.setFont("helvetica", "normal");
  doc.setTextColor(...COLOR_MUTED);
  doc.text("Coverage:", marginX + contentWidth / 2 + 4, y);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(...COLOR_TEXT);
  doc.text(record.cutoffLabel || `Jan 1 – Dec 31, ${record.year}`, marginX + contentWidth / 2 + 23, y);

  y += 5;
  doc.setFont("helvetica", "normal");
  doc.setTextColor(...COLOR_MUTED);
  doc.text("Department:", marginX, y);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(...COLOR_TEXT);
  doc.text(String(record.department || "Unassigned"), marginX + 19, y);

  doc.setFont("helvetica", "normal");
  doc.setTextColor(...COLOR_MUTED);
  doc.text("Months / Days:", marginX + contentWidth / 2 + 4, y);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(...COLOR_TEXT);
  doc.text(
    `${record.monthsWorked || 0} mo(s) · ${Number(record.totalDaysPresent || 0).toFixed(1)} day(s)`,
    marginX + contentWidth / 2 + 28,
    y
  );

  y += 5;
  doc.setDrawColor(...COLOR_LINE);
  doc.line(marginX, y, marginX + contentWidth, y);
  y += 4.5;

  // 2-Column 12-Month Breakdown Table (Jan-Jun | Jul-Dec)
  const colGap = 8;
  const halfW = (contentWidth - colGap) / 2;
  const breakdown = Array.isArray(record.monthlyBreakdown) ? record.monthlyBreakdown : [];

  const drawTableHeader = (x, headerY) => {
    doc.setFillColor(243, 246, 244);
    doc.rect(x, headerY - 3.2, halfW, 5.2, "F");
    doc.setFont("helvetica", "bold");
    doc.setFontSize(7.5);
    doc.setTextColor(...COLOR_TEXT);
    doc.text("Month", x + 2, headerY);
    doc.text("Days", x + 31, headerY, { align: "right" });
    doc.text("Basic Pay", x + halfW - 2, headerY, { align: "right" });
  };

  drawTableHeader(marginX, y);
  drawTableHeader(marginX + halfW + colGap, y);
  y += 4.6;

  const drawCellRow = (x, rowY, row) => {
    doc.setTextColor(...COLOR_TEXT);
    doc.text(String(row.monthName || row.shortName || ""), x + 2, rowY);
    doc.setTextColor(...COLOR_MUTED);
    doc.text(row.daysPresent ? Number(row.daysPresent).toFixed(1) : "-", x + 31, rowY, {
      align: "right",
    });
    doc.setTextColor(...COLOR_TEXT);
    doc.text(row.basicPay ? formatMoney(row.basicPay) : "-", x + halfW - 2, rowY, {
      align: "right",
    });
  };

  doc.setFont("helvetica", "normal");
  doc.setFontSize(7.8);
  for (let i = 0; i < 6; i++) {
    const left = breakdown[i] || { shortName: "", daysPresent: 0, basicPay: 0 };
    const right = breakdown[i + 6] || { shortName: "", daysPresent: 0, basicPay: 0 };

    drawCellRow(marginX, y, left);
    drawCellRow(marginX + halfW + colGap, y, right);
    y += 4.8;
  }

  y += 1.5;
  doc.setDrawColor(...COLOR_LINE);
  doc.line(marginX, y, marginX + contentWidth, y);
  y += 5;

  // Totals Summary Box
  doc.setFontSize(8.5);
  doc.setFont("helvetica", "normal");
  doc.setTextColor(...COLOR_MUTED);
  doc.text("Total Basic Salary Earned (No Late Deductions):", marginX, y);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(...COLOR_TEXT);
  doc.text(formatMoney(record.totalBasicSalary), marginX + contentWidth, y, { align: "right" });

  if (Number(record.adjustment || 0) !== 0) {
    y += 4.6;
    doc.setFont("helvetica", "normal");
    doc.setTextColor(...COLOR_MUTED);
    const noteSuffix = record.adjustmentNote ? ` (${record.adjustmentNote})` : "";
    doc.text(`Adjustment${noteSuffix}:`, marginX, y);
    doc.setFont("helvetica", "bold");
    doc.setTextColor(...COLOR_TEXT);
    doc.text(formatMoney(record.adjustment), marginX + contentWidth, y, { align: "right" });
  }

  y += 5.5;
  doc.setFillColor(236, 247, 238);
  doc.roundedRect(marginX, y - 4, contentWidth, 9, 1.5, 1.5, "F");
  doc.setFont("helvetica", "bold");
  doc.setFontSize(10);
  doc.setTextColor(...COLOR_GREEN);
  doc.text("NET 13TH MONTH PAY (Total Basic Salary ÷ 12):", marginX + 3, y + 1.8);
  doc.setFontSize(11);
  doc.text(formatMoney(record.thirteenthMonthPay), marginX + contentWidth - 3, y + 1.8, {
    align: "right",
  });

  // Footer: DOLE note + Signatures
  y += 11;
  doc.setFont("helvetica", "italic");
  doc.setFontSize(7);
  doc.setTextColor(...COLOR_MUTED);
  doc.text(
    "Computed per PD 851 (Total Basic Salary Earned ÷ 12; excludes OT, holiday premiums, late fees & gov't deductions).",
    marginX,
    y
  );

  y += 12;
  doc.setDrawColor(120, 120, 120);
  doc.line(marginX, y, marginX + 58, y);
  doc.line(marginX + contentWidth - 58, y, marginX + contentWidth, y);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(7.5);
  doc.setTextColor(...COLOR_TEXT);
  doc.text("Received by (Employee Signature & Date)", marginX, y + 3.8);
  doc.text("Approved / Released by (HR / Admin)", marginX + contentWidth - 58, y + 3.8);
}

export async function generateSingleThirteenthMonthPdf(record) {
  if (!record) return;
  const logo = await loadPayslipLogo();
  const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  drawThirteenthMonthSlip(doc, record, logo, 16);

  // Dashed cut line + Company Copy on bottom half
  doc.setDrawColor(180, 180, 180);
  doc.setLineDashPattern([2, 2], 0);
  doc.line(10, 148.5, 200, 148.5);
  doc.setLineDashPattern([], 0);

  drawThirteenthMonthSlip(doc, record, logo, 158);

  const safeName = String(record.name || "employee").replace(/[^a-z0-9_-]/gi, "_");
  doc.save(`13th_Month_Payslip_${record.year}_${safeName}.pdf`);
}

export async function generateBulkThirteenthMonthPdf(records = [], year = 2027) {
  if (!Array.isArray(records) || records.length === 0) return;
  const logo = await loadPayslipLogo();
  const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });

  records.forEach((rec, index) => {
    const slotOnPage = index % 2;
    if (index > 0 && slotOnPage === 0) {
      doc.addPage();
    }
    if (slotOnPage === 0) {
      drawThirteenthMonthSlip(doc, rec, logo, 16);
    } else {
      doc.setDrawColor(180, 180, 180);
      doc.setLineDashPattern([2, 2], 0);
      doc.line(10, 148.5, 200, 148.5);
      doc.setLineDashPattern([], 0);
      drawThirteenthMonthSlip(doc, rec, logo, 158);
    }
  });

  doc.save(`13th_Month_Payslips_${year}_All.pdf`);
}
