// The Admin Panel's XP card (docs/adr/0022) in the API's snake_case: the switch, the testers, today's numbers, the
// counted matches still without XP, and one player's XP with their newest entries. The routes live with the other
// admin routes (modules/admin/routes.ts), behind the admin guard; every change is in the admin audit log.

import {
  GO_LIVE_CONFIRMATION,
  toXpResponse,
  type XpAdminOverview,
  type XpAdminPlayer,
  type XpAdminRefusal,
} from "./service.ts";

export function toAdminXpResponse(overview: XpAdminOverview): Record<string, unknown> {
  const { state } = overview;
  return {
    state: {
      mode: state.mode,
      epoch: state.epoch,
      epoch_started_at: state.epochStartedAt.toISOString(),
      mode_changed_at: state.modeChangedAt.toISOString(),
      updated_by: state.updatedBy,
    },
    testers: overview.testers.map((tester) => ({
      player_id: tester.playerId,
      name: tester.name,
      added_at: tester.addedAt.toISOString(),
      added_by: tester.addedBy,
    })),
    xp_day: overview.xpDay,
    today: overview.today,
    missing: overview.missing,
    last_catch_up: overview.lastCatchUp ? { ...overview.lastCatchUp, at: overview.lastCatchUp.at.toISOString() } : null,
    go_live_confirmation: GO_LIVE_CONFIRMATION,
  };
}

export function toAdminXpPlayerResponse(player: XpAdminPlayer): Record<string, unknown> {
  return {
    player: player.player,
    is_tester: player.isTester,
    xp: toXpResponse(player.xp),
    entries: player.entries.map((entry) => ({
      occurred_at: entry.occurredAt.toISOString(),
      xp_day: entry.xpDay,
      kind: entry.kind,
      source_ref: entry.sourceRef,
      match_id: typeof entry.detail.match_id === "string" ? entry.detail.match_id : null,
      opponent_player_id: entry.opponentPlayerId,
      day_slot: entry.daySlot,
      xp: entry.xp,
      level_before: entry.levelBefore,
      level_after: entry.levelAfter,
      parts: entry.detail.parts ?? null,
      reduced_by: Array.isArray(entry.detail.reduced_by) ? entry.detail.reduced_by : [],
      reason: typeof entry.detail.reason === "string" ? entry.detail.reason : null,
      rules_version: entry.rulesVersion,
      created_at: entry.createdAt.toISOString(),
      created_by: entry.createdBy,
    })),
  };
}

/** A refused change: its status and message. */
export function adminXpRefusal(code: XpAdminRefusal): { status: number; error: string } {
  switch (code) {
    case "UNKNOWN_MODE":
      return { status: 400, error: 'The mode must be "off", "test" or "on".' };
    case "CONFIRM_REQUIRED":
      return { status: 400, error: `Type ${GO_LIVE_CONFIRMATION} to go live.` };
    case "GO_LIVE_FIRST":
      return { status: 409, error: "XP goes on for everyone with the go-live first." };
    case "ALREADY_LIVE":
      return { status: 409, error: "XP is live already; the go-live happens once." };
  }
}
