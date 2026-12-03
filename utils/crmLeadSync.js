/**
 * Sends website leads to the Smriti CRM through its signed Lead API.
 *
 * Settings (environment):
 *   CRM_LEAD_API_URL     https://crm-api.smritiivf.com/api/v1/capture/forms/<key>  (Integrations → Lead API)
 *   CRM_LEAD_API_SECRET  the signing secret shown once when that connection is created
 *   CRM_CONSENT_VERSION  optional, the version of the "I agree to be contacted" text (default "website-v1")
 *
 * Each request is signed: X-Smriti-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256("<t>.<raw body>")>.
 * The CRM answers 202 for new and repeat enquiries alike (a repeat on an open lead is added to that lead).
 * Nothing here logs a phone number or name.
 */
const crypto = require("crypto");
const axios = require("axios");
const Lead = require("../models/lead.models");

function crmConfigured() {
  return Boolean(process.env.CRM_LEAD_API_URL && process.env.CRM_LEAD_API_SECRET);
}

/** The CRM's lead body: phone, name, consent, and where on the website the lead came from. */
function buildCrmBody({ name, mobile, city_name, source }) {
  const formSource = String(source || "website").slice(0, 100);
  const body = {
    fullName: String(name || "").trim().slice(0, 150) || undefined,
    phone: String(mobile || "").replace(/\s+/g, "").trim(),
    // Every website form says "By submitting this form, I agree to be contacted by Smriti IVF".
    consent: { given: true, noticeVersion: process.env.CRM_CONSENT_VERSION || "website-v1" },
    utm: {
      source: /google/i.test(formSource) ? "google" : "website",
      medium: /google/i.test(formSource) ? "cpc" : "web_form",
      content: formSource,
      ...(city_name ? { term: String(city_name).slice(0, 100) } : {}),
    },
  };
  return body;
}

function sign(secret, raw, now = Date.now()) {
  const t = Math.floor(now / 1000);
  const v1 = crypto.createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex");
  return `t=${t},v1=${v1}`;
}

/** Sends one lead; resolves with the CRM's HTTP status. Throws on network errors and non-2xx answers. */
async function postToCrm(lead) {
  const raw = JSON.stringify(buildCrmBody(lead));
  const resp = await axios.post(process.env.CRM_LEAD_API_URL, raw, {
    headers: {
      "Content-Type": "application/json",
      "X-Smriti-Signature": sign(process.env.CRM_LEAD_API_SECRET, raw),
    },
    timeout: 15000,
    transformRequest: [(d) => d], // send the exact string that was signed
  });
  return resp.status;
}

/** Sends a stored lead and records the outcome on it (crm.syncStatus: sent / failed / skipped). */
async function syncLeadToCrm(leadDoc) {
  if (!crmConfigured()) {
    await Lead.updateOne(
      { _id: leadDoc._id },
      { $set: { "crm.syncStatus": "skipped", "crm.lastError": "CRM_LEAD_API_URL / CRM_LEAD_API_SECRET not set" } },
    );
    return;
  }
  try {
    const status = await postToCrm(leadDoc);
    await Lead.updateOne(
      { _id: leadDoc._id },
      { $set: { "crm.syncStatus": "sent", "crm.httpStatus": status, "crm.lastError": null, "crm.lastSyncAt": new Date() }, $inc: { "crm.attempts": 1 } },
    );
  } catch (e) {
    const status = e?.response?.status ?? null;
    const code = e?.response?.data?.error?.code || e?.code || "ERROR";
    await Lead.updateOne(
      { _id: leadDoc._id },
      {
        $set: { "crm.syncStatus": "failed", "crm.httpStatus": status, "crm.lastError": String(code).slice(0, 200), "crm.lastSyncAt": new Date() },
        $inc: { "crm.attempts": 1 },
      },
    );
  }
}

const RETRY_EVERY_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 6;

/**
 * Retries leads the CRM did not receive (network down, CRM deploying): every 10 minutes, up to 6 tries, for leads
 * from the last 3 days. A 4xx answer other than 429 is not retried (the request itself is wrong).
 */
async function retryFailedCrmSyncs() {
  if (!crmConfigured()) return;
  const since = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  const due = await Lead.find({
    createdAt: { $gte: since },
    "crm.syncStatus": { $in: ["failed", "pending"] },
    "crm.attempts": { $lt: MAX_ATTEMPTS },
    $or: [{ "crm.httpStatus": null }, { "crm.httpStatus": { $gte: 500 } }, { "crm.httpStatus": 429 }],
  })
    .sort({ createdAt: 1 })
    .limit(50);
  for (const lead of due) await syncLeadToCrm(lead);
}

function startCrmRetryLoop() {
  setInterval(() => {
    retryFailedCrmSyncs().catch((e) => console.error("CRM retry loop:", e.message));
  }, RETRY_EVERY_MS).unref();
}

module.exports = { buildCrmBody, sign, syncLeadToCrm, retryFailedCrmSyncs, startCrmRetryLoop, crmConfigured };
