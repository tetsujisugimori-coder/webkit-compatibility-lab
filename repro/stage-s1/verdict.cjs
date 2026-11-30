"use strict";

const observationFields = ["url", "selection", "details", "visible"];
const recordKinds = ["snapshot", "event", "gap", "crash", "end"];

function classify(spec, records) {
  const result = (status, reason, seq = null) => ({ status, reason, seq });
  if (!spec || typeof spec !== "object" || !Array.isArray(records)) {
    return result("UNKNOWN", "invalid-contract");
  }
  const { generation, target, mode, initialDocument, start, deadline } = spec;
  if (!Number.isSafeInteger(generation) || generation < 1 ||
      typeof target !== "string" || !target || !["hash", "document"].includes(mode) ||
      typeof initialDocument !== "string" || !initialDocument ||
      !Number.isFinite(start) || !Number.isFinite(deadline) || deadline <= start) {
    return result("UNKNOWN", "invalid-contract");
  }

  let previous = start;
  let seq = 0;
  let gap = false;
  let superseded = false;
  let observedSnapshot = false;
  const documentLifecycle = new Map();
  const transitionTargets = new Map([[generation, target]]);

  for (const r of records) {
    if (!r || r.seq !== seq + 1 || !Number.isFinite(r.t) ||
        r.t < previous || !recordKinds.includes(r.kind)) {
      return result("UNKNOWN", "invalid-trace");
    }
    seq = r.seq;
    previous = r.t;
    if (r.t > deadline) return result("UNKNOWN", "late-record-without-deadline");
    if (r.kind === "gap") {
      gap = true;
      continue;
    }
    if (r.kind === "crash") return result("ABNORMAL_STOP", "crash", seq);
    if (r.kind === "end") {
      if (gap || !observedSnapshot || r.t !== deadline || r.complete !== true) {
        return result("UNKNOWN", "incomplete-observation", seq);
      }
      return result("TIMEOUT", "not-ready-by-deadline", seq);
    }

    if (r.kind === "event") {
      if (typeof r.name !== "string" || !r.name) gap = true;
      if (r.name === "transition-start") {
        if (!Number.isSafeInteger(r.generation) || r.generation < 1) {
          gap = true;
          continue;
        }
        if (r.generation > generation) superseded = true;
        if ("target" in r) {
          const earlierTarget = transitionTargets.get(r.generation);
          if (typeof r.target !== "string" || !r.target ||
              (earlierTarget !== undefined && earlierTarget !== r.target)) {
            gap = true;
          } else {
            transitionTargets.set(r.generation, r.target);
          }
        }
      }
      if (mode === "document" && ["DOMContentLoaded", "load"].includes(r.name)) {
        if (typeof r.document !== "string" || !r.document) {
          gap = true;
        } else if (r.document !== initialDocument) {
          const earlier = documentLifecycle.get(r.document);
          const loadEvent = r.name === "load";
          if (earlier?.loadEvent && !loadEvent) {
            gap = true;
          } else {
            documentLifecycle.set(r.document, {
              domContentLoaded: true,
              load: loadEvent || earlier?.load === true,
              loadEvent,
            });
          }
        }
      }
      continue;
    }

    if (typeof r.document !== "string" || !r.document ||
        !observationFields.every(key => {
          const observed = r[key];
          return observed && Number.isSafeInteger(observed.generation) &&
            observed.generation >= 0 && typeof observed.target === "string" &&
            typeof observed.ok === "boolean";
        })) {
      gap = true;
      continue;
    }

    const sameDocument = r.document === initialDocument;
    if (mode === "document" && !sameDocument) {
      const { domContentLoaded, load } = r;
      const earlier = documentLifecycle.get(r.document);
      if (typeof domContentLoaded !== "boolean" || typeof load !== "boolean" ||
          (load && !domContentLoaded) || (earlier?.domContentLoaded && !domContentLoaded) ||
          (earlier?.load && !load)) {
        gap = true;
        continue;
      }
      documentLifecycle.set(r.document, { domContentLoaded, load, loadEvent: earlier?.loadEvent === true });
    }
    observedSnapshot = true;

    if (observationFields.some(key => r[key].generation > generation)) superseded = true;
    const lifecycleReady = mode === "hash" ? sameDocument :
      !sameDocument && r.domContentLoaded && r.load;
    const ready = observationFields.every(key => {
      const observed = r[key];
      return observed.generation === generation && observed.target === target && observed.ok;
    });
    if (!gap && !superseded && lifecycleReady && ready) {
      return result("PASS", "same-generation-ready", seq);
    }
  }
  return result("UNKNOWN", "missing-terminal-observation");
}

module.exports = { classify };
