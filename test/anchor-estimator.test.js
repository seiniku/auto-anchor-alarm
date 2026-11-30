import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { AnchorEstimator } from "../src/anchor-estimator.js";
import createPlugin from "../src/index.js";
import { Geo } from "../shared/geo.js";
import { createMockApp } from "./mockApp.js";
import { ANCHOR, vesselAt } from "./helpers.js";

function feed(estimator, anchor, degrees, radius = 30) {
  for (let i = 0; i <= 36; i++) {
    const position = vesselAt(anchor, radius, degrees * i / 36);
    position.longitude = ((position.longitude + 180) % 360 + 360) % 360 - 180;
    estimator.add(position, i * 60000);
  }
  return estimator.estimate();
}

describe("drift circle fit", () => {
  test("finds the center and swing radius, including across the date line", () => {
    for (const center of [ANCHOR, { latitude: 30, longitude: 179.99999 }]) {
      const estimate = feed(new AnchorEstimator(), center, 360);
      assert.ok(estimate);
      assert.ok(Math.abs(estimate.position.longitude) <= 180);
      assert.ok(Geo.distance(center, estimate.position) < 0.1);
      assert.ok(Math.abs(estimate.swingRadius - 30) < 0.1);
      assert.ok(estimate.residual < 0.1);
    }
  });

  test("rejects a short arc, stationary data and a distorted swing", () => {
    assert.equal(feed(new AnchorEstimator(), ANCHOR, 90), null);
    assert.equal(feed(new AnchorEstimator(), ANCHOR, 360, 2), null);
    const estimator = new AnchorEstimator();
    for (let i = 0; i <= 36; i++)
      estimator.add(vesselAt(ANCHOR, i % 2 ? 20 : 40, i * 10), i * 60000);
    assert.equal(estimator.estimate(), null);
  });

  test("fits a noisy swing but rejects excessive radial scatter", () => {
    for (const noise of [2, 6]) {
      const estimator = new AnchorEstimator();
      for (let i = 0; i <= 36; i++)
        estimator.add(vesselAt(ANCHOR, 30 + noise * Math.sin(i * 2.3), i * 10), i * 60000);
      const estimate = estimator.estimate();
      if (noise === 2) {
        assert.ok(estimate);
        assert.ok(Geo.distance(estimate.position, ANCHOR) < 1);
      } else {
        assert.equal(estimate, null);
      }
    }
  });

  test("requires thirty minutes and ignores duplicate and invalid timestamps", () => {
    const estimator = new AnchorEstimator();
    for (let i = 0; i < 30; i++)
      estimator.add(vesselAt(ANCHOR, 30, i * 12), i * 60000);
    estimator.add(ANCHOR, 1);
    estimator.add(ANCHOR, NaN);
    assert.equal(estimator.samples.length, 30);
    assert.equal(estimator.estimate(), null);
  });
});

describe("drift detection integration", () => {
  function setup(mode) {
    const h = createMockApp();
    const plugin = createPlugin(h.app);
    plugin.configuration = {
      state: "emergency",
      anchorDetectionMode: mode,
      enableEngineCheck: false,
      zone: JSON.stringify({ type: "circle", radius: 60, position: vesselAt(ANCHOR, 8, 90) }),
    };
    plugin.alarm_state = "normal";
    return { h, plugin };
  }

  function swing(h, plugin, start) {
    for (let i = 0; i <= 36; i++) {
      const position = vesselAt(ANCHOR, 30, i * 10);
      const time = start + i * 60000;
      Date.now = () => time;
      h.setSelfPath("navigation.position.value", position);
      plugin.handlePositionUpdate({ updates: [{
        timestamp: new Date(time).toISOString(),
        values: [{ path: "navigation.position", value: position }],
      }] });
    }
  }

  test("manual mode offers an estimate and applies only the reviewed version", () => {
    const { h, plugin } = setup("manual");
    const now = Date.now;
    try {
      swing(h, plugin, now() - 36 * 60000);
      const estimate = plugin.anchorEstimate;
      assert.ok(estimate);
      assert.ok(Geo.distance(estimate.position, ANCHOR) < 0.1);
      assert.throws(() => plugin.applyAnchorEstimate(false, "old"));
      plugin.applyAnchorEstimate(false, estimate.timestamp);
      const zone = JSON.parse(plugin.configuration.zone);
      assert.equal(zone.radius, 60);
      assert.ok(Geo.distance(zone.position, ANCHOR) < 0.1);
      assert.equal(plugin.configuration.anchorDetectionApplied, true);
      assert.equal(plugin.anchorEstimate, null);
    } finally {
      Date.now = now;
    }
  });

  test("automatic mode moves only once and keeps the configured radius", () => {
    const { h, plugin } = setup("automatic");
    const now = Date.now;
    try {
      swing(h, plugin, now() - 36 * 60000);
      const zone = JSON.parse(plugin.configuration.zone);
      assert.ok(Geo.distance(zone.position, ANCHOR) < 0.1);
      assert.equal(zone.radius, 60);
      assert.equal(plugin.configuration.anchorDetectionApplied, true);
      assert.equal(h.calls.savePluginOptions.length, 1);
    } finally {
      Date.now = now;
    }
  });

  test("a fix outside the watch locks detection and cannot be used to follow a drag", () => {
    const { h, plugin } = setup("automatic");
    const now = Date.now;
    try {
      const time = now();
      const position = vesselAt(ANCHOR, 100, 0);
      h.setSelfPath("navigation.position.value", position);
      plugin.handlePositionUpdate({ updates: [{
        timestamp: new Date(time).toISOString(),
        values: [{ path: "navigation.position", value: position }],
      }] });
      assert.equal(plugin.configuration.anchorDetectionLocked, true);
      assert.equal(plugin.alarm_state, "emergency");
      swing(h, plugin, time + 60000);
      assert.equal(plugin.anchorEstimate, null);
      assert.equal(plugin.configuration.anchorDetectionApplied, undefined);
    } finally {
      Date.now = now;
    }
  });

  test("stale fixes, engine activity and gaps discard the estimate", () => {
    const { h, plugin } = setup("manual");
    const now = Date.now;
    try {
      swing(h, plugin, now() - 36 * 60000);
      assert.ok(plugin.anchorEstimate);
      const time = Date.now();
      const position = vesselAt(ANCHOR, 30, 0);
      Date.now = () => time + 180000;
      assert.throws(() => plugin.applyAnchorEstimate(false, plugin.anchorEstimate.timestamp));
      plugin.observeAnchorDrift(position, Date.now());
      assert.equal(plugin.anchorEstimate, null);
      assert.equal(plugin.anchorEstimator.samples.length, 1);
      h.setSelfPath("propulsion", {
        main: { state: { value: "started", timestamp: new Date(Date.now()).toISOString() } },
      });
      plugin.observeAnchorDrift(position, Date.now() + 1000);
      assert.equal(plugin.anchorEstimator.samples.length, 0);
    } finally {
      Date.now = now;
    }
  });

  test("automatic correction remains locked after restoring the saved configuration", () => {
    const { h, plugin } = setup("automatic");
    const now = Date.now;
    try {
      swing(h, plugin, now() - 36 * 60000);
      const restored = createPlugin(h.app);
      restored.configuration = structuredClone(plugin.configuration);
      restored.alarm_state = "normal";
      h.reset();
      swing(h, restored, Date.now() + 60000);
      assert.equal(restored.configuration.anchorDetectionApplied, true);
      assert.equal(h.calls.savePluginOptions.length, 0);
    } finally {
      Date.now = now;
    }
  });

  test("will not apply a correction larger than a quarter of the alarm radius", () => {
    const { h, plugin } = setup("automatic");
    const now = Date.now;
    try {
      plugin.configuration.zone = JSON.stringify({
        type: "circle",
        radius: 60,
        position: vesselAt(ANCHOR, 16, 90),
      });
      swing(h, plugin, now() - 36 * 60000);
      assert.equal(plugin.anchorEstimate, null);
      assert.equal(plugin.configuration.anchorDetectionApplied, undefined);
      assert.equal(h.calls.savePluginOptions.length, 0);
    } finally {
      Date.now = now;
    }
  });

  test("a new drop resets both detection locks", () => {
    const { h, plugin } = setup("automatic");
    plugin.configuration.anchorDetectionLocked = true;
    plugin.configuration.anchorDetectionApplied = true;
    h.setSelfPath("navigation.position.value", ANCHOR);
    plugin.dropAnchor({ position: ANCHOR, zone: { type: "circle", radius: 60 } });
    assert.equal(plugin.configuration.anchorDetectionLocked, false);
    assert.equal(plugin.configuration.anchorDetectionApplied, false);
    plugin.releaseWatchResources();
  });
});
