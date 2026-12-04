import assert from "node:assert/strict";
import test from "node:test";
import { LIVE_DATA_CACHE_CONTROL, PUBLIC_DATA_CACHE_CONTROL } from "../../http/cache-control.ts";
import { createTestApp } from "../../test-support/app.ts";

test("browsers ask for the MSC 1v1 ladder each time; the other ladders they keep for 30 s", async () => {
  const { app } = await createTestApp();
  const cases: readonly (readonly [string, string])[] = [
    ["/api/leaderboards/msc/elo1v1", LIVE_DATA_CACHE_CONTROL],
    ["/api/leaderboards/MSC/ELO1V1?limit=10", LIVE_DATA_CACHE_CONTROL],
    ["/api/leaderboards/msc/elo1v1/top?limit=5", LIVE_DATA_CACHE_CONTROL],
    ["/api/leaderboards/msc/whr", PUBLIC_DATA_CACHE_CONTROL],
    ["/api/leaderboards/sms/elo1v1", PUBLIC_DATA_CACHE_CONTROL],
    ["/api/leaderboards/msbl/elo1v1/top", PUBLIC_DATA_CACHE_CONTROL],
  ];
  for (const [url, cacheControl] of cases) {
    const response = await app.inject(url);
    assert.equal(response.statusCode, 200, url);
    assert.equal(response.headers["cache-control"], cacheControl, url);
  }
  await app.close();
});
