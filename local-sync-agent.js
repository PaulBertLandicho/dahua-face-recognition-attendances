/**
 * Local Dahua Sync Agent (Paginated)
 *
 * Runs on a computer on the same LAN as the Dahua biometric terminal (e.g. 192.168.111.222),
 * fetches ALL AccessControlCardRec logs beyond Dahua's 1,024-record single-response cap using
 * StartTime cursor pagination (with offset and RecordFinder fallbacks), and pushes them to
 * cPanel's /api/attendance/import endpoint.
 *
 * Usage:
 *   node local-sync-agent.js          (continuous background sync)
 *   node local-sync-agent.js --once   (single sync run and exit)
 */

require("dotenv").config();
require("dotenv").config({ path: ".env.local", override: true });

const http = require("http");
const https = require("https");
const crypto = require("crypto");

const DAHUA_DEVICE_IP = process.env.DAHUA_DEVICE_IP || "192.168.111.222";
const DAHUA_DEVICE_PORT = Number(process.env.DAHUA_DEVICE_PORT || 80);
const DAHUA_USERNAME = process.env.DAHUA_USERNAME || "admin";
const DAHUA_PASSWORD = process.env.DAHUA_PASSWORD || "";
const DAHUA_REQUEST_TIMEOUT_MS = Number(process.env.DAHUA_REQUEST_TIMEOUT_MS || 30000);
const DAHUA_TIMEZONE = process.env.DAHUA_TIMEZONE || "Asia/Manila";

const REMOTE_API_BASE = String(
  process.env.CPANEL_API_URL ||
    process.env.REMOTE_API_URL ||
    process.env.REACT_APP_BACKEND_URL ||
    "https://attendance.multifactors-sales.com"
).replace(/\/+$/, "");
const SYNC_SERVICE_TOKEN = String(
  process.env.SYNC_SERVICE_TOKEN || process.env.ATTENDANCE_IMPORT_TOKEN || ""
).trim();
const LOCAL_SYNC_INTERVAL_MS = Math.max(
  15000,
  Number(process.env.LOCAL_SYNC_INTERVAL_MS || 60000) || 60000
);
const DAHUA_SYNC_LOOKBACK_DAYS = Number(process.env.DAHUA_SYNC_LOOKBACK_DAYS || 0);
const RUN_ONCE = process.argv.includes("--once");

function md5(value) {
  return crypto.createHash("md5").update(value).digest("hex");
}

function parseDigestChallenge(header) {
  return Object.fromEntries(
    [...String(header || "").matchAll(/([a-z]+)=(?:"([^"]*)"|([^,]+))/gi)].map((match) => [
      match[1].toLowerCase(),
      match[2] || match[3].trim(),
    ])
  );
}

function digestResponse(method, requestPath, challenge) {
  const ha1 = md5(`${DAHUA_USERNAME}:${challenge.realm}:${DAHUA_PASSWORD}`);
  const ha2 = md5(`${method}:${requestPath}`);
  const qop = challenge.qop && challenge.qop.split(",")[0].trim();
  const cnonce = crypto.randomBytes(16).toString("hex");
  const nonceCount = "00000001";
  if (qop) {
    const response = md5(`${ha1}:${challenge.nonce}:${nonceCount}:${cnonce}:${qop}:${ha2}`);
    return { response, cnonce, nonceCount, qop };
  }
  return md5(`${ha1}:${challenge.nonce}:${ha2}`);
}

function requestDahua(requestPath, method = "GET", authorization = null, body = null) {
  const transport = DAHUA_DEVICE_PORT === 443 ? https : http;
  return new Promise((resolve, reject) => {
    const requestBody = body == null ? null : JSON.stringify(body);
    const req = transport.request(
      {
        hostname: DAHUA_DEVICE_IP,
        port: DAHUA_DEVICE_PORT,
        path: requestPath,
        method,
        timeout: DAHUA_REQUEST_TIMEOUT_MS,
        headers: {
          ...(authorization ? { Authorization: authorization } : {}),
          ...(requestBody
            ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(requestBody) }
            : {}),
        },
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => resolve({ response: res, body: data }));
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error(`Dahua request timed out (${DAHUA_DEVICE_IP}:${DAHUA_DEVICE_PORT})`));
    });
    req.on("error", reject);
    req.end(requestBody);
  });
}

async function requestDahuaWithDigest(requestPath, method = "GET", payload = null) {
  const first = await requestDahua(requestPath, method, null, payload);
  if (first.response.statusCode !== 401) {
    return first.body;
  }
  const challengeHeader = first.response.headers["www-authenticate"];
  if (!challengeHeader) throw new Error("Dahua device did not provide WWW-Authenticate header.");
  const challenge = parseDigestChallenge(challengeHeader);
  const digest = digestResponse(method, requestPath, challenge);
  const fields = [
    `username="${DAHUA_USERNAME}"`,
    `realm="${challenge.realm}"`,
    `nonce="${challenge.nonce}"`,
    `uri="${requestPath}"`,
    `response="${digest.response || digest}"`,
  ];
  if (digest.qop) fields.push(`qop=${digest.qop}`, `nc=${digest.nonceCount}`, `cnonce="${digest.cnonce}"`);
  if (challenge.opaque) fields.push(`opaque="${challenge.opaque}"`);
  if (challenge.algorithm) fields.push(`algorithm=${challenge.algorithm}`);
  const authenticated = await requestDahua(requestPath, method, `Digest ${fields.join(", ")}`, payload);
  return authenticated.body;
}

async function loginDahuaRpcSession() {
  const firstRaw = await requestDahuaWithDigest("/RPC2_Login", "POST", {
    method: "global.login",
    params: { userName: DAHUA_USERNAME, password: "", clientType: "Web3.0" },
    id: 1,
  });
  const firstData = JSON.parse(firstRaw || "{}");
  const loginParams = firstData.params || {};
  const loginPassword = md5(`${DAHUA_USERNAME}:${loginParams.realm}:${DAHUA_PASSWORD}`).toUpperCase();
  const session = firstData.session || 0;
  const secondRaw = await requestDahuaWithDigest("/RPC2_Login", "POST", {
    method: "global.login",
    params: {
      userName: DAHUA_USERNAME,
      password: loginPassword,
      clientType: "Web3.0",
      authorityType: "Default",
    },
    id: 2,
    session,
  });
  const secondData = JSON.parse(secondRaw || "{}");
  return secondData.session || session;
}

function parseDahuaRows(body) {
  const rows = [];
  for (const line of String(body || "").split(/\r?\n/)) {
    const match = line.match(/^(?:records|users)\[(\d+)\]\.([^=]+)=(.*)$/);
    if (!match) continue;
    const [, index, field, value] = match;
    rows[index] = rows[index] || {};
    rows[index][field] = value.trim();
  }
  return rows.filter(Boolean);
}

function firstValue(row, names) {
  return names.map((name) => row[name]).find((value) => value !== undefined && value !== "") || null;
}

function formatEpochInTimezone(sec, timeZone = DAHUA_TIMEZONE) {
  const d = new Date(sec * 1000);
  if (Number.isNaN(d.getTime())) return null;
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = Object.fromEntries(formatter.formatToParts(d).map((p) => [p.type, p.value]));
  const hourStr = parts.hour === "24" ? "00" : parts.hour;
  return `${parts.year}-${parts.month}-${parts.day} ${hourStr}:${parts.minute}:${parts.second}`;
}

function parseDahuaCreateTimeSec(record) {
  const raw = firstValue(record || {}, ["CreateTime", "Time", "time"]);
  if (raw == null) return null;
  const text = String(raw).trim();
  if (/^\d{10}$/.test(text)) return Number(text);
  if (/^\d{13}$/.test(text)) return Math.floor(Number(text) / 1000);
  const m = text.replace(/\//g, "-").match(/(\d{4})-(\d{1,2})-(\d{1,2})[T\s](\d{1,2}):(\d{2}):(\d{2})/);
  if (m) {
    const pad = (n) => String(n).padStart(2, "0");
    const iso = `${m[1]}-${pad(m[2])}-${pad(m[3])}T${pad(m[4])}:${m[5]}:${m[6]}+08:00`;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
  }
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function getRecordDedupKey(record) {
  if (!record || typeof record !== "object") return "";
  if (record.RecNo !== undefined && record.RecNo !== null && String(record.RecNo).trim() !== "") {
    return `rec:${String(record.RecNo).trim()}`;
  }
  const uid = firstValue(record, ["UserID", "userID", "CardNo"]) || "";
  const t = firstValue(record, ["CreateTime", "Time", "time"]) || "";
  const m = firstValue(record, ["Method", "method"]) || "";
  const type = firstValue(record, ["Type", "type"]) || "";
  return `row:${uid}|${t}|${m}|${type}`;
}

function buildRecordFinderUrl({
  name = "AccessControlCardRec",
  count = 1024,
  startTime = null,
  endTime = null,
  offset = null,
} = {}) {
  const params = [`action=find`, `name=${encodeURIComponent(name)}`];
  if (startTime !== null && startTime !== undefined && String(startTime).trim() !== "") {
    params.push(`StartTime=${encodeURIComponent(String(startTime))}`);
  }
  if (endTime !== null && endTime !== undefined && String(endTime).trim() !== "") {
    params.push(`EndTime=${encodeURIComponent(String(endTime))}`);
  }
  if (offset !== null && offset !== undefined && Number.isFinite(Number(offset)) && Number(offset) > 0) {
    params.push(`offset=${Math.floor(Number(offset))}`);
  }
  if (count !== null && count !== undefined && Number.isFinite(Number(count)) && Number(count) > 0) {
    params.push(`count=${Math.floor(Number(count))}`);
  }
  return `/cgi-bin/recordFinder.cgi?${params.join("&")}`;
}

async function fetchAllDahuaRecords({ startTimeSec = null, endTimeSec = null, pageSize = 1024, maxRecords = 50000, maxPages = 100 } = {}) {
  const name = "AccessControlCardRec";
  const fullPageThreshold = Math.min(pageSize, 1000);
  const allRecordsMap = new Map();

  function ingestBatch(batch) {
    let added = 0;
    let maxSec = null;
    for (const row of batch) {
      const key = getRecordDedupKey(row);
      if (!key) continue;
      if (!allRecordsMap.has(key)) {
        allRecordsMap.set(key, row);
        added += 1;
      }
      const sec = parseDahuaCreateTimeSec(row);
      if (sec !== null && (maxSec === null || sec > maxSec)) {
        maxSec = sec;
      }
    }
    return { added, maxSec };
  }

  // Page 1
  const firstBody = await requestDahuaWithDigest(
    buildRecordFinderUrl({ name, count: pageSize, startTime: startTimeSec, endTime: endTimeSec })
  );
  const firstBatch = parseDahuaRows(firstBody);
  const firstStats = ingestBatch(firstBatch);

  if (firstBatch.length < fullPageThreshold || allRecordsMap.size >= maxRecords) {
    return Array.from(allRecordsMap.values());
  }

  // Strategy 1: StartTime sliding-window pagination (Unix epoch, then formatted datetime)
  let startTimeExhausted = false;
  if (firstStats.maxSec !== null) {
    for (const useStringFormat of [false, true]) {
      let cursorSec = firstStats.maxSec;
      let bumpedSameSecond = false;
      let pagesFetched = 0;
      let strategyHonored = false;

      while (pagesFetched < maxPages && allRecordsMap.size < maxRecords) {
        if (endTimeSec !== null && cursorSec > endTimeSec) {
          startTimeExhausted = true;
          break;
        }
        const startParam = useStringFormat ? formatEpochInTimezone(cursorSec) : String(cursorSec);
        const endParam =
          endTimeSec !== null
            ? useStringFormat
              ? formatEpochInTimezone(endTimeSec)
              : String(endTimeSec)
            : null;
        const body = await requestDahuaWithDigest(
          buildRecordFinderUrl({ name, count: pageSize, startTime: startParam, endTime: endParam })
        );
        const batch = parseDahuaRows(body);
        pagesFetched += 1;
        const { added, maxSec } = ingestBatch(batch);

        if (batch.length < fullPageThreshold) {
          strategyHonored = true;
          startTimeExhausted = true;
          break;
        }
        if (added > 0) {
          strategyHonored = true;
          bumpedSameSecond = false;
          cursorSec = maxSec !== null && maxSec > cursorSec ? maxSec : cursorSec + 1;
          continue;
        }
        if (!bumpedSameSecond) {
          bumpedSameSecond = true;
          cursorSec += 1;
          continue;
        }
        break;
      }

      if (startTimeExhausted) return Array.from(allRecordsMap.values());
      if (strategyHonored) break;
    }
  }

  // Strategy 2: offset pagination fallback
  {
    let offset = allRecordsMap.size;
    let pagesFetched = 0;
    let offsetExhausted = false;
    while (pagesFetched < maxPages && allRecordsMap.size < maxRecords) {
      const body = await requestDahuaWithDigest(
        buildRecordFinderUrl({ name, count: pageSize, startTime: startTimeSec, endTime: endTimeSec, offset })
      );
      const batch = parseDahuaRows(body);
      pagesFetched += 1;
      const { added } = ingestBatch(batch);
      if (batch.length < fullPageThreshold) {
        offsetExhausted = true;
        break;
      }
      if (added === 0) break;
      offset += batch.length;
    }
    if (offsetExhausted) return Array.from(allRecordsMap.values());
  }

  // Strategy 3a: Stateful CGI RecordFinder (factory.create -> startFind -> doFind -> destroy)
  try {
    const createRes = await requestDahuaWithDigest(
      `/cgi-bin/recordFinder.cgi?action=factory.create&name=${encodeURIComponent(name)}`
    );
    const objMatch = String(createRes || "").match(/(?:result|object|token)=(\d+)/i);
    if (objMatch && objMatch[1]) {
      const objectId = objMatch[1];
      try {
        await requestDahuaWithDigest(
          `/cgi-bin/recordFinder.cgi?action=startFind&object=${encodeURIComponent(objectId)}`
        );
        const chunkSize = 500;
        let pagesFetched = 0;
        while (pagesFetched < maxPages * 2 && allRecordsMap.size < maxRecords) {
          const findBody = await requestDahuaWithDigest(
            `/cgi-bin/recordFinder.cgi?action=doFind&object=${encodeURIComponent(objectId)}&count=${chunkSize}`
          );
          const batch = parseDahuaRows(findBody);
          pagesFetched += 1;
          ingestBatch(batch);
          if (batch.length < chunkSize) break;
        }
      } finally {
        await requestDahuaWithDigest(
          `/cgi-bin/recordFinder.cgi?action=destroy&object=${encodeURIComponent(objectId)}`
        ).catch(() => {});
      }
      if (allRecordsMap.size > firstBatch.length) {
        return Array.from(allRecordsMap.values());
      }
    }
  } catch (_) {}

  // Strategy 3b: JSON-RPC2 RecordFinder fallback
  try {
    const session = await loginDahuaRpcSession();
    const createRaw = await requestDahuaWithDigest("/RPC2", "POST", {
      method: "RecordFinder.factory.create",
      params: { name },
      id: 201,
      session,
    });
    const objectId = JSON.parse(createRaw || "{}")?.result;
    if (objectId) {
      try {
        const condition = {};
        if (startTimeSec !== null || endTimeSec !== null) {
          condition.CreateTime = [
            startTimeSec !== null ? startTimeSec : 0,
            endTimeSec !== null ? endTimeSec : Math.floor(Date.now() / 1000) + 86400,
          ];
        }
        await requestDahuaWithDigest("/RPC2", "POST", {
          method: "RecordFinder.startFind",
          params: { condition },
          object: objectId,
          id: 202,
          session,
        });
        const chunkSize = 500;
        let pagesFetched = 0;
        while (pagesFetched < maxPages * 2 && allRecordsMap.size < maxRecords) {
          const doFindRaw = await requestDahuaWithDigest("/RPC2", "POST", {
            method: "RecordFinder.doFind",
            params: { count: chunkSize },
            object: objectId,
            id: 203 + pagesFetched,
            session,
          });
          const records = JSON.parse(doFindRaw || "{}")?.params?.records || [];
          pagesFetched += 1;
          if (!Array.isArray(records) || records.length === 0) break;
          ingestBatch(records);
          if (records.length < chunkSize) break;
        }
      } finally {
        await requestDahuaWithDigest("/RPC2", "POST", {
          method: "RecordFinder.stopFind",
          params: null,
          object: objectId,
          id: 901,
          session,
        }).catch(() => {});
        await requestDahuaWithDigest("/RPC2", "POST", {
          method: "RecordFinder.destroy",
          params: null,
          object: objectId,
          id: 902,
          session,
        }).catch(() => {});
      }
    }
  } catch (_) {}

  return Array.from(allRecordsMap.values());
}

function requestRemoteJson(urlStr, method = "GET", body = null) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const transport = parsed.protocol === "https:" ? https : http;
    const payloadStr = body == null ? null : JSON.stringify(body);
    const headers = {
      ...(SYNC_SERVICE_TOKEN ? { "X-Sync-Token": SYNC_SERVICE_TOKEN } : {}),
      ...(payloadStr
        ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payloadStr) }
        : {}),
    };

    const req = transport.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method,
        timeout: 60000,
        headers,
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (raw += chunk));
        res.on("end", () => {
          let json = {};
          try {
            json = raw ? JSON.parse(raw) : {};
          } catch (e) {
            json = { raw };
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const msg = json?.error?.message || json?.error || raw || `HTTP ${res.statusCode}`;
            return reject(new Error(`Remote ${method} ${parsed.pathname} failed (${res.statusCode}): ${msg}`));
          }
          resolve(json);
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error(`Remote request timed out: ${urlStr}`)));
    req.on("error", reject);
    if (payloadStr) req.write(payloadStr);
    req.end();
  });
}

async function processPendingDeletions(cachedRecords) {
  if (!SYNC_SERVICE_TOKEN) return;
  try {
    const pendingRes = await requestRemoteJson(`${REMOTE_API_BASE}/api/dahua/pending-deletions`, "GET");
    const deletions = Array.isArray(pendingRes?.deletions) ? pendingRes.deletions : [];
    if (!deletions.length) return;

    for (const del of deletions) {
      if (del.type !== "attendance" || !del.person_id || !del.device_time) continue;
      const targetSec = parseDahuaCreateTimeSec({ Time: del.device_time });
      const match = (cachedRecords || []).find((r) => {
        if (!r || !r.RecNo) return false;
        const rPerson = firstValue(r, ["UserID", "userID", "CardNo"]);
        if (rPerson && String(rPerson) !== String(del.person_id)) return false;
        const rSec = parseDahuaCreateTimeSec(r);
        return rSec !== null && targetSec !== null && Math.abs(rSec - targetSec) <= 3;
      });
      if (match && match.RecNo) {
        await requestDahuaWithDigest(
          `/cgi-bin/recordUpdater.cgi?action=remove&name=AccessControlCardRec&recno=${encodeURIComponent(match.RecNo)}`
        );
        console.log(`[Local Sync] Removed RecNo ${match.RecNo} from Dahua for person ${del.person_id} (${del.device_time})`);
      }
      await requestRemoteJson(`${REMOTE_API_BASE}/api/dahua/complete-deletion`, "POST", { id: del.id });
    }
  } catch (err) {
    console.warn("[Local Sync] Pending deletions warning:", err.message);
  }
}

let syncInFlight = false;

async function syncOnce() {
  if (syncInFlight) return;
  syncInFlight = true;
  const startedAt = Date.now();
  try {
    const startTimeSec =
      Number.isFinite(DAHUA_SYNC_LOOKBACK_DAYS) && DAHUA_SYNC_LOOKBACK_DAYS > 0
        ? Math.floor(Date.now() / 1000) - Math.floor(DAHUA_SYNC_LOOKBACK_DAYS * 86400)
        : null;

    const records = await fetchAllDahuaRecords({ startTimeSec });
    if (!records.length) {
      console.log(`[Local Sync] No records returned from Dahua (${DAHUA_DEVICE_IP}:${DAHUA_DEVICE_PORT}).`);
      return;
    }

    await processPendingDeletions(records);

    const importRes = await requestRemoteJson(`${REMOTE_API_BASE}/api/attendance/import`, "POST", {
      records,
    });
    const elapsedMs = Date.now() - startedAt;
    console.log(
      `[Local Sync] Fetched ${records.length} raw Dahua record(s) -> imported ${importRes.count || 0} new scan(s) in ${elapsedMs}ms (${importRes.message || "OK"})`
    );
  } catch (err) {
    console.error(`[Local Sync] Sync error:`, err.message);
  } finally {
    syncInFlight = false;
  }
}

if (require.main === module) {
  console.log(`[Local Sync Agent] Dahua device: http://${DAHUA_DEVICE_IP}:${DAHUA_DEVICE_PORT}`);
  console.log(`[Local Sync Agent] Remote cPanel API: ${REMOTE_API_BASE}`);
  if (!SYNC_SERVICE_TOKEN) {
    console.warn("[Local Sync Agent] WARNING: SYNC_SERVICE_TOKEN is not set in .env/.env.local. Requests to /api/attendance/import will fail with 401.");
  }

  syncOnce().then(() => {
    if (RUN_ONCE) {
      process.exit(0);
    }
    setInterval(syncOnce, LOCAL_SYNC_INTERVAL_MS);
  });
}

module.exports = {
  fetchAllDahuaRecords,
  parseDahuaRows,
  parseDahuaCreateTimeSec,
  syncOnce,
};
