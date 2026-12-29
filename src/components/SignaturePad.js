// src/components/SignaturePad.js
// Touch/mouse HTML5 canvas signature pad with PNG/JPG electronic signature image upload.
// Exports normalized PNG data URLs (preserving transparency) suitable for jsPDF embedding.
import React, { useRef, useState, useEffect, useCallback } from "react";
import { FiEdit3, FiUpload, FiTrash2, FiCheck } from "react-icons/fi";

const MAX_EXPORT_WIDTH = 640;
const MAX_EXPORT_HEIGHT = 240;

export function normalizeSignatureImageFile(file) {
  return new Promise((resolve, reject) => {
    if (!file || !file.type || !/^image\/(png|jpeg|jpg|webp)$/i.test(file.type)) {
      reject(new Error("Please upload a PNG, JPG, or WEBP signature image."));
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      reject(new Error("Signature image must be smaller than 5 MB."));
      return;
    }

    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read signature image file."));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error("Invalid or corrupted signature image."));
      img.onload = () => {
        try {
          const srcW = img.naturalWidth || img.width || 400;
          const srcH = img.naturalHeight || img.height || 150;
          const scale = Math.min(1, MAX_EXPORT_WIDTH / srcW, MAX_EXPORT_HEIGHT / srcH);
          const w = Math.max(1, Math.round(srcW * scale));
          const h = Math.max(1, Math.round(srcH * scale));

          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          ctx.clearRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL("image/png"));
        } catch (err) {
          reject(new Error("Failed to process signature image."));
        }
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

export default function SignaturePad({
  value = "",
  onChange,
  defaultMode = "draw", // "draw" | "upload"
  label = "Signature",
  required = false,
  hint = "",
  height = 140,
  allowDraw = true,
  allowUpload = true,
}) {
  const [mode, setMode] = useState(() => {
    if (defaultMode === "upload" && allowUpload) return "upload";
    return allowDraw ? "draw" : "upload";
  });
  const [hasDrawnStroke, setHasDrawnStroke] = useState(false);
  const [uploadError, setUploadError] = useState("");

  const canvasRef = useRef(null);
  const drawingRef = useRef(false);
  const lastPointRef = useRef(null);
  const fileInputRef = useRef(null);
  const valueRef = useRef(value);
  valueRef.current = value;

  const setupCanvas = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const cssW = Math.max(260, Math.round(rect.width || 360));
    const cssH = height;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = cssW * dpr;
    canvas.height = cssH * dpr;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = "#111827";
    ctx.lineWidth = 2.4;

    // Redraw existing signature value onto canvas (prevents blank box after tab switch or phone rotation)
    const currentVal = valueRef.current;
    if (
      currentVal &&
      typeof currentVal === "string" &&
      currentVal.startsWith("data:image/") &&
      typeof Image !== "undefined"
    ) {
      const img = new Image();
      img.onload = () => {
        try {
          const activeCanvas = canvasRef.current;
          if (!activeCanvas) return;
          const activeCtx = activeCanvas.getContext("2d");
          if (!activeCtx) return;
          const srcW = img.naturalWidth || img.width || cssW;
          const srcH = img.naturalHeight || img.height || cssH;
          const scale = Math.min(cssW / srcW, cssH / srcH);
          const drawW = srcW * scale;
          const drawH = srcH * scale;
          const offsetX = (cssW - drawW) / 2;
          const offsetY = (cssH - drawH) / 2;
          activeCtx.clearRect(0, 0, cssW, cssH);
          activeCtx.drawImage(img, offsetX, offsetY, drawW, drawH);
        } catch (_) {}
      };
      img.src = currentVal;
    }
  }, [height]);

  useEffect(() => {
    if (mode !== "draw") return undefined;
    setupCanvas();
    let resizeTimer = null;
    const handleResize = () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (!drawingRef.current) setupCanvas();
      }, 160);
    };
    window.addEventListener("resize", handleResize);
    window.addEventListener("orientationchange", handleResize);
    return () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("orientationchange", handleResize);
    };
  }, [mode, setupCanvas]);

  const getPointerPos = (e) => {
    const canvas = canvasRef.current;
    const rect = canvas.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
  };

  const handlePointerDown = (e) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch (_) {}
    drawingRef.current = true;
    const pt = getPointerPos(e);
    lastPointRef.current = pt;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, 1.2, 0, Math.PI * 2);
    ctx.fillStyle = "#111827";
    ctx.fill();
    setHasDrawnStroke(true);
    setUploadError("");
  };

  const handlePointerMove = (e) => {
    if (!drawingRef.current) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const pt = getPointerPos(e);
    const prev = lastPointRef.current || pt;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.beginPath();
    ctx.moveTo(prev.x, prev.y);
    ctx.lineTo(pt.x, pt.y);
    ctx.stroke();
    lastPointRef.current = pt;
  };

  const exportDrawnCanvas = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dataUrl = canvas.toDataURL("image/png");
    if (typeof onChange === "function") {
      onChange(dataUrl);
    }
  };

  const handlePointerUp = (e) => {
    if (!drawingRef.current) return;
    drawingRef.current = false;
    lastPointRef.current = null;
    try {
      canvasRef.current?.releasePointerCapture(e.pointerId);
    } catch (_) {}
    exportDrawnCanvas();
  };

  const handleClear = () => {
    setUploadError("");
    setHasDrawnStroke(false);
    if (canvasRef.current) {
      const ctx = canvasRef.current.getContext("2d");
      if (ctx) ctx.clearRect(0, 0, canvasRef.current.width, canvasRef.current.height);
    }
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
    if (typeof onChange === "function") {
      onChange("");
    }
  };

  const handleFileChange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadError("");
    try {
      const dataUrl = await normalizeSignatureImageFile(file);
      if (typeof onChange === "function") {
        onChange(dataUrl);
      }
    } catch (err) {
      setUploadError(err?.message || "Could not load signature image.");
    }
  };

  return (
    <div className="space-y-2 text-left">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="text-xs sm:text-sm font-bold text-gray-800 flex items-center gap-1.5">
          <FiEdit3 className="text-[#237227]" />
          <span>
            {label}
            {required && <span className="text-red-500 ml-0.5">*</span>}
          </span>
        </label>

        <div className="flex items-center gap-1.5">
          {allowDraw && allowUpload && (
            <div className="inline-flex rounded-lg border border-gray-200 bg-gray-100 p-0.5">
              <button
                type="button"
                onClick={() => setMode("draw")}
                className={`px-2.5 py-1 rounded-md text-[11px] font-semibold border-none cursor-pointer inline-flex items-center gap-1 transition-colors ${
                  mode === "draw"
                    ? "bg-white text-[#237227] shadow-xs"
                    : "bg-transparent text-gray-600"
                }`}
              >
                <FiEdit3 className="text-[11px]" /> Draw
              </button>
              <button
                type="button"
                onClick={() => setMode("upload")}
                className={`px-2.5 py-1 rounded-md text-[11px] font-semibold border-none cursor-pointer inline-flex items-center gap-1 transition-colors ${
                  mode === "upload"
                    ? "bg-white text-[#237227] shadow-xs"
                    : "bg-transparent text-gray-600"
                }`}
              >
                <FiUpload className="text-[11px]" /> Upload
              </button>
            </div>
          )}

          {(value || hasDrawnStroke) && (
            <button
              type="button"
              onClick={handleClear}
              className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-white border border-gray-300 text-gray-700 hover:text-red-600 hover:border-red-300 cursor-pointer inline-flex items-center gap-1"
            >
              <FiTrash2 className="text-[11px]" /> Clear
            </button>
          )}
        </div>
      </div>

      {mode === "draw" ? (
        <div className="relative rounded-xl border-2 border-dashed border-gray-300 bg-white overflow-hidden">
          <canvas
            ref={canvasRef}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            style={{ width: "100%", height: `${height}px`, touchAction: "none" }}
            className="block cursor-crosshair select-none"
          />
          {/* Subtle signature baseline */}
          <div className="pointer-events-none absolute inset-x-4 bottom-5 border-b border-gray-200" />
          {!hasDrawnStroke && !value && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-gray-400">
              Sign here using your finger or mouse
            </div>
          )}
          {value && (
            <span className="pointer-events-none absolute top-2 right-2 inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-[#237227] text-[10px] font-bold">
              <FiCheck /> Signed
            </span>
          )}
        </div>
      ) : (
        <div className="rounded-xl border-2 border-dashed border-gray-300 bg-gray-50 p-3 text-center space-y-2">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            onChange={handleFileChange}
            className="hidden"
          />
          {value ? (
            <div className="flex flex-col items-center gap-2">
              <div className="w-full max-w-[320px] h-[90px] bg-white rounded-lg border border-gray-200 flex items-center justify-center p-2">
                <img
                  src={value}
                  alt="Uploaded signature preview"
                  className="max-w-full max-h-full object-contain"
                />
              </div>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-white border border-gray-300 text-gray-700 hover:bg-gray-100 cursor-pointer inline-flex items-center gap-1.5"
              >
                <FiUpload /> Change Signature Image
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="w-full py-5 px-3 rounded-lg bg-white hover:bg-emerald-50/40 border border-gray-200 text-gray-700 cursor-pointer flex flex-col items-center justify-center gap-1.5"
            >
              <FiUpload className="text-xl text-[#237227]" />
              <span className="text-xs font-bold text-gray-800">
                Upload Electronic Signature Image
              </span>
              <span className="text-[11px] text-gray-500">
                PNG (transparent recommended) or JPG • Max 5 MB
              </span>
            </button>
          )}
        </div>
      )}

      {uploadError && <p className="text-xs text-red-600 m-0">{uploadError}</p>}
      {hint && !uploadError && <p className="text-[11px] text-gray-500 m-0">{hint}</p>}
    </div>
  );
}
