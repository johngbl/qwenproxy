import { test } from "node:test";
import assert from "node:assert/strict";
import type { Page } from "patchright";
import {
  buildDragTrajectory,
  humanDelay,
  humanDrag,
} from "../services/human-behavior.ts";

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

test("humanDrag invokes adjustTargetX while mouse is down and lands on calibrated target without overshoot", async () => {
  const moves: number[] = [];
  let mouseIsDown = false;
  let downCount = 0;
  let upCount = 0;
  let sawHookWhileDown = false;

  const page = {
    mouse: {
      move: async (x: number) => {
        if (mouseIsDown) moves.push(x);
      },
      down: async () => {
        mouseIsDown = true;
        downCount++;
      },
      up: async () => {
        mouseIsDown = false;
        upCount++;
      },
    },
  } as unknown as Page;

  await humanDrag(page, 50, 100, 250, 100, {
    overshoot: false,
    adjustTargetX: async ({ startX, currentX, plannedEndX }) => {
      assert.equal(mouseIsDown, true, "adjustTargetX must run before mouse.up()");
      assert.equal(startX, 50);
      assert.equal(plannedEndX, 250);
      assert.ok(currentX > startX && currentX < plannedEndX);
      sawHookWhileDown = true;
      return 300;
    },
  });

  assert.equal(downCount, 1);
  assert.equal(upCount, 1);
  assert.equal(sawHookWhileDown, true);
  assert.equal(moves[moves.length - 1], 300);
  for (const x of moves) {
    assert.ok(x <= 300, `drag x (${x}) must not overshoot calibrated target 300`);
  }
});
