import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDragTrajectory, humanDelay } from "../services/human-behavior.ts";

test("humanDelay stays within bounds", () => {
  assert.equal(humanDelay(100, 200, () => 0), 100);
  assert.equal(humanDelay(100, 200, () => 1), 200);
  assert.equal(humanDelay(100, 200, () => 0.5), 150);
});

test("humanDelay returns min when max is not greater than min", () => {
  assert.equal(humanDelay(250, 250, () => 1), 250);
  assert.equal(humanDelay(250, 100, () => 1), 250);
});

test("buildDragTrajectory respects overshoot=false for full-track Baxia rails", () => {
  const samples = buildDragTrajectory(100, 200, 358, 200, () => 0.5, {
    overshoot: false,
  });
  assert.ok(samples.length >= 30);
  for (const sample of samples) {
    assert.ok(
      sample.x <= 358,
      `sample.x (${sample.x}) must not overshoot endX=358 when overshoot=false`,
    );
  }
  assert.equal(samples[samples.length - 1]!.x, 358);
});
