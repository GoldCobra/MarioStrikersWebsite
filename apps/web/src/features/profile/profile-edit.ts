// Editing on the profile page itself. A pencil opens one field (the title, the country, the Switch code) for
// editing without saving it. The title is picked from the member's titles, each shown in its look (colour and
// glow). A click outside an open field closes it again; what was entered stays in the draft.
// Every change is kept in a draft, marked as unsaved, until SAVE sends the whole profile in one request
// (PUT /api/profile/me/editable) or DISCARD drops it. When the profile was changed elsewhere meanwhile (in
// Discord), the draft is laid on top of what is saved now, so nothing is overwritten unseen. Every account edits
// its profile, on the Discord server or not (docs/adr/0017).

import { escapeHtml } from "@ms/shared/html";
import type { FieldError } from "@ms/shared/friend-codes";
import { loginPath } from "@ms/shared/site/navigation";
import { createDropdown, type DropdownOption } from "../../lib/dropdown.ts";
import { playerTitleHtml, showFlag } from "../players/player-profile-view.ts";
import { countryLabel, countryOptions, flagImage, NO_COUNTRY_LABEL } from "./country-select.ts";
import { bindFriendCodeInput } from "./friend-code-input.ts";
import {
  COUNTRY_FIELD,
  SWITCH_FIELD,
  TITLE_FIELD,
  changedFields,
  checkDraft,
  createDraft,
  errorsByField,
  parseStoredDraft,
  rebaseDraft,
  type Blocks,
  type Draft,
  type EditableProfile,
  type FieldErrors,
  type SavedProfile,
  type StoredDraft,
} from "./profile-edit-state.ts";
import { createEditBar } from "./edit-bar.ts";
import { showToast } from "./profile-toasts.ts";

const API_URL = "/api/profile/me/editable";
const DRAFT_KEY = "ms-profile-edit-draft";

const MESSAGES = {
  saved: "Changes saved.",
  unchanged: "Nothing was changed.",
  discarded: "Changes discarded.",
  checkFields: "Check the marked fields.",
  saveFailed: "Your changes could not be saved right now. Please try again.",
  tooMany: "Too many requests. Please try again in a minute.",
  loginExpired: "Your login has expired. Your changes are kept for the next login.",
  changedElsewhere: "Your profile was changed elsewhere (for example in Discord) meanwhile.",
  checkAgain: "Your changes are kept on top of it. Check them and save again.",
  conflict: "Also changed elsewhere meanwhile. Check it and save again.",
  draftRestored: "Your unsaved changes from before the login are back. Check them and save.",
  unsaved: "Unsaved changes",
  saving: "Saving…",
  confirmDiscard: "Discard all unsaved changes?",
  noTitle: "No player title",
  titleLocked: "Locked by a moderator until",
} as const;

/** A title of shame's deadline, in the viewer's time zone (as My Club writes its times). */
const LOCK_TIME = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short" });

const icon = (paths: string): string =>
  `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">${paths}</svg>`;

const ICONS = {
  pencil: icon('<path d="M11.4 1.6 14.4 4.6 5.3 13.7 1.6 14.4 2.3 10.7Z" fill="currentColor"/>'),
  cross: icon(
    '<path d="M3.9 2.5 8 6.6l4.1-4.1 1.4 1.4L9.4 8l4.1 4.1-1.4 1.4L8 9.4l-4.1 4.1-1.4-1.4L6.6 8 2.5 3.9Z" fill="currentColor"/>',
  ),
} as const;

interface ErrorBody {
  readonly code?: string;
  readonly fields?: readonly FieldError[];
  readonly current?: EditableProfile;
}

export interface ProfileEditorOptions {
  /** The profile card on the page (#player-profile-page). */
  readonly root: HTMLElement;
  readonly profile: EditableProfile;
  /** Renders the card again from the saved profile, after a save. */
  readonly reload: () => Promise<void>;
}

function savedOf(profile: EditableProfile): SavedProfile {
  return {
    title: profile.title,
    country: profile.country,
    switch_code: profile.switch_code,
  };
}

/** A title as the list shows it: its game's ball, FULL CAPS, its look. */
function titleOption(title: { code: string; name: string; style: string; game_code?: string }): DropdownOption {
  return {
    value: title.code,
    label: title.name,
    html: playerTitleHtml(title.name, title.style, title.game_code, "dropdown-text"),
  };
}

/**
 * The title list: "No player title", then only the member's titles, in the order the API sends them (by
 * category and each category's own rule, titles/availability.ts), each as every view shows a title (its
 * game's ball, FULL CAPS, its look); no category names. A title of shame whose deadline has passed comes first: it
 * stays the field's value until the member picks another title, which ends it (docs/adr/0021).
 */
function titleOptions(titles: EditableProfile["titles"], shame: EditableProfile["shame_title"]): DropdownOption[] {
  return [
    ...(shame ? [titleOption(shame)] : []),
    {
      value: "",
      label: MESSAGES.noTitle,
      html: `<span class="dropdown-text profile-title-none">${escapeHtml(MESSAGES.noTitle)}</span>`,
    },
    ...titles.map(titleOption),
  ];
}

function digitFields(label: string, blocks: Blocks, describedBy: string): string {
  const field = (index: number): string =>
    `<input class="profile-edit-digits" type="text" inputmode="numeric" autocomplete="off" maxlength="4" spellcheck="false" enterkeyhint="${index === 2 ? "done" : "next"}" value="${escapeHtml(blocks[index] ?? "")}" aria-label="${escapeHtml(label)}, digits ${String(index * 4 + 1)} to ${String(index * 4 + 4)}" aria-describedby="${escapeHtml(describedBy)}">`;
  const dash = '<span class="profile-edit-dash" aria-hidden="true">-</span>';
  return field(0) + dash + field(1) + dash + field(2);
}

function iconButton(attributes: string, label: string, svg: string, className = "profile-edit-icon"): string {
  return `<button class="${className}" type="button" ${attributes} aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">${svg}</button>`;
}

function rowActions(html: string): string {
  return `<span class="profile-row-actions">${html}</span>`;
}

function blocksCode(blocks: Blocks): string {
  return blocks.every((block) => block.length === 4) ? blocks.join("-") : blocks.filter(Boolean).join("-");
}

/** Id-safe text of a field key ("switch" → "profile-field-switch"). */
function fieldId(field: string): string {
  return `profile-field-${field.replace(/[^a-z0-9-]/gi, "-")}`;
}

/** Adds the editing to the profile card; the card is rendered anew from the saved profile after a save. */
export function createProfileEditor({ root, profile: initial, reload }: ProfileEditorOptions): void {
  let profile = initial;
  let base: SavedProfile = savedOf(profile);
  let draft: Draft = createDraft(base);
  let countries = countryOptions(profile.countries);
  const openFields = new Set<string>();
  let errors: FieldErrors = new Map();
  let saving = false;
  let confirming = false;
  /** How often the lines were drawn; a click outside a field draws them only if nothing else did. */
  let renders = 0;

  const dirty = (): boolean => changedFields(draft, base).size > 0;
  const list = (key: string): HTMLElement | null => root.querySelector<HTMLElement>(`[data-list="${key}"]`);
  const nameOf = (code: string): string =>
    countryLabel(code, profile.countries.find((country) => country.code === code)?.name);
  const titleOf = (code: string) =>
    profile.titles.find((title) => title.code === code) ??
    (profile.shame_title?.code === code && code ? { ...profile.shame_title, game_code: "" } : undefined);
  const titleNameOf = (code: string): string => titleOf(code)?.name ?? code.toUpperCase();

  // -------------------------------------------------------------------------------------------------
  // Fields

  function errorHtml(field: string): string {
    const messages = errors.get(field) ?? [];
    return `<p id="${fieldId(field)}-error" class="profile-edit-error" role="alert"${messages.length ? "" : " hidden"}>${escapeHtml(messages.join(" "))}</p>`;
  }

  function pencil(field: string, label: string): string {
    return rowActions(iconButton(`data-edit-open="${escapeHtml(field)}"`, label, ICONS.pencil));
  }

  function viewRow(field: string, inner: string, actions: string, extraClass = ""): string {
    return `<div class="player-popup-code-row${extraClass}" data-field-row="${escapeHtml(field)}">${inner}<span class="visually-hidden" data-unsaved-note hidden>(unsaved)</span>${actions}</div>`;
  }

  function editRow(field: string, kind: string, inner: string): string {
    return `<div class="profile-edit-row is-${kind}" data-field-row="${escapeHtml(field)}" data-edit-row>${inner}<span class="visually-hidden" data-unsaved-note hidden>(unsaved)</span>${errorHtml(field)}</div>`;
  }

  function showSection(mount: HTMLElement): void {
    const section = mount.closest<HTMLElement>(".player-popup-section");
    if (section) section.hidden = false;
  }

  /** "Player Title" as its own section, before the country: only on this page, not in the popup. */
  function titleSection(): HTMLElement | null {
    let mount = list("title");
    if (mount) return mount;
    const next = (list("country") ?? list("fc-switch"))?.closest(".player-popup-section");
    if (!next) return null;
    const section = document.createElement("section");
    section.className = "player-popup-section profile-title-section";
    section.innerHTML =
      '<h3 id="profile-title-label" class="player-popup-section-title">Player Title</h3><div class="player-popup-code-list" data-list="title"></div>';
    next.before(section);
    mount = section.querySelector<HTMLElement>("[data-list='title']");
    return mount;
  }

  function renderTitle(): void {
    const mount = titleSection();
    if (!mount) return;
    if (openFields.has(TITLE_FIELD)) {
      mount.innerHTML = editRow(TITLE_FIELD, "title", "");
      const select = createDropdown({
        id: "profile-title-select",
        labelledBy: "profile-title-label",
        describedBy: `${fieldId(TITLE_FIELD)}-error`,
        options: titleOptions(profile.titles, profile.shame_title),
        value: draft.title,
        className: "profile-title-select",
        onChange: (value) => {
          draft = { ...draft, title: value };
          clearError(TITLE_FIELD);
          refresh();
        },
      });
      select.setInvalid(errors.has(TITLE_FIELD));
      mount.querySelector<HTMLElement>("[data-edit-row]")?.prepend(select.element);
      return;
    }
    const title = titleOf(draft.title);
    // Until a title of shame's deadline the title cannot change: no pencil, and a hint under the line says until when.
    const lock = profile.shame_title?.locked ? profile.shame_title : null;
    const hint = lock
      ? `<p class="profile-row-hint">${escapeHtml(`${MESSAGES.titleLocked} ${LOCK_TIME.format(new Date(lock.locked_until))}.`)}</p>`
      : "";
    mount.innerHTML =
      viewRow(
        TITLE_FIELD,
        title
          ? playerTitleHtml(title.name, title.style, title.game_code, "player-popup-code-value")
          : `<span class="player-popup-code-value">${escapeHtml(MESSAGES.noTitle)}</span>`,
        lock ? "" : pencil(TITLE_FIELD, "Change your title"),
        title ? " profile-title-row" : " profile-title-row profile-code-missing",
      ) + hint;
  }

  /** "Country" as its own section, before the Switch code: only on this page, not in the popup. */
  function countrySection(): HTMLElement | null {
    let mount = list("country");
    if (mount) return mount;
    const switchSection = list("fc-switch")?.closest(".player-popup-section");
    if (!switchSection) return null;
    const section = document.createElement("section");
    section.className = "player-popup-section profile-country-section";
    section.innerHTML =
      '<h3 id="profile-country-label" class="player-popup-section-title">Country</h3><div class="player-popup-code-list" data-list="country"></div>';
    switchSection.before(section);
    mount = section.querySelector<HTMLElement>("[data-list='country']");
    return mount;
  }

  function renderCountry(): void {
    const mount = countrySection();
    if (!mount) return;
    if (openFields.has(COUNTRY_FIELD)) {
      mount.innerHTML = editRow(COUNTRY_FIELD, "country", "");
      const row = mount.querySelector<HTMLElement>("[data-edit-row]");
      const select = createDropdown({
        id: "profile-country-select",
        labelledBy: "profile-country-label",
        describedBy: `${fieldId(COUNTRY_FIELD)}-error`,
        options: countries,
        value: draft.country,
        className: "profile-country-select",
        onChange: (value) => {
          draft = { ...draft, country: value };
          clearError(COUNTRY_FIELD);
          renderHeaderFlag();
          refresh();
        },
      });
      select.setInvalid(errors.has(COUNTRY_FIELD));
      row?.prepend(select.element);
      return;
    }
    const code = draft.country;
    const option = countries.find((entry) => entry.value === code);
    const label = code ? (option?.label ?? nameOf(code)) : NO_COUNTRY_LABEL;
    mount.innerHTML = viewRow(
      COUNTRY_FIELD,
      `${flagImage(option?.flag ?? "", "profile-country-flag")}<span class="player-popup-code-value">${escapeHtml(label)}</span>`,
      pencil(COUNTRY_FIELD, "Change your country"),
      code ? " profile-country-row" : " profile-country-row profile-code-missing",
    );
  }

  function renderSwitch(): void {
    const mount = list("fc-switch");
    if (!mount) return;
    showSection(mount);
    if (openFields.has(SWITCH_FIELD)) {
      mount.innerHTML = editRow(
        SWITCH_FIELD,
        "switch",
        [
          '<span class="profile-edit-code" role="group" aria-label="Switch friend code">',
          '<span class="profile-edit-prefix" aria-hidden="true">SW-</span>',
          digitFields("Switch friend code", draft.switchBlocks, `${fieldId(SWITCH_FIELD)}-error`),
          iconButton('data-edit-action="clear"', "Clear the code", ICONS.cross, "profile-edit-icon is-clear"),
          "</span>",
        ].join(""),
      );
      return;
    }
    const code = blocksCode(draft.switchBlocks);
    mount.innerHTML = viewRow(
      SWITCH_FIELD,
      `<span class="player-popup-code-value">${escapeHtml(code ? `SW-${code}` : "No code saved")}</span>`,
      pencil(SWITCH_FIELD, "Change your Switch friend code"),
      code ? "" : " profile-code-missing",
    );
  }

  function bindDigitFields(): void {
    for (const row of Array.from(root.querySelectorAll<HTMLElement>("[data-edit-row]"))) {
      const fields = Array.from(row.querySelectorAll<HTMLInputElement>(".profile-edit-digits"));
      if (!fields.length) continue;
      const field = row.dataset.fieldRow ?? "";
      bindFriendCodeInput(fields, {
        onChange: () => {
          readRow(row);
        },
        onRejected: (message) => {
          showFieldError(field, message ? [message] : []);
        },
      });
      const invalid = errors.has(field);
      for (const input of fields) input.toggleAttribute("aria-invalid", invalid);
    }
  }

  // -------------------------------------------------------------------------------------------------
  // Save bar (edit-bar.ts, shared with My Club).

  const bar = createEditBar(root, {
    label: "Profile changes",
    unsaved: MESSAGES.unsaved,
    saving: MESSAGES.saving,
    confirmDiscard: MESSAGES.confirmDiscard,
  });
  const barButton = (action: string): HTMLButtonElement | null => bar.button(action);

  function renderBar(): void {
    bar.render({ hidden: false, dirty: dirty(), saving, confirming });
  }

  // -------------------------------------------------------------------------------------------------
  // State on screen

  function renderHeaderFlag(): void {
    const flag = root.querySelector<HTMLImageElement>(".player-popup-flag");
    if (flag) showFlag(flag, draft.country);
  }

  /** Unsaved marks and the save bar, after the draft changed without the lines changing. */
  function refresh(): void {
    const changed = changedFields(draft, base);
    for (const row of Array.from(root.querySelectorAll<HTMLElement>("[data-field-row]"))) {
      const unsaved = changed.has(row.dataset.fieldRow ?? "");
      row.classList.toggle("is-unsaved", unsaved);
      const note = row.querySelector<HTMLElement>(":scope > [data-unsaved-note]");
      if (note) note.hidden = !unsaved;
    }
    renderBar();
  }

  function render(): void {
    renders += 1;
    renderCountry();
    renderTitle();
    renderSwitch();
    bindDigitFields();
    renderHeaderFlag();
    refresh();
  }

  function showFieldError(field: string, messages: readonly string[]): void {
    const next = new Map(errors);
    if (messages.length) next.set(field, messages);
    else next.delete(field);
    errors = next;
    const node = root.querySelector<HTMLElement>(`#${CSS.escape(`${fieldId(field)}-error`)}`);
    if (!node) return;
    node.textContent = messages.join(" ");
    node.hidden = !messages.length;
  }

  function clearError(field: string): void {
    if (errors.has(field)) showFieldError(field, []);
  }

  /** A field's first control, or its pencil when it is closed. */
  function focusField(field: string): void {
    const row = root.querySelector<HTMLElement>(`[data-field-row="${CSS.escape(field)}"]`);
    (
      row?.querySelector<HTMLElement>("[role='combobox'], select, input") ??
      row?.querySelector<HTMLElement>("[data-edit-open]")
    )?.focus();
  }

  function focusFirstError(): void {
    const first = Array.from(root.querySelectorAll<HTMLElement>("[data-field-row]")).find((row) =>
      errors.has(row.dataset.fieldRow ?? ""),
    );
    if (first) focusField(first.dataset.fieldRow ?? "");
  }

  // -------------------------------------------------------------------------------------------------
  // Changing the draft

  /** An open line's values into the draft. */
  function readRow(row: HTMLElement): void {
    const field = row.dataset.fieldRow ?? "";
    const digits = Array.from(row.querySelectorAll<HTMLInputElement>(".profile-edit-digits")).map(
      (input) => input.value,
    );
    const blocks: Blocks = [digits[0] ?? "", digits[1] ?? "", digits[2] ?? ""];
    if (field === SWITCH_FIELD) draft = { ...draft, switchBlocks: blocks };
    clearError(field);
    refresh();
  }

  function openField(field: string): void {
    if (saving) return;
    confirming = false;
    openFields.add(field);
    render();
    focusField(field);
  }

  /** Escape on an open field: back to what is saved, and closed. */
  function revertField(field: string): void {
    const saved = createDraft(base);
    if (field === TITLE_FIELD) draft = { ...draft, title: saved.title };
    else if (field === COUNTRY_FIELD) draft = { ...draft, country: saved.country };
    else if (field === SWITCH_FIELD) draft = { ...draft, switchBlocks: saved.switchBlocks };
    openFields.delete(field);
    clearError(field);
    render();
    focusField(field);
  }

  function resetTo(next: EditableProfile): void {
    profile = next;
    base = savedOf(next);
    draft = createDraft(base);
    countries = countryOptions(next.countries);
    openFields.clear();
    errors = new Map();
    confirming = false;
  }

  function discard(): void {
    resetTo(profile);
    clearStoredDraft();
    render();
    showToast({ text: MESSAGES.discarded, level: "info" });
    root.querySelector<HTMLElement>("[data-edit-open]")?.focus();
  }

  // -------------------------------------------------------------------------------------------------
  // Saving

  function storeDraft(): void {
    try {
      const stored: StoredDraft = { v: 3, id: profile.discord.id, base, draft };
      sessionStorage.setItem(DRAFT_KEY, JSON.stringify(stored));
    } catch {
      // Storage may be unavailable (private mode); the draft stays on the page either way.
    }
  }

  function clearStoredDraft(): void {
    try {
      sessionStorage.removeItem(DRAFT_KEY);
    } catch {
      // Nothing was stored.
    }
  }

  /** Opens the fields that have errors, so their messages can show. */
  function openErrorFields(): void {
    for (const field of errors.keys()) {
      if ([TITLE_FIELD, COUNTRY_FIELD, SWITCH_FIELD].includes(field)) openFields.add(field);
    }
  }

  async function save(): Promise<void> {
    if (saving || !dirty()) return;
    confirming = false;
    const checked = checkDraft(draft, base, profile.countries, profile.titles);
    if (!checked.ok) {
      errors = checked.errors;
      openErrorFields();
      render();
      focusFirstError();
      showToast({ text: MESSAGES.checkFields, level: "error" });
      return;
    }
    saving = true;
    renderBar();
    try {
      const response = await fetch(API_URL, {
        method: "PUT",
        credentials: "same-origin",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ version: profile.version, ...checked.request }),
      });
      const body = (await response.json().catch(() => ({}))) as EditableProfile & ErrorBody & { changed?: boolean };
      if (response.ok) {
        resetTo(body);
        clearStoredDraft();
        saving = false;
        await reload();
        render();
        showToast({ text: body.changed === false ? MESSAGES.unchanged : MESSAGES.saved, level: "success" });
        root.querySelector<HTMLElement>("[data-edit-open]")?.focus();
        return;
      }
      if (response.status === 409 && body.code === "PROFILE_CHANGED" && body.current) {
        const current = body.current;
        const rebased = rebaseDraft(draft, base, savedOf(current), nameOf, titleNameOf);
        profile = current;
        base = savedOf(current);
        countries = countryOptions(current.countries);
        draft = rebased.draft;
        errors = new Map([...rebased.conflicts].map((field) => [field, [MESSAGES.conflict]]));
        openErrorFields();
        saving = false;
        await reload();
        render();
        showToast({
          text: [MESSAGES.changedElsewhere, ...rebased.notes, dirty() ? MESSAGES.checkAgain : ""]
            .filter(Boolean)
            .join(" "),
          level: "error",
        });
        focusFirstError();
        return;
      }
      if (body.fields?.length) {
        errors = errorsByField(body.fields);
        openErrorFields();
        saving = false;
        render();
        focusFirstError();
        showToast({ text: MESSAGES.checkFields, level: "error" });
      } else if (response.status === 401) {
        storeDraft();
        showToast({
          text: MESSAGES.loginExpired,
          level: "error",
          link: { href: loginPath("/profile"), label: "Log in again" },
        });
      } else {
        showToast({ text: response.status === 429 ? MESSAGES.tooMany : MESSAGES.saveFailed, level: "error" });
      }
    } catch {
      showToast({ text: MESSAGES.saveFailed, level: "error" });
    } finally {
      if (saving) {
        saving = false;
        renderBar();
      }
    }
  }

  // -------------------------------------------------------------------------------------------------
  // Events

  // A click outside an open field closes it: anywhere but its line, whose digit fields, lists and "×" belong
  // to it. The draft keeps what was entered, marked unsaved; nothing is saved or reverted. Seen in the
  // capture phase, before the card's own handler; the lines are drawn anew only once the click has passed
  // (in the bubble phase, or right after it if something stopped it on the way), so it still reaches a
  // pencil, SAVE or DISCARD, and only when the click drew nothing itself.
  let closedAt: number | null = null;
  function closeFieldsOutside(event: MouseEvent): void {
    if (!root.isConnected) {
      document.removeEventListener("click", closeFieldsOutside, true);
      document.removeEventListener("click", drawClosedFields);
      return;
    }
    if (!openFields.size || saving) return;
    const target = event.target instanceof Node ? event.target : null;
    const closing = [...openFields].filter(
      (field) => !root.querySelector(`[data-edit-row][data-field-row="${CSS.escape(field)}"]`)?.contains(target),
    );
    if (!closing.length) return;
    for (const field of closing) openFields.delete(field);
    closedAt = renders;
    window.setTimeout(drawClosedFields, 0);
  }
  function drawClosedFields(): void {
    if (closedAt === null) return;
    const drawn = closedAt;
    closedAt = null;
    if (root.isConnected && renders === drawn) render();
  }
  document.addEventListener("click", closeFieldsOutside, true);
  document.addEventListener("click", drawClosedFields);

  root.addEventListener("click", (event) => {
    const element = event.target instanceof Element ? event.target : null;
    const opener = element?.closest<HTMLElement>("[data-edit-open]");
    if (opener) {
      openField(opener.dataset.editOpen ?? "");
      return;
    }
    const trigger = element?.closest<HTMLElement>("[data-edit-action]");
    if (!trigger || (trigger instanceof HTMLButtonElement && trigger.disabled) || saving) return;
    switch (trigger.dataset.editAction) {
      case "save":
        void save();
        break;
      case "discard":
        if (dirty()) {
          confirming = true;
          renderBar();
          barButton("discard-confirm")?.focus();
        }
        break;
      case "keep":
        confirming = false;
        renderBar();
        barButton("discard")?.focus();
        break;
      case "discard-confirm":
        discard();
        break;
      case "clear": {
        const row = trigger.closest<HTMLElement>("[data-edit-row]");
        const fields = Array.from(row?.querySelectorAll<HTMLInputElement>(".profile-edit-digits") ?? []);
        for (const field of fields) field.value = "";
        if (row) readRow(row);
        fields[0]?.focus();
        break;
      }
    }
  });
  root.addEventListener("keydown", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (event.key === "Escape" && confirming && target?.closest(".profile-edit-bar")) {
      event.preventDefault();
      confirming = false;
      renderBar();
      barButton("discard")?.focus();
      return;
    }
    const row = target?.closest<HTMLElement>("[data-edit-row]");
    if (!row) return;
    if (event.key === "Escape") {
      event.preventDefault();
      revertField(row.dataset.fieldRow ?? "");
    } else if (event.key === "Enter" && !(target instanceof HTMLButtonElement)) {
      event.preventDefault();
      void save();
    }
  });
  window.addEventListener("beforeunload", (event) => {
    if (!dirty()) return;
    event.preventDefault();
  });
  window.addEventListener("resize", bar.place);

  // Changes kept when the login expired come back after the next login (same Discord account only).
  let restored = false;
  try {
    const stored = parseStoredDraft(sessionStorage.getItem(DRAFT_KEY), profile.discord.id);
    sessionStorage.removeItem(DRAFT_KEY);
    if (stored) {
      const rebased = rebaseDraft(stored.draft, stored.base, base, nameOf, titleNameOf);
      draft = rebased.draft;
      for (const field of changedFields(draft, base)) openFields.add(field);
      restored = dirty();
    }
  } catch {
    // A broken or unavailable draft is dropped.
  }
  render();
  if (restored) showToast({ text: MESSAGES.draftRestored, level: "info" });
}
