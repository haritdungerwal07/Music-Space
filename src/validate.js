export class HttpError extends Error {
  constructor(status, message, fieldErrors = null) {
    super(message);
    this.status = status;
    this.fieldErrors = fieldErrors;
  }
}

export function cleanString(val, maxLen = 200) {
  if (val === null || val === undefined) return "";
  return String(val).trim().slice(0, maxLen);
}

export function cleanStringList(val, maxItems = 15, maxItemLen = 40) {
  let list = [];
  if (Array.isArray(val)) {
    list = val;
  } else if (typeof val === "string") {
    list = val.split(",");
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const s = String(item || "").trim().slice(0, maxItemLen);
    if (!s) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

export function cleanHttpUrl(val, fieldName = "referenceUrl") {
  const s = cleanString(val, 600);
  if (!s) return "";
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new HttpError(400, "Please enter a valid URL starting with https:// or http://.", {
      [fieldName]: "Must be a valid http:// or https:// URL.",
    });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new HttpError(400, "Only http:// and https:// URLs are allowed.", {
      [fieldName]: "Only http:// or https:// links are allowed.",
    });
  }
  return parsed.toString();
}

export function slugify(name) {
  const base = String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return base || "band";
}

export function safeJsonArray(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function parseIsoDate(val, fieldName = "date") {
  const s = cleanString(val, 64);
  if (!s) return null;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) {
    throw new HttpError(400, `Invalid ${fieldName}.`, {
      [fieldName]: `Please enter a valid ${fieldName}.`,
    });
  }
  return d.toISOString();
}
