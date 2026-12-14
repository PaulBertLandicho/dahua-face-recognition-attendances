import React, { useEffect, useState, useCallback, useMemo, useRef } from "react";
import { useLoading } from "../LoadingContext";
import { supabase } from "../mysqlClient";
import * as XLSX from "xlsx";
import Swal from "sweetalert2";
import {
  formatAttendanceDateTime,
} from "../utils/attendanceTime";
import { getStoredSession } from "../utils/authSession";
import {
  fetchFieldAttendancePage,
  fetchFieldAttendanceDays,
  fetchFieldAttendanceDayCards,
  fetchFieldAttendanceExport,
} from "../utils/attendanceApi";
import {
  FiSearch,
  FiDownload,
  FiRefreshCw,
  FiX,
  FiMapPin,
  FiExternalLink,
  FiCamera,
  FiClock,
  FiEye,
  FiGrid,
  FiList,
  FiCheckCircle,
  FiAlertTriangle,
  FiUsers,
  FiUserCheck,
  FiRotateCw,
  FiFileText,
  FiChevronDown,
  FiChevronRight,
  FiCalendar,
} from "react-icons/fi";

const OFFLINE_UNVERIFIED_TAG = "[OFFLINE-UNVERIFIED - Pending Review]";

function isOfflineUnverifiedNote(notes) {
  return typeof notes === "string" && notes.includes(OFFLINE_UNVERIFIED_TAG);
}

function formatOfflineReviewedNote(notes, reviewerName = "Staff") {
  const remaining = String(notes || "")
    .split("|")
    .map((part) => part.trim())
    .filter((part) => part && !/^\[offline-unverified/i.test(part));
  const reviewedTag = `[OFFLINE-REVIEWED by ${reviewerName}]`;
  return remaining.length > 0 ? `${reviewedTag} | ${remaining.join(" | ")}` : reviewedTag;
}

function getLocalTodayKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function shiftDateKey(dateKey, deltaDays) {
  const parts = String(dateKey || "").split("-").map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return "";
  const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function formatDayGroupHeading(dateKey) {
  if (!dateKey || dateKey === "unknown") {
    return {
      label: "Unknown Date",
      badge: null,
      monthShort: "---",
      dayNum: "?",
      weekday: "Unknown Date",
      year: "",
    };
  }
  const todayKey = getLocalTodayKey();
  const yesterdayKey = shiftDateKey(todayKey, -1);
  const parts = dateKey.split("-").map(Number);
  let label = dateKey;
  let monthShort = "---";
  let dayNum = "";
  let weekday = dateKey;
  let year = "";
  if (parts.length === 3 && !parts.some(Number.isNaN)) {
    const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
    label = new Intl.DateTimeFormat("en-US", {
      weekday: "long",
      month: "long",
      day: "numeric",
      year: "numeric",
      timeZone: "UTC",
    }).format(dt);
    monthShort = new Intl.DateTimeFormat("en-US", {
      month: "short",
      timeZone: "UTC",
    })
      .format(dt)
      .toUpperCase();
    dayNum = String(parts[2]).padStart(2, "0");
    weekday = new Intl.DateTimeFormat("en-US", {
      weekday: "long",
      timeZone: "UTC",
    }).format(dt);
    year = String(parts[0]);
  }
  let badge = null;
  if (dateKey === todayKey) badge = "Today";
  else if (dateKey === yesterdayKey) badge = "Yesterday";
  return { label, badge, monthShort, dayNum, weekday, year };
}

// Formatter matching GPS Camera timestamp overlay (e.g. 10.30.2026 06:09 PM)
function formatOverlayDateTime(dateStr) {
  if (!dateStr) return "";
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return dateStr;
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const year = d.getFullYear();
  let hours = d.getHours();
  const minutes = String(d.getMinutes()).padStart(2, "0");
  const ampm = hours >= 12 ? "PM" : "AM";
  hours = hours % 12;
  hours = hours ? hours : 12;
  const strHours = String(hours).padStart(2, "0");
  return `${month}.${day}.${year} ${strHours}:${minutes} ${ampm}`;
}

// Formatter for overlay coordinates (e.g. 8.47340, 124.63770)
function formatOverlayCoords(point) {
  if (!point || !point.includes(",")) return point || "No GPS Coordinates";
  const parts = point.split(",").map((s) => s.trim());
  const lat = Number(parts[0]);
  const lng = Number(parts[1]);
  if (isNaN(lat) || isNaN(lng)) return point;
  return `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
}

// Helper to rotate an image to permanent orientation via HTML5 canvas
function rotateImageBase64(imageSrc, degrees) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d");
        const angle = (degrees * Math.PI) / 180;
        const is90or270 = degrees % 180 !== 0;

        canvas.width = is90or270 ? img.height : img.width;
        canvas.height = is90or270 ? img.width : img.height;

        ctx.translate(canvas.width / 2, canvas.height / 2);
        ctx.rotate(angle);
        ctx.drawImage(img, -img.width / 2, -img.height / 2);

        const dataUrl = canvas.toDataURL("image/jpeg", 0.9);
        resolve(dataUrl);
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = (err) => reject(err);
    img.src = imageSrc;
  });
}

// Global in-memory cache for reverse-geocoded addresses to avoid duplicate network requests
const geocodeCache = new Map();

// Helper hook to resolve coordinates into structured site location info
function useSiteLocation(coords) {
  const [locationInfo, setLocationInfo] = useState(() => {
    if (!coords || !coords.includes(",")) {
      return {
        shortName: "Field Site Location",
        landmark: "FIELD SITE LOCATION",
        fullAddress: "",
      };
    }
    const trimmed = coords.trim();
    return (
      geocodeCache.get(trimmed) || {
        shortName: "Detecting site location...",
        landmark: "FIELD SITE LOCATION",
        fullAddress: "",
      }
    );
  });

  useEffect(() => {
    if (!coords || !coords.includes(",")) {
      setLocationInfo({
        shortName: "Field Site Location",
        landmark: "FIELD SITE LOCATION",
        fullAddress: "",
      });
      return;
    }

    const trimmed = coords.trim();
    if (geocodeCache.has(trimmed)) {
      setLocationInfo(geocodeCache.get(trimmed));
      return;
    }

    const [lat, lng] = trimmed.split(",").map((s) => s.trim());
    if (!lat || !lng || isNaN(Number(lat)) || isNaN(Number(lng))) {
      setLocationInfo({
        shortName: "Field Site Location",
        landmark: "FIELD SITE LOCATION",
        fullAddress: "",
      });
      return;
    }

    let isMounted = true;
    const fetchLocationName = async () => {
      try {
        const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}&zoom=16&addressdetails=1`;
        const res = await fetch(url, {
          headers: {
            Accept: "application/json",
            "Accept-Language": "en",
          },
        });

        if (res.ok) {
          const data = await res.json();
          const addr = data?.address || {};
          const landmarkPart =
            addr.amenity ||
            addr.shop ||
            addr.building ||
            addr.school ||
            addr.hospital ||
            addr.office ||
            addr.commercial ||
            addr.retail ||
            addr.road ||
            addr.neighbourhood ||
            addr.suburb;

          const parts = [
            landmarkPart,
            addr.city || addr.town || addr.municipality || addr.village,
            addr.province || addr.state,
          ].filter(Boolean);

          const shortName = parts.length
            ? [...new Set(parts)].join(", ")
            : data?.display_name
            ? data.display_name.split(",").slice(0, 3).join(",")
            : `Site (${Number(lat).toFixed(4)}, ${Number(lng).toFixed(4)})`;

          const landmark = (landmarkPart || shortName || "FIELD SITE LOCATION").toUpperCase();
          const fullAddress = data?.display_name || shortName;

          const result = { shortName, landmark, fullAddress };
          geocodeCache.set(trimmed, result);
          if (isMounted) setLocationInfo(result);
        } else {
          const fallback = `Site (${Number(lat).toFixed(4)}, ${Number(lng).toFixed(4)})`;
          const result = { shortName: fallback, landmark: fallback.toUpperCase(), fullAddress: fallback };
          geocodeCache.set(trimmed, result);
          if (isMounted) setLocationInfo(result);
        }
      } catch (err) {
        const fallback = `Site (${Number(lat).toFixed(4)}, ${Number(lng).toFixed(4)})`;
        const result = { shortName: fallback, landmark: fallback.toUpperCase(), fullAddress: fallback };
        geocodeCache.set(trimmed, result);
        if (isMounted) setLocationInfo(result);
      }
    };

    fetchLocationName();

    return () => {
      isMounted = false;
    };
  }, [coords]);

  return locationInfo;
}

// Field Attendance Card Component (Renders 1 card per punch: single employee or group)
function FieldAttendanceCard({ card, index, openPhotoModal, persons, onMarkReviewed }) {
  const isGroup = card.members && card.members.length > 1;
  const isTimeIn = card.event === "time-in";
  const photoSrc = card.photo;
  const siteLocationInfo = useSiteLocation(card.point);
  const siteLocationName = siteLocationInfo?.shortName || "Detecting site location...";

  // Extract separate lat and long
  let lat = "";
  let lng = "";
  if (card.point && card.point.includes(",")) {
    const parts = card.point.split(",").map((s) => s.trim());
    lat = parts[0] || "";
    lng = parts[1] || "";
  }

  const mapsUrl = card.point
    ? `https://www.google.com/maps?q=${encodeURIComponent(card.point)}`
    : null;

  // Enrich members with persons data (avatar, name, department)
  const memberDetails = (card.members || []).map((m) => {
    const p = persons.find((x) => String(x.id) === String(m.person_id)) || {};
    return {
      ...m,
      name: m.name || p.name || `Employee #${m.person_id}`,
      department: m.department || p.department || "General",
      registration_photo: p.registration_photo || null,
    };
  });

  const unverifiedMembers = (card.members || []).filter((m) => isOfflineUnverifiedNote(m.notes));
  const isOfflineUnverified = unverifiedMembers.length > 0 || isOfflineUnverifiedNote(card.notes);

  const memberNames = memberDetails.map((m) => m.name).join(", ");
  const uniqueDepts = Array.from(new Set(memberDetails.map((m) => m.department))).join(", ");
  const displayTitle = `${memberNames} — ${isTimeIn ? "Time In" : "Time Out"} Store Proof`;

  return (
    <div className="bg-white rounded-2xl border border-gray-200/90 shadow-sm hover:shadow-md transition-all overflow-hidden flex flex-col justify-between group">
      <div>
        {/* Cover Image Container (16:10 aspect ratio) */}
        <div
          className="relative aspect-[16/10] overflow-hidden bg-gray-950 cursor-pointer"
          onClick={() =>
            openPhotoModal(photoSrc, displayTitle, card, siteLocationInfo, memberDetails)
          }
        >
          {photoSrc ? (
            <img
              src={photoSrc}
              alt="Store proof"
              className="w-full h-full object-cover"
            />
          ) : (
            <div className="w-full h-full flex flex-col items-center justify-center text-gray-500">
              <FiCamera className="text-3xl mb-1 text-gray-400" />
              <span className="text-xs">No Store Image</span>
            </div>
          )}

          {/* Top Left Overlay: Event Badge (TIME IN / TIME OUT) */}
          <div className="absolute top-3 left-3 z-10 flex items-center gap-1.5">
            {isTimeIn ? (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-extrabold uppercase tracking-wider bg-emerald-500 text-white shadow-md">
                <span className="w-2 h-2 rounded-full bg-white animate-pulse"></span>
                TIME IN
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-extrabold uppercase tracking-wider bg-blue-600 text-white shadow-md">
                <span className="w-2 h-2 rounded-full bg-white"></span>
                TIME OUT
              </span>
            )}
          </div>

          {/* Top Right Overlay: Sequence & Group Badge */}
          <div className="absolute top-3 right-3 z-10 flex items-center gap-1.5">
            {isGroup && (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-[#237227]/90 text-white backdrop-blur-md shadow-sm">
                <FiUsers className="text-[10px]" />
                <span>Group ({card.members.length})</span>
              </span>
            )}
            <span className="inline-block px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-black/60 text-white backdrop-blur-md shadow-sm font-mono">
              #{index + 1}
            </span>
          </div>
        </div>

        {/* Card Body */}
        <div className="p-4 flex flex-col gap-3">
          {/* Employee Header (Avatar + Name + Site Location Name) */}
          <div className="flex items-start gap-3">
            {isGroup ? (
              /* Overlapping Avatars for Group */
              <div className="flex -space-x-2.5 overflow-hidden flex-shrink-0 pt-0.5">
                {memberDetails.slice(0, 4).map((m, mIdx) =>
                  m.registration_photo ? (
                    <img
                      key={m.id || mIdx}
                      src={m.registration_photo}
                      alt={m.name}
                      title={m.name}
                      className="inline-block w-10 h-10 rounded-full object-cover ring-2 ring-white shadow-sm"
                    />
                  ) : (
                    <div
                      key={m.id || mIdx}
                      title={m.name}
                      className="inline-flex items-center justify-center w-10 h-10 rounded-full bg-[#e8f5e9] text-[#237227] font-bold text-xs ring-2 ring-white shadow-sm"
                    >
                      {m.name.charAt(0)}
                    </div>
                  )
                )}
                {memberDetails.length > 4 && (
                  <div className="inline-flex items-center justify-center w-10 h-10 rounded-full bg-gray-200 text-gray-700 font-bold text-xs ring-2 ring-white shadow-sm">
                    +{memberDetails.length - 4}
                  </div>
                )}
              </div>
            ) : (
              /* Single Avatar for Individual */
              memberDetails[0]?.registration_photo ? (
                <img
                  src={memberDetails[0].registration_photo}
                  alt={memberDetails[0].name}
                  className="w-10 h-10 rounded-full object-cover border border-gray-200 shadow-sm flex-shrink-0"
                />
              ) : (
                <div className="w-10 h-10 rounded-full bg-[#e8f5e9] text-[#237227] font-bold flex items-center justify-center text-sm shadow-sm flex-shrink-0">
                  {(memberDetails[0]?.name || "E").charAt(0)}
                </div>
              )
            )}

            <div className="min-w-0 flex-1">
              <div className="font-bold text-gray-900 text-sm leading-tight flex items-center gap-1">
                <span className="truncate" title={memberNames}>
                  {memberNames}
                </span>
                {isOfflineUnverified ? (
                  <FiAlertTriangle
                    className="text-amber-500 text-xs flex-shrink-0"
                    title="Offline Unverified — Pending Review"
                  />
                ) : (
                  <FiCheckCircle
                    className="text-emerald-600 text-xs flex-shrink-0"
                    title={isGroup ? "Verified Group Attendance" : "Verified Attendance"}
                  />
                )}
              </div>

              {/* Site Location Name with Pin */}
              <div className="text-xs text-gray-500 flex items-center gap-1 mt-1 font-medium">
                <FiMapPin className="text-[#237227] text-xs flex-shrink-0" />
                <span className="truncate" title={siteLocationName}>
                  {siteLocationName}
                </span>
              </div>
            </div>
          </div>

          {isOfflineUnverified && (
            <div className="flex items-center justify-between gap-2 text-xs bg-amber-50 px-2.5 py-1.5 rounded-lg border border-amber-200">
              <span className="inline-flex items-center gap-1 text-[11px] font-bold text-amber-800">
                <FiAlertTriangle className="text-amber-600 shrink-0" />
                Offline Unverified (Pending Review)
              </span>
              {typeof onMarkReviewed === "function" && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onMarkReviewed(
                      unverifiedMembers.length > 0 ? unverifiedMembers : [card],
                      memberNames
                    );
                  }}
                  className="px-2 py-0.5 rounded bg-amber-600 hover:bg-amber-700 text-white text-[10px] font-bold border-none cursor-pointer transition-colors shrink-0"
                >
                  Mark Reviewed
                </button>
              )}
            </div>
          )}

          {/* Group Partner Chips */}
          {isGroup && (
            <div className="flex flex-wrap gap-1.5 pt-0.5">
              {memberDetails.map((m) => (
                <span
                  key={m.id || m.person_id}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-gray-100 text-gray-800 border border-gray-200"
                >
                  <FiUserCheck className="text-[10px] text-[#237227]" />
                  <span>{m.name}</span>
                </span>
              ))}
            </div>
          )}

          {/* Detailed Labels & Metadata */}
          <div className="space-y-2 pt-1 border-t border-gray-100">
            {/* Date & Time */}
            <div className="flex items-center justify-between text-xs bg-gray-50 px-2.5 py-1.5 rounded-lg border border-gray-100">
              <span className="text-gray-500 font-semibold flex items-center gap-1">
                <FiClock className="text-gray-400 text-xs" /> Date & Time:
              </span>
              <span className="font-semibold text-gray-800 text-[11px]">
                {card.device_time
                  ? formatAttendanceDateTime(card.device_time)
                  : "N/A"}
              </span>
            </div>

            {/* Coordinates: Longitude & Latitude */}
            <div className="flex flex-col gap-1 text-xs bg-gray-50 px-2.5 py-1.5 rounded-lg border border-gray-100">
              <div className="flex items-center justify-between">
                <span className="text-gray-500 font-semibold text-[11px]">
                  Coordinates:
                </span>
                <span className="text-[10px] text-gray-400 font-mono">WGS84</span>
              </div>
              <div className="flex items-center justify-between font-mono text-[11px] text-gray-700">
                <span>
                  <strong className="text-gray-900 font-sans">Lat:</strong>{" "}
                  {lat ? Number(lat).toFixed(6) : "N/A"}
                </span>
                <span>
                  <strong className="text-gray-900 font-sans">Long:</strong>{" "}
                  {lng ? Number(lng).toFixed(6) : "N/A"}
                </span>
              </div>
            </div>

            {/* Description / Store Note */}
            {card.notes && (
              <div
                className={`flex items-start gap-1.5 text-xs px-2.5 py-1.5 rounded-lg border ${
                  isOfflineUnverified
                    ? "bg-amber-50/60 border-amber-100"
                    : "bg-emerald-50/60 border-emerald-100"
                }`}
              >
                <FiFileText
                  className={`${
                    isOfflineUnverified ? "text-amber-700" : "text-emerald-700"
                  } text-xs mt-0.5 shrink-0`}
                />
                <span className="text-[11px] text-gray-700 italic break-words line-clamp-2">
                  <strong
                    className={`${
                      isOfflineUnverified ? "text-amber-900" : "text-emerald-900"
                    } not-italic font-semibold`}
                  >
                    Note:
                  </strong>{" "}
                  {card.notes}
                </span>
              </div>
            )}

            {/* Department & Method */}
            <div className="flex items-center justify-between text-xs pt-0.5">
              <span
                className="inline-block px-2 py-0.5 rounded text-[11px] font-semibold bg-gray-100 text-gray-700 truncate max-w-[170px]"
                title={uniqueDepts}
              >
                {uniqueDepts || "General"}
              </span>
              <span className="text-gray-400 text-[11px]">
                {isGroup
                  ? `field-site (${card.members.length} partners)`
                  : (card.method || "field-site")}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Card Footer Actions */}
      <div className="p-3 px-4 bg-[#fafbfa] border-t border-gray-100 flex items-center justify-between gap-2">
        {mapsUrl ? (
          <a
            href={mapsUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold text-blue-600 bg-blue-50 hover:bg-blue-100 border border-blue-200 transition-colors"
          >
            <FiMapPin className="text-xs" />
            <span>Google Maps</span>
            <FiExternalLink className="text-[10px]" />
          </a>
        ) : (
          <span className="text-xs text-gray-400 italic">No GPS</span>
        )}

        <button
          type="button"
          onClick={() =>
            openPhotoModal(photoSrc, displayTitle, card, siteLocationInfo, memberDetails)
          }
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold text-[#237227] bg-[#f0f7f0] hover:bg-[#e0efe0] border border-[#c3e3c3] cursor-pointer transition-colors"
        >
          <FiEye className="text-xs" />
          <span>View Proof</span>
        </button>
      </div>
    </div>
  );
}

// High-Resolution Fullscreen Photo Overlay Lightbox Modal
function PhotoOverlayModal({ photoModal, onClose, onUpdatePhoto }) {
  const [rotation, setRotation] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [saving, setSaving] = useState(false);
  const [skipTransition, setSkipTransition] = useState(false);
  const [currentSrc, setCurrentSrc] = useState(photoModal.src);
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 });
  const [imgError, setImgError] = useState(false);
  const imageViewportRef = useRef(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const resolvedLocation = useSiteLocation(photoModal.record?.point);

  useEffect(() => {
    setCurrentSrc(photoModal.src);
    setRotation(0);
    setZoom(1);
    setImgError(false);
  }, [photoModal.src]);

  // Measure available fullscreen viewport area so small images scale up cleanly
  useEffect(() => {
    const el = imageViewportRef.current;
    if (!el) return;

    const updateViewport = () => {
      setViewportSize({
        width: el.clientWidth,
        height: el.clientHeight,
      });
    };

    updateViewport();

    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(updateViewport);
      observer.observe(el);
      return () => observer.disconnect();
    }

    window.addEventListener("resize", updateViewport);
    return () => window.removeEventListener("resize", updateViewport);
  }, []);

  // Lock page scroll and allow Escape to close fullscreen viewer
  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const handleKeyDown = (e) => {
      if (e.key === "Escape") {
        onCloseRef.current?.();
      }
    };
    window.addEventListener("keydown", handleKeyDown);

    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  // Mouse wheel scroll to zoom in & zoom out
  useEffect(() => {
    const el = imageViewportRef.current;
    if (!el) return;

    const handleWheel = (e) => {
      e.preventDefault();
      setZoom((prevZoom) => {
        // e.deltaY < 0 is scroll up (zoom in), e.deltaY > 0 is scroll down (zoom out)
        const step = 0.2;
        let nextZoom = e.deltaY < 0 ? prevZoom + step : prevZoom - step;
        if (nextZoom < 1) nextZoom = 1;
        if (nextZoom > 4) nextZoom = 4;
        return Number(nextZoom.toFixed(2));
      });
    };

    el.addEventListener("wheel", handleWheel, { passive: false });
    return () => el.removeEventListener("wheel", handleWheel);
  }, []);

  const landmark =
    resolvedLocation?.landmark ||
    photoModal.locationInfo?.landmark ||
    (photoModal.locationName ? photoModal.locationName.toUpperCase() : "FIELD SITE LOCATION");
  const fullAddress =
    resolvedLocation?.fullAddress ||
    photoModal.locationInfo?.fullAddress ||
    photoModal.locationName ||
    "";
  const formattedDateTime = formatOverlayDateTime(photoModal.record?.device_time);
  const formattedCoords = formatOverlayCoords(photoModal.record?.point);
  const isTimeIn = photoModal.record?.event === "time-in";
  const mapsUrl = photoModal.record?.point
    ? `https://www.google.com/maps?q=${encodeURIComponent(photoModal.record.point)}`
    : null;

  const normalizedRotation = ((rotation % 360) + 360) % 360;
  const isRotated90 = normalizedRotation % 180 !== 0;

  // Consistent 3:4 portrait proof frame size (same as standard 240x320 field proof)
  const PROOF_ASPECT_W = 3;
  const PROOF_ASPECT_H = 4;

  let frameW = null;
  let frameH = null;
  if (viewportSize.width > 0 && viewportSize.height > 0) {
    const fitScale = Math.min(
      viewportSize.width / PROOF_ASPECT_W,
      viewportSize.height / PROOF_ASPECT_H
    );
    const baseW = Math.max(1, Math.round(PROOF_ASPECT_W * fitScale));
    const baseH = Math.max(1, Math.round(PROOF_ASPECT_H * fitScale));
    frameW = Math.max(1, Math.round(baseW * zoom));
    frameH = Math.max(1, Math.round(baseH * zoom));
  }

  const imgW = frameW && frameH ? (isRotated90 ? frameH : frameW) : null;
  const imgH = frameW && frameH ? (isRotated90 ? frameW : frameH) : null;

  // Handle Save Rotated Photo Position (Keeps photo completely steady with zero visual jumps)
  const handleSavePosition = async () => {
    if (normalizedRotation === 0) return;
    try {
      setSaving(true);
      const rotatedBase64 = await rotateImageBase64(currentSrc, normalizedRotation);

      // Preload image into memory so it renders instantly without flicker
      const preImg = new Image();
      preImg.src = rotatedBase64;
      if (preImg.decode) {
        await preImg.decode().catch(() => {});
      }

      // Determine target database IDs (all member IDs if group, or single record ID)
      const targetIds =
        photoModal.memberDetails && photoModal.memberDetails.length > 0
          ? photoModal.memberDetails.map((m) => m.id).filter(Boolean)
          : [photoModal.record?.id].filter(Boolean);

      if (onUpdatePhoto) {
        await onUpdatePhoto(rotatedBase64, targetIds);
      }

      // Freeze transform transition so the image stays rock-steady without spinning back
      setSkipTransition(true);
      setCurrentSrc(rotatedBase64);
      setRotation(0);

      // Restore transition for future manual user rotates
      requestAnimationFrame(() => {
        setTimeout(() => setSkipTransition(false), 60);
      });
    } catch (err) {
      console.error("Error saving rotated position:", err);
      Swal.fire({
        icon: "error",
        title: "Save Failed",
        text: err.message || "Could not save rotated image.",
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[10000] w-screen h-screen bg-black flex flex-col overflow-hidden"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full h-full flex flex-col bg-neutral-950 overflow-hidden"
      >
        {/* Fullscreen Top Bar */}
        <div className="flex items-center justify-between gap-3 px-4 sm:px-6 py-2.5 sm:py-3 bg-white border-b border-gray-200 shrink-0 z-30">
          <div className="flex items-center gap-2.5 min-w-0 pr-2">
            <h3 className="font-bold text-gray-900 text-sm sm:text-base m-0 truncate">
              {photoModal.title || "Store Image Proof"}
            </h3>
            <span
              className={`text-[10px] font-extrabold uppercase px-2.5 py-0.5 rounded-full flex-shrink-0 ${
                isTimeIn
                  ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                  : "bg-blue-50 text-blue-700 border border-blue-200"
              }`}
            >
              {isTimeIn ? "Time In" : "Time Out"}
            </span>
          </div>

          <div className="flex items-center gap-2 flex-shrink-0">
            {/* Zoom Controls */}
            <div className="hidden sm:inline-flex items-center rounded-xl bg-gray-100 border border-gray-200 overflow-hidden">
              <button
                type="button"
                onClick={() => setZoom((z) => Math.max(1, Number((z - 0.25).toFixed(2))))}
                disabled={zoom <= 1}
                title="Zoom out"
                className="px-2 py-1.5 text-xs font-bold text-gray-700 hover:bg-gray-200 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer bg-transparent border-none"
              >
                −
              </button>
              <button
                type="button"
                onClick={() => setZoom(1)}
                title="Reset zoom to 100%"
                className="px-2 py-1.5 text-xs font-bold text-gray-700 hover:bg-gray-200 cursor-pointer bg-transparent border-none min-w-[46px]"
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.min(4, Number((z + 0.25).toFixed(2))))}
                disabled={zoom >= 4}
                title="Zoom in"
                className="px-2 py-1.5 text-xs font-bold text-gray-700 hover:bg-gray-200 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer bg-transparent border-none"
              >
                +
              </button>
            </div>

            {zoom > 1 && (
              <button
                type="button"
                onClick={() => setZoom(1)}
                title="Reset zoom to 100%"
                className="sm:hidden px-2.5 py-1.5 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs font-bold transition-colors cursor-pointer border border-gray-200 flex items-center gap-1"
              >
                <span>{Math.round(zoom * 100)}%</span>
                <span className="text-[10px] text-gray-400 font-normal">Reset</span>
              </button>
            )}

            {/* Rotate Button (No degree text) */}
            <button
              type="button"
              onClick={() => setRotation((r) => r + 90)}
              title="Rotate image 90° clockwise"
              className="px-3 py-1.5 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer border border-gray-200"
            >
              <FiRotateCw className="text-xs" />
              <span>Rotate</span>
            </button>

            {/* Save Button (Appears when rotated) */}
            {normalizedRotation !== 0 && (
              <button
                type="button"
                onClick={handleSavePosition}
                disabled={saving}
                title="Save rotated image permanently"
                className="px-4 py-1.5 rounded-xl bg-[#237227] hover:bg-[#1a541c] text-white text-xs font-bold transition-all cursor-pointer shadow-sm active:scale-[0.98] disabled:opacity-50 border-none"
              >
                {saving ? "Saving..." : "Save"}
              </button>
            )}

            {mapsUrl && (
              <a
                href={mapsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="px-3 py-1.5 rounded-xl bg-blue-50 hover:bg-blue-100 text-blue-700 text-xs font-bold flex items-center gap-1.5 transition-colors border border-blue-200"
              >
                <FiMapPin className="text-xs" />
                <span className="hidden sm:inline">Google Maps</span>
                <FiExternalLink className="text-[10px]" />
              </a>
            )}

            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="w-9 h-9 rounded-full bg-gray-100 hover:bg-gray-200 text-gray-600 flex items-center justify-center text-lg font-bold transition-colors cursor-pointer border border-gray-200"
            >
              ×
            </button>
          </div>
        </div>

        {/* Fullscreen Image Viewport with Mouse Wheel Zoom */}
        <div
          ref={imageViewportRef}
          onClick={(e) => {
            if (e.target === imageViewportRef.current && zoom === 1) {
              onClose();
            }
          }}
          className="relative flex-1 w-full min-h-0 bg-neutral-950 flex overflow-auto select-none"
          title="Scroll mouse wheel over photo to zoom in/out, double click to reset zoom"
        >
          {imgError || !currentSrc ? (
            <div className="m-auto flex flex-col items-center justify-center text-gray-400 gap-2 p-6">
              <FiCamera className="text-4xl text-gray-500" />
              <span className="text-sm font-medium">Unable to load store proof image</span>
            </div>
          ) : (
            <div
              style={
                frameW && frameH
                  ? { width: `${frameW}px`, height: `${frameH}px` }
                  : { width: "100%", height: "100%" }
              }
              className="relative m-auto shrink-0 overflow-hidden bg-black shadow-2xl"
            >
              {/* The Captured Store Photo filling the consistent 3:4 fullscreen proof frame */}
              <img
                src={currentSrc}
                alt="Store proof with overlay"
                onError={() => setImgError(true)}
                onDoubleClick={() => setZoom((z) => (z > 1 ? 1 : 2))}
                draggable={false}
                style={
                  imgW && imgH
                    ? {
                        position: "absolute",
                        top: "50%",
                        left: "50%",
                        width: `${imgW}px`,
                        height: `${imgH}px`,
                        maxWidth: "none",
                        maxHeight: "none",
                        transform: `translate(-50%, -50%) rotate(${rotation}deg)`,
                        transformOrigin: "center center",
                        transition: skipTransition ? "none" : "transform 0.2s ease-out",
                        cursor: zoom > 1 ? "zoom-out" : "zoom-in",
                      }
                    : {
                        width: "100%",
                        height: "100%",
                        transform: `rotate(${rotation}deg) scale(${zoom})`,
                        transformOrigin: "center center",
                        transition: skipTransition ? "none" : "transform 0.2s ease-out",
                        cursor: zoom > 1 ? "zoom-out" : "zoom-in",
                      }
                }
                className={
                  imgW && imgH
                    ? "block object-cover select-none"
                    : "w-full h-full object-cover block select-none"
                }
              />

              {/* TOP OVERLAYS: Event Badge, Group Count & Watermark (flex layout prevents overlap) */}
              <div className="absolute top-3 inset-x-3 z-20 pointer-events-none flex flex-wrap items-start justify-between gap-2">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span
                    className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-extrabold uppercase tracking-wider text-white shadow-lg backdrop-blur-sm ${
                      isTimeIn
                        ? "bg-emerald-600/90 border border-emerald-400/30"
                        : "bg-blue-600/90 border border-blue-400/30"
                    }`}
                  >
                    <span className="w-2 h-2 rounded-full bg-white animate-pulse"></span>
                    {isTimeIn ? "TIME IN" : "TIME OUT"}
                  </span>

                  {photoModal.memberDetails && photoModal.memberDetails.length > 1 && (
                    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold bg-black/60 backdrop-blur-sm text-white border border-white/20 shadow-md">
                      <FiUsers className="text-[10px] text-emerald-400" />
                      <span>Group ({photoModal.memberDetails.length})</span>
                    </span>
                  )}
                </div>

                <div className="bg-black/60 backdrop-blur-sm text-white px-2.5 py-1 rounded-md border border-white/15 flex items-center gap-1.5 shadow-md text-[10px] font-sans whitespace-nowrap">
                  <span className="w-2 h-2 rounded-full bg-[#237227] ring-2 ring-white/60 shrink-0"></span>
                  <span className="font-bold tracking-wide">Multifactors Sales Attendance</span>
                  <span className="text-gray-400">|</span>
                  <span className="text-gray-300">Field GPS Proof</span>
                </div>
              </div>

              {/* BOTTOM-LEFT OVERLAY: Compact Details Box */}
              <div className="absolute bottom-3 left-3 sm:bottom-4 sm:left-4 z-20 max-w-[calc(100%-1.5rem)] sm:max-w-sm bg-black/60 backdrop-blur-sm text-white p-2.5 sm:p-3.5 rounded-xl border border-white/20 shadow-2xl flex flex-col gap-0.5 text-left pointer-events-none">
                {/* Logo */}
                <div className="mb-0.5 flex items-center">
                  <img
                    src="/image/logo/multifactors_overlay_logo.png"
                    alt="Multifactors Sales Attendance"
                    className="h-5 sm:h-6 object-contain bg-white/95 px-2 py-0.5 rounded shadow-sm"
                  />
                </div>

                {/* Company Name */}
                <div className="text-[11px] font-bold text-gray-300 tracking-wider">
                  Multifactors Sales
                </div>

                {/* Site Location Name in Bold Uppercase */}
                <div className="text-xs sm:text-sm font-black text-white tracking-wider uppercase leading-tight font-sans drop-shadow-sm">
                  {landmark}
                </div>

                {/* Formatted Date & Time (MM.DD.YYYY hh:mm A) */}
                <div className="text-[11px] sm:text-xs font-mono text-gray-200 tracking-wide">
                  {formattedDateTime}
                </div>

                {/* GPS Coordinates (Lat, Long) */}
                {photoModal.record?.point && (
                  <div className="text-[11px] sm:text-xs font-mono text-emerald-400 font-bold tracking-wide">
                    {formattedCoords}
                  </div>
                )}

                {/* Detailed Address */}
                {fullAddress && (
                  <div className="text-[10px] sm:text-[11px] text-gray-300 font-sans leading-snug line-clamp-2 max-w-sm">
                    {fullAddress}
                  </div>
                )}

                {/* Offline Unverified Warning & Note */}
                {isOfflineUnverifiedNote(photoModal.record?.notes) && (
                  <div className="inline-flex items-center gap-1.5 text-[10px] sm:text-[11px] font-bold text-amber-200 bg-amber-950/70 border border-amber-400/50 rounded-md px-2 py-0.5 mt-0.5">
                    <FiAlertTriangle className="text-amber-300 shrink-0 text-xs" />
                    <span>Offline Unverified — Pending Review</span>
                  </div>
                )}

                {/* Description / Store Note */}
                {photoModal.record?.notes && (
                  <div className="text-[10px] sm:text-[11px] text-emerald-200 font-sans italic leading-snug line-clamp-2 max-w-sm pt-1 mt-0.5 border-t border-white/10 flex items-start gap-1">
                    <FiFileText className="text-emerald-400 mt-0.5 shrink-0 text-xs" />
                    <span>
                      <strong className="text-white not-italic font-semibold">Note:</strong> {photoModal.record.notes}
                    </span>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Fullscreen Bottom: Partner Chips (if group punch) */}
        {photoModal.memberDetails && photoModal.memberDetails.length > 1 && (
          <div className="px-4 sm:px-6 py-2.5 bg-white border-t border-gray-200 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0 z-30">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-gray-600 font-bold flex items-center gap-1">
                <FiUsers className="text-[#237227]" /> Group Partners ({photoModal.memberDetails.length}):
              </span>
              {photoModal.memberDetails.map((m) => (
                <span
                  key={m.id || m.person_id}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-gray-50 text-gray-800 border border-gray-200 shadow-sm"
                >
                  <FiUserCheck className="text-emerald-600 text-xs" />
                  <span>{m.name}</span>
                  <span className="text-gray-400 text-[10px]">({m.department})</span>
                </span>
              ))}
            </div>

            <button
              type="button"
              onClick={onClose}
              className="py-1.5 px-4 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs font-bold transition-colors cursor-pointer border border-gray-200 ml-auto"
            >
              Close
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export default function FieldAttendanceTable() {
  const [tableRecords, setTableRecords] = useState([]);
  const [daySummaries, setDaySummaries] = useState([]);
  const [totalItems, setTotalItems] = useState(0);
  const [totalRecordCount, setTotalRecordCount] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [isPageLoading, setIsPageLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [dayCardsCache, setDayCardsCache] = useState({});
  const [loadingDates, setLoadingDates] = useState({});
  const [persons, setPersons] = useState([]);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [eventFilter, setEventFilter] = useState("");
  const [departmentFilter, setDepartmentFilter] = useState("");
  const [selectedDate, setSelectedDate] = useState("");
  const [datePreset, setDatePreset] = useState("all"); // 'today' | '3d' | '7d' | 'all'
  const [sortOrder, setSortOrder] = useState("desc");
  const [viewMode, setViewMode] = useState("cards"); // 'cards' (default) or 'table'
  const [expandedDates, setExpandedDates] = useState({});
  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 10; // Table view rows per page
  const daysPerPage = 10; // Cards view day sections per page (2 columns x 5 rows)
  const [refreshing, setRefreshing] = useState(false);
  const [photoModal, setPhotoModal] = useState({
    visible: false,
    src: "",
    title: "",
    record: null,
    locationName: "",
    memberDetails: [],
  });

  const { setLoading } = useLoading();
  const setLoadingRef = useRef(setLoading);
  setLoadingRef.current = setLoading;
  const abortControllerRef = useRef(null);
  const requestSeqRef = useRef(0);
  const hasLoadedOnceRef = useRef(false);
  const dayCardsCacheRef = useRef({});
  dayCardsCacheRef.current = dayCardsCache;
  const expandedDatesRef = useRef({});
  expandedDatesRef.current = expandedDates;

  // Debounce search text to avoid firing a server query on every keystroke
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search.trim());
    }, 300);
    return () => clearTimeout(timer);
  }, [search]);

  // Reset to page 1 whenever filters, sort, or viewMode change
  useEffect(() => {
    setCurrentPage(1);
  }, [debouncedSearch, eventFilter, departmentFilter, selectedDate, datePreset, sortOrder, viewMode]);

  // Load persons reference metadata once on mount
  useEffect(() => {
    let active = true;
    const loadPersons = async () => {
      try {
        const { data: personsData, error: personsErr } = await supabase
          .from("persons")
          .select("id, name, department, registration_photo");
        if (personsErr) throw personsErr;
        if (active) setPersons(personsData || []);
      } catch (err) {
        console.error("Error fetching persons for field attendance:", err);
      }
    };
    loadPersons();
    return () => {
      active = false;
    };
  }, []);

  const personsById = useMemo(() => {
    const map = new Map();
    for (const p of persons) {
      map.set(String(p.id), p);
    }
    return map;
  }, [persons]);

  const filterSignature = useMemo(
    () => JSON.stringify([debouncedSearch, eventFilter, departmentFilter, sortOrder]),
    [debouncedSearch, eventFilter, departmentFilter, sortOrder]
  );

  // Lazily fetch store photos + grouped cards ONLY for the requested expanded day(s)
  const loadDayCards = useCallback(
    async (dateKeys, { force = false } = {}) => {
      const requested = Array.from(new Set((dateKeys || []).filter(Boolean)));
      if (requested.length === 0) return;

      const missing = force
        ? requested
        : requested.filter((d) => dayCardsCacheRef.current[`${filterSignature}|${d}`] === undefined);

      if (missing.length === 0) return;

      setLoadingDates((prev) => {
        const next = { ...prev };
        missing.forEach((d) => {
          next[d] = true;
        });
        return next;
      });

      try {
        const res = await fetchFieldAttendanceDayCards({
          dates: missing,
          search: debouncedSearch,
          event: eventFilter,
          department: departmentFilter,
          sortOrder,
        });
        const cardsByDate = res?.cardsByDate || {};
        setDayCardsCache((prev) => {
          const next = { ...prev };
          missing.forEach((d) => {
            next[`${filterSignature}|${d}`] = Array.isArray(cardsByDate[d]) ? cardsByDate[d] : [];
          });
          return next;
        });
      } catch (err) {
        console.error("Error lazy-loading day cards:", err);
        Swal.fire({
          toast: true,
          position: "top-end",
          icon: "error",
          title: err.message || "Failed to load store proof photos",
          showConfirmButton: false,
          timer: 3000,
        });
      } finally {
        setLoadingDates((prev) => {
          const next = { ...prev };
          missing.forEach((d) => {
            delete next[d];
          });
          return next;
        });
      }
    },
    [filterSignature, debouncedSearch, eventFilter, departmentFilter, sortOrder]
  );

  const fetchData = useCallback(
    async (isManualRefresh = false) => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      const controller = new AbortController();
      abortControllerRef.current = controller;
      const reqId = ++requestSeqRef.current;

      try {
        if (isManualRefresh) {
          setRefreshing(true);
          setDayCardsCache({});
        } else {
          setIsPageLoading(true);
        }

        const commonParams = {
          page: currentPage,
          search: debouncedSearch,
          event: eventFilter,
          department: departmentFilter,
          date: selectedDate,
          datePreset,
          today: getLocalTodayKey(),
          sortOrder,
        };

        if (viewMode === "cards") {
          const res = await fetchFieldAttendanceDays(
            { ...commonParams, pageSize: daysPerPage },
            { signal: controller.signal }
          );
          if (reqId !== requestSeqRef.current) return;

          const nextDays = Array.isArray(res?.days) ? res.days : [];
          const nextTotalDays = Number(res?.totalDays || 0);
          const nextTotalRecords = Number(res?.totalRecords || 0);
          const nextTotalPages = Math.max(1, Number(res?.totalPages || Math.ceil(nextTotalDays / daysPerPage) || 1));

          setDaySummaries(nextDays);
          setTotalItems(nextTotalDays);
          setTotalRecordCount(nextTotalRecords);
          setTotalPages(nextTotalPages);

          if (res?.page && Number(res.page) !== currentPage) {
            setCurrentPage(Number(res.page));
          } else if (isManualRefresh) {
            const expandedOnPage = nextDays
              .map((d) => d.dateKey)
              .filter((k) => Boolean(expandedDatesRef.current[k]));
            if (expandedOnPage.length > 0) {
              loadDayCards(expandedOnPage, { force: true });
            }
          }
        } else {
          const res = await fetchFieldAttendancePage(
            { ...commonParams, pageSize: itemsPerPage },
            { signal: controller.signal }
          );
          if (reqId !== requestSeqRef.current) return;

          const nextRows = Array.isArray(res?.data) ? res.data : [];
          const nextTotal = Number(res?.total || 0);
          const nextTotalPages = Math.max(1, Number(res?.totalPages || Math.ceil(nextTotal / itemsPerPage) || 1));

          setTableRecords(nextRows);
          setTotalItems(nextTotal);
          setTotalRecordCount(nextTotal);
          setTotalPages(nextTotalPages);

          if (res?.page && Number(res.page) !== currentPage) {
            setCurrentPage(Number(res.page));
          }
        }

        if (isManualRefresh) {
          Swal.fire({
            toast: true,
            position: "top-end",
            icon: "success",
            title: "Field site attendance records updated",
            showConfirmButton: false,
            timer: 2000,
            timerProgressBar: true,
            iconColor: "#237227",
          });
        }
      } catch (err) {
        if (err && err.name === "AbortError") return;
        if (reqId !== requestSeqRef.current) return;
        console.error("Error fetching field attendance:", err);
        Swal.fire({
          toast: true,
          position: "top-end",
          icon: "error",
          title: err.message || "Failed to load field attendance",
          showConfirmButton: false,
          timer: 3000,
        });
      } finally {
        if (reqId === requestSeqRef.current) {
          setIsPageLoading(false);
          setRefreshing(false);
          if (!hasLoadedOnceRef.current) {
            hasLoadedOnceRef.current = true;
            setLoadingRef.current(false);
          }
        }
      }
    },
    [
      currentPage,
      debouncedSearch,
      eventFilter,
      departmentFilter,
      selectedDate,
      datePreset,
      sortOrder,
      viewMode,
      daysPerPage,
      itemsPerPage,
      loadDayCards,
    ]
  );

  useEffect(() => {
    fetchData(false);
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, [fetchData]);

  // Enrich current page's lightweight day summaries with formatted headings, member avatars, and any lazily loaded cards
  const paginatedDaySections = useMemo(() => {
    return daySummaries.map((d) => {
      const heading = formatDayGroupHeading(d.dateKey);
      const uniqueMembers = (d.uniqueMembers || []).map((m) => {
        const p = personsById.get(String(m.id)) || {};
        return {
          id: String(m.id),
          name: m.name || p.name || `Employee #${m.id}`,
          registration_photo: p.registration_photo || null,
        };
      });
      const cacheKey = `${filterSignature}|${d.dateKey}`;
      const loadedCards = dayCardsCache[cacheKey] || null;
      return {
        dateKey: d.dateKey,
        label: heading.label,
        badge: heading.badge,
        monthShort: heading.monthShort,
        dayNum: heading.dayNum,
        weekday: heading.weekday,
        year: heading.year,
        cardCount: Number(d.cardCount || 0),
        recordCount: Number(d.recordCount || 0),
        timeInCount: Number(d.timeInCount || 0),
        timeOutCount: Number(d.timeOutCount || 0),
        uniqueMembers,
        loadedCards,
        isLoadingCards: Boolean(loadingDates[d.dateKey]),
      };
    });
  }, [daySummaries, personsById, filterSignature, dayCardsCache, loadingDates]);

  const pageSize = viewMode === "cards" ? daysPerPage : itemsPerPage;
  const startIndex = (currentPage - 1) * pageSize;
  const currentRecords = tableRecords;

  const pageDateKeysSignature = useMemo(
    () => paginatedDaySections.map((g) => g.dateKey).join("|"),
    [paginatedDaySections]
  );

  // Keep all date sections collapsed by default until the user clicks a day or Expand All
  useEffect(() => {
    if (!pageDateKeysSignature) {
      setExpandedDates({});
      return;
    }
    const keys = pageDateKeysSignature.split("|").filter(Boolean);
    const next = {};
    keys.forEach((key) => {
      next[key] = false;
    });
    setExpandedDates(next);
  }, [pageDateKeysSignature, filterSignature]);

  const toggleDateSection = (dateKey) => {
    const willExpand = !expandedDates[dateKey];
    setExpandedDates((prev) => ({
      ...prev,
      [dateKey]: willExpand,
    }));
    if (willExpand) {
      loadDayCards([dateKey]);
    }
  };

  const allDatesExpanded =
    paginatedDaySections.length > 0 &&
    paginatedDaySections.every((g) => Boolean(expandedDates[g.dateKey]));

  const handleToggleAllDates = () => {
    const nextValue = !allDatesExpanded;
    const next = {};
    const keys = paginatedDaySections.map((g) => g.dateKey);
    keys.forEach((k) => {
      next[k] = nextValue;
    });
    setExpandedDates(next);
    if (nextValue) {
      loadDayCards(keys);
    }
  };

  // Export to Excel (fetches all matching records on-demand without Base64 photos)
  const handleExportExcel = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const res = await fetchFieldAttendanceExport({
        search: debouncedSearch,
        event: eventFilter,
        department: departmentFilter,
        date: selectedDate,
        datePreset,
        today: getLocalTodayKey(),
        sortOrder,
      });
      const rows = Array.isArray(res?.data) ? res.data : [];
      if (!rows.length) {
        Swal.fire({
          icon: "info",
          title: "No Data",
          text: "There are no captured store image records to export.",
        });
        return;
      }

      const exportRows = rows.map((row) => {
        const person = personsById.get(String(row.person_id)) || {};
        let lat = "";
        let lng = "";
        if (row.point && row.point.includes(",")) {
          const parts = row.point.split(",").map((s) => s.trim());
          lat = parts[0] || "";
          lng = parts[1] || "";
        }

        const cachedLocEntry = geocodeCache.get(String(row.point || "").trim());
        const cachedLocation =
          typeof cachedLocEntry === "string"
            ? cachedLocEntry
            : cachedLocEntry?.shortName || "Field Site";

        return {
          "Person ID": row.person_id || "N/A",
          "Employee Name": row.name || person.name || "N/A",
          "Department": row.department || person.department || "N/A",
          "Event": (row.event || "").toUpperCase(),
          "Date & Time": row.device_time
            ? formatAttendanceDateTime(row.device_time)
            : "N/A",
          "Site Location Name": cachedLocation,
          "Latitude": lat || "N/A",
          "Longitude": lng || "N/A",
          "GPS Coordinates": row.point || "No GPS Data",
          "Google Maps Link": row.point
            ? `https://www.google.com/maps?q=${encodeURIComponent(row.point)}`
            : "N/A",
          "Method": row.method || "field-site",
          "Status": row.status || "N/A",
          "Store Image Proof": row.has_photo || row.photo ? "Captured" : "None",
          "Store Note / Description": row.notes || "None",
        };
      });

      const worksheet = XLSX.utils.json_to_sheet(exportRows);
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, "Field Site Records");
      const dateStr = new Date().toISOString().slice(0, 10);
      XLSX.writeFile(workbook, `field_site_records_${dateStr}.xlsx`);
    } catch (err) {
      Swal.fire({
        icon: "error",
        title: "Export Failed",
        text: err.message || "Could not export field site records.",
      });
    } finally {
      setExporting(false);
    }
  };

  const openPhotoModal = (
    src,
    title,
    record,
    locationData = null,
    memberDetails = []
  ) => {
    const locName =
      typeof locationData === "string"
        ? locationData
        : locationData?.shortName || "";
    setPhotoModal({
      visible: true,
      src,
      title,
      record,
      locationName: locName,
      locationInfo: typeof locationData === "object" ? locationData : null,
      memberDetails:
        memberDetails && memberDetails.length > 0 ? memberDetails : [],
    });
  };

  const closePhotoModal = () => {
    setPhotoModal({
      visible: false,
      src: "",
      title: "",
      record: null,
      locationName: "",
      locationInfo: null,
      memberDetails: [],
    });
  };

  const handleUpdatePhoto = async (newPhotoDataUrl, targetIds) => {
    if (!targetIds || targetIds.length === 0) return;

    const { error } = await supabase
      .from("attendance")
      .update({ photo: newPhotoDataUrl })
      .in("id", targetIds);

    if (error) {
      console.error("Failed to update photo in database:", error);
      Swal.fire({
        icon: "error",
        title: "Save Failed",
        text: error.message || "Failed to save rotated image to database.",
      });
      throw error;
    }

    const idSet = new Set(targetIds.map(String));

    // Update Table view records if loaded
    setTableRecords((prev) =>
      prev.map((r) => (idSet.has(String(r.id)) ? { ...r, photo: newPhotoDataUrl } : r))
    );

    // Update lazily cached Cards view entries so cards immediately reflect the rotated image
    setDayCardsCache((prev) => {
      const next = {};
      for (const [key, cards] of Object.entries(prev)) {
        next[key] = (cards || []).map((card) => {
          const membersMatch = (card.members || []).some((m) => idSet.has(String(m.id)));
          if (!idSet.has(String(card.id)) && !membersMatch) return card;
          return {
            ...card,
            photo: newPhotoDataUrl,
            members: (card.members || []).map((m) =>
              idSet.has(String(m.id)) ? { ...m, photo: newPhotoDataUrl } : m
            ),
          };
        });
      }
      return next;
    });

    // Update photoModal state
    setPhotoModal((prev) => ({
      ...prev,
      src: newPhotoDataUrl,
      record: prev.record ? { ...prev.record, photo: newPhotoDataUrl } : null,
    }));

    Swal.fire({
      toast: true,
      position: "top-end",
      icon: "success",
      title: "Image position saved successfully",
      showConfirmButton: false,
      timer: 2500,
      timerProgressBar: true,
      iconColor: "#237227",
    });
  };

  const handleMarkReviewed = async (targetRows, labelName = "selected employee") => {
    const rows = (Array.isArray(targetRows) ? targetRows : [targetRows]).filter(
      (r) => r && r.id && isOfflineUnverifiedNote(r.notes)
    );
    if (rows.length === 0) return;

    const confirmRes = await Swal.fire({
      icon: "question",
      title: "Mark Offline Attendance as Reviewed?",
      text: `Confirm review for ${labelName} (${rows.length} record${rows.length > 1 ? "s" : ""}).`,
      showCancelButton: true,
      confirmButtonColor: "#237227",
      confirmButtonText: "Yes, Mark Reviewed",
      customClass: { popup: "!rounded-2xl font-sans" },
    });
    if (!confirmRes.isConfirmed) return;

    const session = getStoredSession();
    const reviewerName = session?.user?.name || session?.user?.email || "Staff";

    try {
      const updatedMap = new Map();
      await Promise.all(
        rows.map(async (row) => {
          const nextNotes = formatOfflineReviewedNote(row.notes, reviewerName);
          const { error } = await supabase
            .from("attendance")
            .update({ notes: nextNotes })
            .eq("id", row.id);
          if (error) throw error;
          updatedMap.set(String(row.id), nextNotes);
        })
      );

      setTableRecords((prev) =>
        prev.map((r) =>
          updatedMap.has(String(r.id)) ? { ...r, notes: updatedMap.get(String(r.id)) } : r
        )
      );

      setDayCardsCache((prev) => {
        const next = {};
        for (const [key, cards] of Object.entries(prev)) {
          next[key] = (cards || []).map((card) => {
            const cardUpdatedNote = updatedMap.get(String(card.id));
            const nextMembers = (card.members || []).map((m) =>
              updatedMap.has(String(m.id))
                ? { ...m, notes: updatedMap.get(String(m.id)) }
                : m
            );
            return {
              ...card,
              notes: cardUpdatedNote !== undefined ? cardUpdatedNote : card.notes,
              members: nextMembers,
            };
          });
        }
        return next;
      });

      setPhotoModal((prev) => {
        if (!prev.record) return prev;
        const nextModalNotes = updatedMap.get(String(prev.record.id));
        return nextModalNotes !== undefined
          ? { ...prev, record: { ...prev.record, notes: nextModalNotes } }
          : prev;
      });

      Swal.fire({
        toast: true,
        position: "top-end",
        icon: "success",
        title: "Offline attendance marked as reviewed",
        showConfirmButton: false,
        timer: 2500,
        timerProgressBar: true,
        iconColor: "#237227",
      });
    } catch (err) {
      Swal.fire({
        icon: "error",
        title: "Review Failed",
        text: err.message || "Could not update review status.",
        customClass: { popup: "!rounded-2xl font-sans" },
      });
    }
  };

  const departmentsList = useMemo(() => {
    return Array.from(
      new Set(
        [
          ...persons.map((p) => p.department),
          ...tableRecords.map((r) => r.department),
        ].filter(Boolean)
      )
    ).sort();
  }, [persons, tableRecords]);

  return (
    <div className="w-full font-sans">
      {/* Header */}
      <div className="mb-6 flex flex-col items-start gap-1">
        <h1 className="text-[2.2rem] lg:text-[2.5rem] font-extrabold m-0 tracking-[-0.02em]">
          <span className="text-[#2c382d]">Field Site </span>
          <span className="text-[#237227]">Records</span>
        </h1>
        <p className="text-gray-500 text-sm m-0">
          Auditing field visits with captured store image proofs, GPS map locations, and punch timestamps. Terminal face scans remain in Attendance Records.
        </p>
      </div>

      {/* Filter and Action Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-6 py-3 px-4 bg-white rounded-xl shadow-[0_1px_4px_rgba(0,0,0,0.04)] border border-[#edf2ee]">
        {/* Left Filters */}
        <div className="flex flex-wrap items-center gap-2.5">
          {/* Search */}
          <div className="relative">
            <FiSearch className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm" />
            <input
              type="text"
              placeholder="Search name, ID, department..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="py-2 pr-3 pl-9 text-[0.85rem] rounded-md border border-[#dce3dd] bg-white text-[#2c382d] min-w-[210px] outline-none focus:border-[#237227] transition-colors"
            />
          </div>

          {/* Event Filter */}
          <select
            value={eventFilter}
            onChange={(e) => setEventFilter(e.target.value)}
            className="py-2 px-3 text-[0.85rem] rounded-md border border-[#dce3dd] bg-white text-[#2c382d] cursor-pointer min-w-[120px] outline-none focus:border-[#237227]"
          >
            <option value="">All Events</option>
            <option value="time-in">Time In</option>
            <option value="time-out">Time Out</option>
          </select>

          {/* Department Filter */}
          <select
            value={departmentFilter}
            onChange={(e) => setDepartmentFilter(e.target.value)}
            className="py-2 px-3 text-[0.85rem] rounded-md border border-[#dce3dd] bg-white text-[#2c382d] cursor-pointer min-w-[130px] outline-none focus:border-[#237227]"
          >
            <option value="">All Departments</option>
            {departmentsList.map((dept) => (
              <option key={dept} value={dept}>
                {dept}
              </option>
            ))}
          </select>

          {/* Date Filter */}
          <div className="flex items-center gap-1">
            <input
              type="date"
              value={selectedDate}
              onChange={(e) => {
                setSelectedDate(e.target.value);
                if (e.target.value) setDatePreset("all");
              }}
              className="py-2 px-3 text-[0.85rem] rounded-md border border-[#dce3dd] bg-white text-[#2c382d] cursor-pointer outline-none focus:border-[#237227]"
            />
            {selectedDate && (
              <button
                onClick={() => setSelectedDate("")}
                className="py-1.5 px-2 rounded-md bg-[#f6f8f6] text-[#2c382d] text-xs font-semibold hover:bg-gray-200 transition-colors cursor-pointer border-none"
                title="Clear date filter"
              >
                <FiX />
              </button>
            )}
          </div>

          {/* Sort Order */}
          <button
            aria-label="Toggle sort order"
            onClick={() => setSortOrder((s) => (s === "asc" ? "desc" : "asc"))}
            className="py-2 px-3 rounded-md bg-[#237227] text-white text-[0.82rem] font-semibold cursor-pointer outline-none hover:bg-[#1b5e20] transition-colors border-none"
          >
            {sortOrder === "asc" ? "Time: Oldest" : "Time: Newest"}
          </button>
        </div>

        {/* Right Actions & View Switcher */}
        <div className="flex items-center gap-2.5">
          {/* View Mode Switcher: Cards vs Table */}
          <div className="inline-flex items-center bg-gray-100 p-0.5 rounded-lg border border-gray-200">
            <button
              type="button"
              onClick={() => setViewMode("cards")}
              className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-bold cursor-pointer transition-colors border-none ${
                viewMode === "cards"
                  ? "bg-white text-[#237227] shadow-sm"
                  : "text-gray-600 hover:text-gray-900 bg-transparent"
              }`}
            >
              <FiGrid className="text-sm" />
              <span>Cards</span>
            </button>
            <button
              type="button"
              onClick={() => setViewMode("table")}
              className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-bold cursor-pointer transition-colors border-none ${
                viewMode === "table"
                  ? "bg-white text-[#237227] shadow-sm"
                  : "text-gray-600 hover:text-gray-900 bg-transparent"
              }`}
            >
              <FiList className="text-sm" />
              <span>Table</span>
            </button>
          </div>

          {/* Counter Badge */}
          <div className="inline-flex items-center py-[6px] px-3 rounded-md bg-[#f4f8f4] border border-[#237227]/30 text-[#237227] text-[0.85rem] font-bold whitespace-nowrap">
            {viewMode === "cards"
              ? `${totalItems} ${totalItems === 1 ? "day" : "days"}${
                  totalRecordCount > 0 ? ` (${totalRecordCount} records)` : ""
                }`
              : `${totalRecordCount} ${totalRecordCount === 1 ? "record" : "records"}`}
          </div>

          <button
            onClick={handleExportExcel}
            disabled={exporting}
            className="inline-flex items-center gap-1.5 py-2 px-3.5 rounded-md text-[0.85rem] font-semibold cursor-pointer whitespace-nowrap bg-[#237227] text-white shadow-sm hover:bg-[#1a5a1d] transition-colors border-none disabled:opacity-70 disabled:cursor-not-allowed"
          >
            <FiDownload /> {exporting ? "Exporting..." : "Export Excel"}
          </button>

          <button
            onClick={() => fetchData(true)}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 py-2 px-3.5 rounded-md text-[0.85rem] font-semibold cursor-pointer whitespace-nowrap bg-white text-[#237227] border border-[#237227] hover:bg-[#f4f8f4] transition-colors disabled:opacity-60"
          >
            <FiRefreshCw className={refreshing ? "animate-spin" : ""} /> Refresh
          </button>
        </div>
      </div>

      {/* Quick Date Range Pills & Day Accordion Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { key: "today", label: "Today" },
            { key: "3d", label: "Last 3 Days" },
            { key: "7d", label: "Last 7 Days" },
            { key: "all", label: "All Dates" },
          ].map((preset) => {
            const isActive = !selectedDate && datePreset === preset.key;
            return (
              <button
                key={preset.key}
                type="button"
                onClick={() => {
                  setSelectedDate("");
                  setDatePreset(preset.key);
                }}
                className={`px-3 py-1.5 rounded-full text-xs font-bold transition-colors cursor-pointer ${
                  isActive
                    ? "bg-[#237227] text-white border border-[#237227] shadow-sm"
                    : "bg-white text-gray-600 border border-[#dce3dd] hover:bg-[#f4f8f4] hover:text-[#237227]"
                }`}
              >
                {preset.label}
              </button>
            );
          })}
          {selectedDate && (
            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-bold bg-[#e8f5e9] text-[#237227] border border-[#a5d6a7]">
              <FiCalendar className="text-xs" />
              <span>Date: {selectedDate}</span>
            </span>
          )}
        </div>

        {viewMode === "cards" && paginatedDaySections.length > 0 && (
          <div className="flex items-center gap-2">
            <span className="text-xs text-gray-500 font-medium">
              {totalItems} {totalItems === 1 ? "day" : "days"}
            </span>
            <button
              type="button"
              onClick={handleToggleAllDates}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-white text-[#237227] border border-[#dce3dd] hover:bg-[#f4f8f4] hover:border-[#237227]/40 transition-colors cursor-pointer"
            >
              {allDatesExpanded ? (
                <>
                  <FiChevronRight className="text-sm" />
                  <span>Collapse All Days</span>
                </>
              ) : (
                <>
                  <FiChevronDown className="text-sm" />
                  <span>Expand All Days</span>
                </>
              )}
            </button>
          </div>
        )}
      </div>

      {/* Main Content Area: Cards View (Collapsible Day Sections) or Table View */}
      {viewMode === "cards" ? (
        <div className="relative">
          {isPageLoading && paginatedDaySections.length > 0 && (
            <div className="mb-3 rounded-lg py-2 px-4 bg-[#f0f7f0] border border-[#c3e3c3] text-[#237227] text-xs font-semibold text-center">
              Loading page {currentPage}...
            </div>
          )}
          {isPageLoading && paginatedDaySections.length === 0 ? (
            <div className="bg-white rounded-2xl border border-gray-200/90 p-16 text-center text-gray-500 shadow-sm">
              <p className="font-semibold text-sm text-gray-600 m-0">
                Loading field site attendance days...
              </p>
            </div>
          ) : paginatedDaySections.length === 0 ? (
            <div className="bg-white rounded-2xl border border-gray-200/90 p-16 text-center text-gray-500 shadow-sm">
              <FiCamera className="mx-auto text-4xl text-gray-300 mb-3" />
              <p className="font-bold text-base mb-1 text-gray-800">
                No Captured Store Image Attendance Found
              </p>
              <p className="text-sm text-gray-400 max-w-md mx-auto">
                Field site punches with captured store image proofs will appear here as visual cards.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
              {paginatedDaySections.map((section) => {
                const isExpanded = Boolean(expandedDates[section.dateKey]);
                return (
                  <div
                    key={section.dateKey}
                    className="bg-white/60 rounded-2xl border border-[#e3eae4] overflow-hidden shadow-[0_1px_4px_rgba(0,0,0,0.03)]"
                  >
                    {/* Collapsible Day Header */}
                    <button
                      type="button"
                      onClick={() => toggleDateSection(section.dateKey)}
                      aria-expanded={isExpanded}
                      title={section.label}
                      className="w-full flex flex-wrap items-center justify-between gap-3 px-4 py-3 bg-white hover:bg-[#f8fbf8] transition-colors cursor-pointer border-none text-left"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <span className="w-7 h-7 rounded-lg bg-[#f0f7f0] text-[#237227] flex items-center justify-center shrink-0">
                          {isExpanded ? (
                            <FiChevronDown className="text-base" />
                          ) : (
                            <FiChevronRight className="text-base" />
                          )}
                        </span>

                        {/* Calendar Date Badge Tile */}
                        <div className="w-11 rounded-lg overflow-hidden border border-[#dce6dd] shadow-sm bg-white shrink-0 text-center leading-none">
                          <div className="bg-[#237227] text-white text-[9px] font-extrabold tracking-wider py-0.5 uppercase">
                            {section.monthShort}
                          </div>
                          <div className="text-[#2c382d] text-base font-extrabold py-1 font-mono">
                            {section.dayNum || "--"}
                          </div>
                        </div>

                        <div className="min-w-0 flex flex-col">
                          <div className="flex items-center gap-2">
                            <span className="font-bold text-[#2c382d] text-sm sm:text-base truncate">
                              {section.weekday}
                            </span>
                            {section.badge && (
                              <span
                                className={`px-2 py-0.5 rounded-full text-[10px] font-extrabold uppercase tracking-wider shrink-0 ${
                                  section.badge === "Today"
                                    ? "bg-emerald-100 text-emerald-800 border border-emerald-200"
                                    : "bg-blue-100 text-blue-800 border border-blue-200"
                                }`}
                              >
                                {section.badge}
                              </span>
                            )}
                          </div>
                          {section.year && (
                            <span className="text-[11px] text-gray-400 font-medium">
                              {section.monthShort} {section.dayNum}, {section.year}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-2.5 flex-wrap">
                        {/* Employee Avatars Preview */}
                        {section.uniqueMembers.length > 0 && (
                          <div className="hidden sm:flex items-center -space-x-2 mr-1">
                            {section.uniqueMembers.slice(0, 5).map((m) =>
                              m.registration_photo ? (
                                <img
                                  key={m.id}
                                  src={m.registration_photo}
                                  alt={m.name}
                                  title={m.name}
                                  className="w-7 h-7 rounded-full object-cover ring-2 ring-white shadow-sm"
                                />
                              ) : (
                                <span
                                  key={m.id}
                                  title={m.name}
                                  className="inline-flex items-center justify-center w-7 h-7 rounded-full bg-[#e8f5e9] text-[#237227] font-bold text-[10px] ring-2 ring-white shadow-sm"
                                >
                                  {m.name.charAt(0)}
                                </span>
                              )
                            )}
                            {section.uniqueMembers.length > 5 && (
                              <span className="inline-flex items-center justify-center w-7 h-7 rounded-full bg-gray-200 text-gray-700 font-bold text-[10px] ring-2 ring-white shadow-sm">
                                +{section.uniqueMembers.length - 5}
                              </span>
                            )}
                          </div>
                        )}

                        {section.timeInCount > 0 && (
                          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                            {section.timeInCount} Time In
                          </span>
                        )}
                        {section.timeOutCount > 0 && (
                          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-blue-50 text-blue-700 border border-blue-200">
                            {section.timeOutCount} Time Out
                          </span>
                        )}
                        <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-gray-100 text-gray-700 border border-gray-200">
                          {section.cardCount}{" "}
                          {section.cardCount === 1 ? "card" : "cards"}
                        </span>
                      </div>
                    </button>

                    {/* Expanded FieldAttendanceCard Grid (store photos lazily loaded on expand) */}
                    {isExpanded && (
                      <div className="p-4 border-t border-[#edf2ee] bg-[#fafcfa] max-h-[560px] overflow-y-auto">
                        {section.isLoadingCards || section.loadedCards === null ? (
                          <div className="py-10 text-center text-sm text-[#677368] font-medium">
                            Loading store proof photos...
                          </div>
                        ) : section.loadedCards.length === 0 ? (
                          <div className="py-8 text-center text-sm text-gray-400">
                            No store proof cards found for this date.
                          </div>
                        ) : (
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                            {section.loadedCards.map((card, idx) => (
                              <FieldAttendanceCard
                                key={card.id || `${section.dateKey}-${idx}`}
                                card={card}
                                index={idx}
                                openPhotoModal={openPhotoModal}
                                persons={persons}
                                onMarkReviewed={handleMarkReviewed}
                              />
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        /* Alternative Table View */
        <div className="relative rounded-2xl overflow-hidden shadow-[0_2px_14px_rgba(44,56,45,0.06)] bg-white border border-[#edf2ee] min-h-[520px] flex flex-col justify-between">
          {isPageLoading && currentRecords.length > 0 && (
            <div className="absolute inset-x-0 top-0 z-20 flex items-center justify-center py-2 bg-[#f0f7f0]/95 border-b border-[#c3e3c3] text-[#237227] text-xs font-semibold">
              Loading page {currentPage}...
            </div>
          )}
          <div className="overflow-x-auto flex-1">
            <table className="w-full border-collapse text-[0.875rem] min-w-[1100px]">
              <thead>
                <tr className="border-b border-[#edf2ee] bg-[#fafbfa]">
                  <th className="py-3.5 px-4 text-left font-bold text-gray-700 text-xs uppercase tracking-wider">
                    Store Photo Proof
                  </th>
                  <th className="py-3.5 px-4 text-left font-bold text-gray-700 text-xs uppercase tracking-wider">
                    Employee
                  </th>
                  <th className="py-3.5 px-4 text-left font-bold text-gray-700 text-xs uppercase tracking-wider">
                    Department
                  </th>
                  <th className="py-3.5 px-4 text-left font-bold text-gray-700 text-xs uppercase tracking-wider">
                    Event
                  </th>
                  <th className="py-3.5 px-4 text-left font-bold text-gray-700 text-xs uppercase tracking-wider">
                    Date & Time
                  </th>
                  <th className="py-3.5 px-4 text-left font-bold text-gray-700 text-xs uppercase tracking-wider">
                    Coordinates & Location
                  </th>
                  <th className="py-3.5 px-4 text-left font-bold text-gray-700 text-xs uppercase tracking-wider">
                    Method
                  </th>
                  <th className="py-3.5 px-4 text-center font-bold text-gray-700 text-xs uppercase tracking-wider">
                    Audit Action
                  </th>
                </tr>
              </thead>
              <tbody>
                {isPageLoading && currentRecords.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="text-center py-20 text-gray-500">
                      Loading field site records...
                    </td>
                  </tr>
                ) : currentRecords.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="text-center py-20 text-gray-500">
                      <FiCamera className="mx-auto text-4xl text-gray-300 mb-3" />
                      <p className="font-bold text-base mb-1 text-gray-800">
                        No Captured Store Image Attendance Found
                      </p>
                      <p className="text-sm text-gray-400 max-w-md mx-auto">
                        Field site punches with captured store image proofs will appear here.
                      </p>
                    </td>
                  </tr>
                ) : (
                  currentRecords.map((row) => {
                    const person = personsById.get(String(row.person_id)) || {};
                    const empName = row.name || person.name || "Unknown";
                    const dept = row.department || person.department || "General";
                    const photoSrc = row.photo;
                    const isTimeIn = row.event === "time-in";
                    const rowUnverified = isOfflineUnverifiedNote(row.notes);
                    const mapsUrl = row.point
                      ? `https://www.google.com/maps?q=${encodeURIComponent(row.point)}`
                      : null;

                    const title = `${empName} — ${isTimeIn ? "Time In" : "Time Out"} Store Proof`;

                    return (
                      <tr
                        key={row.id}
                        className="border-b border-[#f1f5f1] hover:bg-[#fcfdfc] transition-colors"
                      >
                        <td className="py-3 px-4 align-middle">
                          {photoSrc ? (
                            <div className="relative group inline-block">
                              <img
                                src={photoSrc}
                                alt="Store proof"
                                onClick={() => openPhotoModal(photoSrc, title, row)}
                                className="w-14 h-14 object-cover rounded-xl border border-gray-200 shadow-sm cursor-pointer hover:ring-2 hover:ring-[#237227] transition-all"
                              />
                              <span className="absolute -bottom-1 -right-1 bg-[#237227] text-white text-[9px] font-bold px-1.5 py-0.5 rounded-full shadow">
                                Store
                              </span>
                            </div>
                          ) : (
                            <div className="w-14 h-14 rounded-xl bg-gray-100 flex items-center justify-center text-gray-400 border border-gray-200">
                              <FiCamera className="text-xl" />
                            </div>
                          )}
                        </td>

                        <td className="py-3 px-4 align-middle">
                          <div className="font-bold text-gray-900 leading-tight flex items-center gap-1.5">
                            <span>{empName}</span>
                            {rowUnverified && (
                              <span
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-200"
                                title="Synced from offline queue without verified session"
                              >
                                <FiAlertTriangle className="text-amber-600 text-[10px]" />
                                Offline Unverified
                              </span>
                            )}
                          </div>
                          <div className="text-xs text-gray-500 font-mono mt-0.5">
                            ID: {row.person_id}
                          </div>
                        </td>

                        <td className="py-3 px-4 align-middle">
                          <span className="inline-block px-2.5 py-1 rounded-md text-xs font-semibold bg-gray-100 text-gray-700">
                            {dept}
                          </span>
                        </td>

                        <td className="py-3 px-4 align-middle">
                          {isTimeIn ? (
                            <span className="inline-flex items-center gap-1 px-3 py-1 rounded-full text-xs font-bold bg-[#e8f5e9] text-[#237227] border border-[#a5d6a7]">
                              <span className="w-2 h-2 rounded-full bg-[#237227] animate-pulse"></span>
                              TIME IN
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-3 py-1 rounded-full text-xs font-bold bg-[#e3f2fd] text-[#1565c0] border border-[#90caf9]">
                              <span className="w-2 h-2 rounded-full bg-[#1565c0]"></span>
                              TIME OUT
                            </span>
                          )}
                        </td>

                        <td className="py-3 px-4 align-middle">
                          <div className="flex items-center gap-1.5 text-gray-800 font-medium text-xs">
                            <FiClock className="text-gray-400" />
                            {row.device_time
                              ? formatAttendanceDateTime(row.device_time)
                              : "N/A"}
                          </div>
                        </td>

                        <td className="py-3 px-4 align-middle">
                          {row.point ? (
                            <div className="flex flex-col items-start gap-1">
                              <span
                                className="font-mono text-xs text-gray-600 bg-gray-50 px-2 py-0.5 rounded border border-gray-200 max-w-[200px] truncate"
                                title={row.point}
                              >
                                📍 {row.point}
                              </span>
                              <a
                                href={mapsUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 text-[11px] font-bold text-blue-600 hover:text-blue-800 bg-blue-50 hover:bg-blue-100 px-2.5 py-1 rounded-md border border-blue-200 transition-colors"
                              >
                                <FiMapPin className="text-blue-600" />
                                Open in Google Maps
                                <FiExternalLink className="text-[10px]" />
                              </a>
                              {row.notes && (
                                <span
                                  className={`text-[11px] text-gray-700 italic rounded px-2 py-0.5 line-clamp-2 max-w-[220px] border ${
                                    rowUnverified
                                      ? "bg-amber-50/70 border-amber-200"
                                      : "bg-emerald-50/70 border-emerald-100"
                                  }`}
                                  title={row.notes}
                                >
                                  <strong
                                    className={`${
                                      rowUnverified ? "text-amber-900" : "text-emerald-900"
                                    } not-italic`}
                                  >
                                    Note:
                                  </strong>{" "}
                                  {row.notes}
                                </span>
                              )}
                            </div>
                          ) : (
                            <span className="text-gray-400 text-xs italic">
                              No GPS Coordinates
                            </span>
                          )}
                        </td>

                        <td className="py-3 px-4 align-middle">
                          <span className="inline-block px-2.5 py-1 rounded text-xs font-semibold bg-gray-50 border border-gray-200 text-gray-700">
                            {row.method || "field-site"}
                          </span>
                        </td>

                        <td className="py-3 px-4 align-middle text-center">
                          <div className="inline-flex flex-col items-center gap-1.5">
                            {photoSrc && (
                              <button
                                type="button"
                                onClick={() => openPhotoModal(photoSrc, title, row)}
                                className="inline-flex items-center gap-1 py-1.5 px-3 rounded-lg bg-[#f0f7f0] hover:bg-[#e0efe0] text-[#237227] text-xs font-bold border border-[#c3e3c3] cursor-pointer transition-colors"
                              >
                                <FiEye /> View Store Image
                              </button>
                            )}
                            {rowUnverified && (
                              <button
                                type="button"
                                onClick={() => handleMarkReviewed([row], empName)}
                                className="inline-flex items-center gap-1 py-1 px-2.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-bold border-none cursor-pointer transition-colors"
                              >
                                <FiCheckCircle /> Mark Reviewed
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Pagination Footer */}
      <div className="mt-5 flex flex-wrap justify-between items-center gap-3 py-4 px-5 bg-white border border-[#edf2ee] rounded-xl shadow-[0_1px_4px_rgba(0,0,0,0.04)]">
        <div className="text-[#677368] text-[0.875rem]">
          {viewMode === "cards" ? (
            <>
              Showing <strong>{totalItems === 0 ? 0 : startIndex + 1}</strong> to{" "}
              <strong>{Math.min(startIndex + pageSize, totalItems)}</strong> of{" "}
              <strong>{totalItems}</strong> {totalItems === 1 ? "day" : "days"}{" "}
              <span className="text-gray-400">
                ({totalRecordCount}{" "}
                {totalRecordCount === 1 ? "record" : "records"})
              </span>
            </>
          ) : (
            <>
              Showing <strong>{totalItems === 0 ? 0 : startIndex + 1}</strong> to{" "}
              <strong>{Math.min(startIndex + pageSize, totalItems)}</strong> of{" "}
              <strong>{totalItems}</strong> records
            </>
          )}
        </div>
        <div className="flex gap-1.5 items-center">
          <button
            type="button"
            className="flex items-center justify-center min-w-[32px] h-8 px-1.5 rounded-lg border border-[#dce3dd] bg-white text-[#677368] text-[0.85rem] font-semibold cursor-pointer outline-none focus:outline-none disabled:opacity-40 disabled:cursor-not-allowed"
            onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
            disabled={currentPage === 1}
          >
            &lt;
          </button>

          {Array.from({ length: totalPages }, (_, i) => i + 1)
            .filter((p) => p === 1 || p === totalPages || Math.abs(currentPage - p) <= 1)
            .map((p, idx, arr) => {
              const isActive = p === currentPage;
              const renderButton = (
                <button
                  key={p}
                  type="button"
                  className={`flex items-center justify-center min-w-[32px] h-8 px-1.5 rounded-lg border text-[0.85rem] font-semibold cursor-pointer outline-none focus:outline-none ${
                    isActive
                      ? "!bg-[#237227] !text-white !border-[#237227]"
                      : "border-[#dce3dd] bg-white text-[#677368]"
                  }`}
                  onClick={() => setCurrentPage(p)}
                >
                  {p}
                </button>
              );

              if (idx > 0 && arr[idx] - arr[idx - 1] > 1) {
                return (
                  <div key={`group-${p}`} className="flex items-center gap-1.5">
                    <span className="text-[#677368] px-0.5">...</span>
                    {renderButton}
                  </div>
                );
              }
              return renderButton;
            })}

          <button
            type="button"
            className="flex items-center justify-center min-w-[32px] h-8 px-1.5 rounded-lg border border-[#dce3dd] bg-white text-[#677368] text-[0.85rem] font-semibold cursor-pointer outline-none focus:outline-none disabled:opacity-40 disabled:cursor-not-allowed"
            onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
            disabled={currentPage === totalPages}
          >
            &gt;
          </button>
        </div>
      </div>

      {/* High-Resolution Photo Lightbox Modal with Details Overlay */}
      {photoModal.visible && (
        <PhotoOverlayModal
          photoModal={photoModal}
          onClose={closePhotoModal}
          onUpdatePhoto={handleUpdatePhoto}
        />
      )}
    </div>
  );
}
