import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { MSBL_SAVE, msblSaveWithoutGear } from "../lib/save-files.ts";

// Save tools A/B: each flow runs on the reference and the candidate site. Every step records the status
// line, the editor markup and every exported file (SHA-256), and both runs must match exactly.
const REF_URL = process.env.REF_URL ?? "";
const CAND_URL = process.env.CAND_URL ?? "";

type Entry = Record<string, unknown>;

interface Flow {
  readonly name: string;
  readonly path: string;
  readonly downloads: number;
  readonly run: (page: Page, log: (entry: Entry) => void) => Promise<void>;
}

const MSBL = {
  status: "#msbl-save-editor-status",
  file: "#msbl-save-editor-file-input",
  gear: "#msbl-save-editor-gear-input",
  coins: "#msbl-save-editor-coins",
  panel: ".msbl-save-editor-panel",
};

/** Runs an action that ends in a new status message (the old one is cleared first) and records the page. */
async function step(
  page: Page,
  statusSelector: string,
  snapshotSelector: string,
  label: string,
  log: (entry: Entry) => void,
  action: () => Promise<unknown>,
): Promise<void> {
  await page.locator(statusSelector).evaluate((node) => {
    node.textContent = "";
  });
  await action();
  await expect(page.locator(statusSelector)).not.toHaveText("");
  log({ step: label, ...(await snapshot(page, snapshotSelector)) });
}

async function snapshot(page: Page, selector: string): Promise<Entry> {
  return page.locator(selector).evaluate((node) => ({
    // Download links keep the object URL of the last export, which is random per run.
    html: node.outerHTML.replace(/blob:[^"]*/g, "blob:<url>"),
    values: Array.from(
      node.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input, select, textarea"),
    ).map(
      (field) =>
        `${field.id || field.getAttribute("name") || field.tagName}=${field.value}${field.disabled ? " (disabled)" : ""}`,
    ),
    bodyClass: document.body.className,
  }));
}

async function download(page: Page, selector: string, log: (entry: Entry) => void): Promise<void> {
  const [file] = await Promise.all([page.waitForEvent("download"), page.click(selector)]);
  const bytes = await readFile(await file.path());
  log({
    download: file.suggestedFilename(),
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
}

function binary(name: string, buffer: Buffer): { name: string; mimeType: string; buffer: Buffer } {
  return { name, mimeType: "application/octet-stream", buffer };
}

function xml(name: string, text: string): { name: string; mimeType: string; buffer: Buffer } {
  return { name, mimeType: "text/xml", buffer: Buffer.from(text, "utf8") };
}

const GEAR_PRESET = [
  '<msbl-gear-presets version="1">',
  '  <character id="1" name="Mario" build="1234" />',
  '  <character id="5" name="Rosalina" build="6061" />',
  '  <character id="16" name="Birdo" build="9870" />',
  "</msbl-gear-presets>",
].join("\n");

const FLOWS: readonly Flow[] = [
  {
    name: "msbl: load, coins, cups, all gear, export",
    path: "/msbl-save-editor",
    downloads: 2,
    async run(page, log) {
      const logStep = (label: string, action: () => Promise<unknown>) =>
        step(page, MSBL.status, MSBL.panel, label, log, action);
      await logStep("load", () => page.setInputFiles(MSBL.file, binary("strkrs.save", MSBL_SAVE)));
      await download(page, "#msbl-save-editor-export", log);
      await logStep("coins", () => page.fill(MSBL.coins, "123456789"));
      await logStep("coins too high", () => page.fill(MSBL.coins, "4294967296"));
      await logStep("coins fixed", () => page.fill(MSBL.coins, "4294967295"));
      await logStep("complete cups", () => page.click("#msbl-save-editor-complete-cups"));
      await logStep("complete cups again", () => page.click("#msbl-save-editor-complete-cups"));
      await logStep("have all gear", () => page.click("#msbl-save-editor-have-all"));
      await logStep("have all gear again", () => page.click("#msbl-save-editor-have-all"));
      await download(page, "#msbl-save-editor-export", log);
    },
  },
  {
    name: "msbl: gear presets and invalid files",
    path: "/msbl-save-editor",
    downloads: 1,
    async run(page, log) {
      const logStep = (label: string, action: () => Promise<unknown>) =>
        step(page, MSBL.status, MSBL.panel, label, log, action);
      await logStep("invalid save", () => page.setInputFiles(MSBL.file, binary("broken.save", Buffer.alloc(100))));
      await logStep("load", () => page.setInputFiles(MSBL.file, binary("strkrs.save", MSBL_SAVE)));
      await logStep("preset", () => page.setInputFiles(MSBL.gear, xml("presets.xml", GEAR_PRESET)));
      await logStep("same preset", () => page.setInputFiles(MSBL.gear, xml("presets.xml", GEAR_PRESET)));
      await logStep("duplicate id", () =>
        page.setInputFiles(MSBL.gear, xml("dup.xml", GEAR_PRESET.replace('id="16"', 'id="1"'))),
      );
      await logStep("bad build", () =>
        page.setInputFiles(MSBL.gear, xml("bad.xml", GEAR_PRESET.replace("9870", "98x0"))),
      );
      await logStep("wrong root", () => page.setInputFiles(MSBL.gear, xml("root.xml", '<presets version="1" />')));
      await logStep("broken xml", () => page.setInputFiles(MSBL.gear, xml("syntax.xml", "<msbl-gear-presets")));
      await download(page, "#msbl-save-editor-export", log);
    },
  },
  {
    name: "msbl: gear on a save without gear",
    path: "/msbl-save-editor",
    downloads: 2,
    async run(page, log) {
      const logStep = (label: string, action: () => Promise<unknown>) =>
        step(page, MSBL.status, MSBL.panel, label, log, action);
      const save = binary("strkrs.save", msblSaveWithoutGear());
      await logStep("load", () => page.setInputFiles(MSBL.file, save));
      await logStep("preset", () => page.setInputFiles(MSBL.gear, xml("presets.xml", GEAR_PRESET)));
      await download(page, "#msbl-save-editor-export", log);
      await logStep("reload", () => page.setInputFiles(MSBL.file, save));
      await logStep("have all gear", () => page.click("#msbl-save-editor-have-all"));
      await download(page, "#msbl-save-editor-export", log);
    },
  },
];

async function record(baseUrl: string, flow: Flow, page: Page): Promise<Entry[]> {
  const entries: Entry[] = [];
  await page.goto(new URL(flow.path, baseUrl).href);
  await flow.run(page, (entry) => entries.push(entry));
  return entries;
}

for (const flow of FLOWS) {
  test(`save tools: ${flow.name}`, async ({ browser }) => {
    const context = await browser.newContext({ acceptDownloads: true });
    try {
      const reference = await record(REF_URL, flow, await context.newPage());
      const candidate = await record(CAND_URL, flow, await context.newPage());
      if (process.env.SAVE_TOOLS_DUMP) {
        appendFileSync(
          process.env.SAVE_TOOLS_DUMP,
          `${JSON.stringify({ flow: flow.name, reference })}
`,
        );
      }
      expect(reference.filter((entry) => "download" in entry)).toHaveLength(flow.downloads);
      expect(candidate).toEqual(reference);
    } finally {
      await context.close();
    }
  });
}
