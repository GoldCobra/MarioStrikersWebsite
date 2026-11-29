import assert from "node:assert/strict";
import test from "node:test";
import { snapToDevicePixels } from "./popup.ts";

/** A card stand-in whose top (CSS px) moves with its own style.top, as position: relative does. */
function fakeCard(centredTop: number): HTMLElement {
  const card = {
    style: { top: "" },
    getBoundingClientRect: () => ({ top: centredTop + (parseFloat(card.style.top) || 0) }),
  };
  return card as unknown as HTMLElement;
}

function withRatio(ratio: number, run: () => void): void {
  const global = globalThis as { window?: unknown };
  const before = global.window;
  global.window = { devicePixelRatio: ratio };
  try {
    run();
  } finally {
    global.window = before;
  }
}

test("a card centred inside a pixel is moved onto the nearest whole device pixel", () => {
  withRatio(1.25, () => {
    const card = fakeCard(383.78);
    snapToDevicePixels(card);
    const top = card.getBoundingClientRect().top * 1.25;
    assert.ok(Math.abs(top - Math.round(top)) < 1e-9);
    assert.ok(Math.abs(parseFloat(card.style.top)) <= 0.4);
  });
  withRatio(1, () => {
    const card = fakeCard(120.5);
    snapToDevicePixels(card);
    assert.equal(card.getBoundingClientRect().top % 1, 0);
  });
});

test("a card already on whole pixels keeps no shift, and an old shift is dropped", () => {
  withRatio(2, () => {
    const card = fakeCard(64.5);
    card.style.top = "0.3px";
    snapToDevicePixels(card);
    assert.equal(card.style.top, "");
  });
});
