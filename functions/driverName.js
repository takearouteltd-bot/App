"use strict";

/* The name passengers see for a driver. An admin can set a display name on
   the driver's page (drivers/{id}.displayName, e.g. "Sarfraz" for Mohammed
   Sarfraz); without one it is the first name, as before. The full legal
   name stays on the record for admins and fleets. Dec 2026. */

/**
 * Name shown to passengers: display name, else first name.
 * @param {Object} d drivers/{id} data.
 * @param {string} fallback When the record has no name at all.
 * @return {string} At most 40 characters.
 */
function passengerName(d, fallback = "Driver") {
  const data = d || {};
  const chosen = typeof data.displayName === "string" ?
    data.displayName.trim() : "";
  const first = String(data.firstName ||
    String(data.fullName || data.name || "").trim().split(/\s+/)[0] || "")
      .trim();
  return (chosen || first || fallback).slice(0, 40);
}

/**
 * Name on a receipt: display name, else the full name.
 * @param {Object} d drivers/{id} data.
 * @return {string} Possibly empty.
 */
function receiptName(d) {
  const data = d || {};
  const chosen = typeof data.displayName === "string" ?
    data.displayName.trim() : "";
  return (chosen || data.fullName ||
    [data.firstName, data.lastName].filter(Boolean).join(" ") || "")
      .slice(0, 80);
}

module.exports = {passengerName, receiptName};
