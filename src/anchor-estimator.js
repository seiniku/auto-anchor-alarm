import { destination, point } from "@turf/turf";
import { Geo } from "../shared/geo.js";

// The antenna's swing is only approximately circular: tide, varying rode
// tension and GPS error all move it away from this model.
const SAMPLE_INTERVAL = 60 * 1000;
const MIN_DURATION = 30 * 60 * 1000;
const MAX_SAMPLES = 720;

export class AnchorEstimator {
  constructor() {
    this.samples = [];
  }

  add(position, time) {
    if (!Number.isFinite(time) || !Number.isFinite(position?.latitude) ||
        !Number.isFinite(position?.longitude) || Math.abs(position.latitude) > 90 ||
        Math.abs(position.longitude) > 180)
      return;
    const last = this.samples.at(-1);
    if (last && time - last.time < SAMPLE_INTERVAL)
      return;
    this.samples.push({ position: { ...position }, time });
    if (this.samples.length > MAX_SAMPLES)
      this.samples.shift();
  }

  estimate() {
    const samples = this.samples;
    if (samples.length < 30 || samples.at(-1).time - samples[0].time < MIN_DURATION)
      return null;

    // Local east/north coordinates avoid longitude wrapping and polar scaling.
    const origin = samples[0].position;
    const points = samples.map(({ position }) => {
      const d = Geo.distance(origin, position);
      const a = Geo.bearingTrue(origin, position) * Math.PI / 180;
      return { x: d * Math.sin(a), y: d * Math.cos(a) };
    });
    const n = points.length;
    const mx = points.reduce((s, p) => s + p.x, 0) / n;
    const my = points.reduce((s, p) => s + p.y, 0) / n;
    let xx = 0, xy = 0, yy = 0, xz = 0, yz = 0;
    for (const p of points) {
      const x = p.x - mx, y = p.y - my, z = x * x + y * y;
      xx += x * x;
      xy += x * y;
      yy += y * y;
      xz += x * z;
      yz += y * z;
    }
    const determinant = xx * yy - xy * xy;
    if (determinant <= 0 || determinant / ((xx + yy) ** 2) < 0.02)
      return null;
    const cx = mx + (xz * yy - yz * xy) / (2 * determinant);
    const cy = my + (yz * xx - xz * xy) / (2 * determinant);
    const distances = points.map((p) => Math.hypot(p.x - cx, p.y - cy));
    const radius = distances.reduce((a, b) => a + b, 0) / n;
    const rms = Math.sqrt(distances.reduce((s, d) => s + (d - radius) ** 2, 0) / n);
    if (radius < 10 || rms > Math.min(3, radius * 0.1))
      return null;

    const angles = points.map((p) => {
      const angle = Math.atan2(p.y - cy, p.x - cx);
      return angle < 0 ? angle + 2 * Math.PI : angle;
    }).sort((a, b) => a - b);
    const bins = Array(8).fill(0);
    for (const angle of angles)
      bins[Math.floor(angle / (Math.PI / 4))]++;
    if (bins.filter((count) => count >= 2).length < 6)
      return null;
    let largestGap = angles[0] + 2 * Math.PI - angles.at(-1);
    for (let i = 1; i < angles.length; i++)
      largestGap = Math.max(largestGap, angles[i] - angles[i - 1]);
    if (largestGap > 150 * Math.PI / 180)
      return null;

    const offset = Math.hypot(cx, cy);
    const bearing = Math.atan2(cx, cy) * 180 / Math.PI;
    const [lon, latitude] = destination(
      point([origin.longitude, origin.latitude]), offset, bearing, { units: "meters" },
    ).geometry.coordinates;
    const longitude = ((lon + 180) % 360 + 360) % 360 - 180;
    return { position: { latitude, longitude }, swingRadius: radius, residual: rms, samples: n };
  }
}
