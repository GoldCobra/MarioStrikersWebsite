import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { SCROLLBAR_ROOM_HASH, SCROLLBAR_ROOM_PATH, SCROLLBAR_ROOM_SCRIPT } from "./scrollbar-room.ts";

test("the scrollbar measurement is a classic script under its content hash", () => {
  assert.match(SCROLLBAR_ROOM_HASH, /^[0-9a-f]{12}$/);
  assert.equal(SCROLLBAR_ROOM_PATH, `/js/scrollbar-room.${SCROLLBAR_ROOM_HASH}.js`);
  assert.doesNotMatch(SCROLLBAR_ROOM_SCRIPT, /\b(?:import|export)\b/);
});

test("it sets --scrollbar-room to the probe's scrollbar width and measures again on resize", () => {
  const set: string[] = [];
  let probeWidth = 100;
  let resize: (() => void) | undefined;
  const document = {
    documentElement: {
      append: () => undefined,
      style: { setProperty: (name: string, value: string) => set.push(`${name}=${value}`) },
    },
    createElement: () => ({ style: {}, offsetWidth: 100, clientWidth: probeWidth, remove: () => undefined }),
  };
  const addEventListener = (type: string, listener: () => void) => {
    if (type === "resize") resize = listener;
  };
  probeWidth = 83;
  runInNewContext(SCROLLBAR_ROOM_SCRIPT, { document, addEventListener });
  assert.deepEqual(set, ["--scrollbar-room=17px"]);
  probeWidth = 100;
  resize?.();
  assert.deepEqual(set, ["--scrollbar-room=17px", "--scrollbar-room=0px"]);
});
