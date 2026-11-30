// The scrollbar measurement for <head> under its content-hashed name (see src/layouts/scrollbar-room.ts).

import type { APIRoute, GetStaticPaths } from "astro";
import { SCROLLBAR_ROOM_HASH, SCROLLBAR_ROOM_SCRIPT } from "../../layouts/scrollbar-room.ts";

export const getStaticPaths = (() => [{ params: { hash: SCROLLBAR_ROOM_HASH } }]) satisfies GetStaticPaths;

export const GET: APIRoute = () =>
  new Response(SCROLLBAR_ROOM_SCRIPT, { headers: { "Content-Type": "text/javascript; charset=utf-8" } });
