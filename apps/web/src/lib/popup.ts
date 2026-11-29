// A dialog mounted from its HTML template on first use (the feature's *-popup.html, bundled with its code):
// named slots (data-slot) and lists (data-list) to fill, a status line for loading and errors, close
// buttons, Escape, focus kept inside while it is open, and its card on whole pixels. The player and the club
// popup are built on it.

export interface PopupOptions {
  /** The popup's markup: one root element, hidden until opened. */
  readonly template: string;
  /** Class on <body> while the popup is open. */
  readonly openClass: string;
  /** The close button that gets focus when the popup opens. */
  readonly closeButtonSelector: string;
}

/** The named slots (data-slot) and lists (data-list) of a template's markup, to fill. */
export interface TemplateView {
  readonly slots: Record<string, HTMLElement | undefined>;
  readonly lists: Record<string, HTMLElement | undefined>;
  setText(slot: string, value: string): void;
}

function mapByAttribute(root: HTMLElement, attribute: string): Record<string, HTMLElement | undefined> {
  const map: Record<string, HTMLElement | undefined> = {};
  for (const node of Array.from(root.querySelectorAll<HTMLElement>(`[${attribute}]`))) {
    const key = (node.getAttribute(attribute) ?? "").trim();
    if (key) map[key] = node;
  }
  return map;
}

/** A template's markup used outside a popup, e.g. the player popup's card on the profile page. */
export function templateView(root: HTMLElement): TemplateView {
  const slots = mapByAttribute(root, "data-slot");
  return {
    slots,
    lists: mapByAttribute(root, "data-list"),
    setText(slot, value) {
      const node = slots[slot];
      if (node) node.textContent = value;
    },
  };
}

/**
 * Moves a card onto whole device pixels. The overlay centres the card, so its top often falls inside a pixel,
 * and where inside depends on the card's height. The browser then rounds the text and the images in it each
 * its own way: a flag beside a name sat up to two pixels higher in one profile than in the next. Shifted by
 * that remainder (position: relative), every card renders alike.
 */
export function snapToDevicePixels(card: HTMLElement): void {
  card.style.top = "";
  const ratio = window.devicePixelRatio || 1;
  const top = card.getBoundingClientRect().top * ratio;
  const shift = (Math.round(top) - top) / ratio;
  if (Math.abs(shift) > 0.001) card.style.top = `${shift}px`;
}

function focusableControls(card: Element): HTMLElement[] {
  return Array.from(
    card.querySelectorAll<HTMLElement>("a[href], button, input, select, textarea, summary, [tabindex]"),
  ).filter(
    (node) =>
      !(node as HTMLButtonElement).disabled &&
      node.tabIndex >= 0 &&
      node.getClientRects().length > 0 &&
      window.getComputedStyle(node).visibility !== "hidden",
  );
}

export class TemplatePopup implements TemplateView {
  root: HTMLElement | null = null;
  slots: Record<string, HTMLElement | undefined> = {};
  lists: Record<string, HTMLElement | undefined> = {};
  isOpen = false;
  private activeRequest: symbol | null = null;
  private opener: HTMLElement | null = null;
  private keyboardBound = false;
  private readonly options: PopupOptions;

  constructor(options: PopupOptions) {
    this.options = options;
  }

  /** Mounts the popup once. */
  ensure(): HTMLElement {
    if (this.root) return this.root;
    const wrapper = document.createElement("div");
    wrapper.innerHTML = this.options.template.trim();
    const root = wrapper.firstElementChild;
    if (!(root instanceof HTMLElement)) throw new Error("Invalid popup template.");
    document.body.appendChild(root);
    this.root = root;
    this.slots = mapByAttribute(root, "data-slot");
    this.lists = mapByAttribute(root, "data-list");

    const requestClose = (event: Event): void => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      this.close();
    };
    for (const node of Array.from(root.querySelectorAll("[data-action='popup-close']"))) {
      node.addEventListener("click", requestClose);
    }
    root.addEventListener("click", (event) => {
      if (event.target instanceof Element && event.target.closest("[data-action='popup-close']")) requestClose(event);
    });
    this.bindKeyboard();
    // The card is centred again whenever it or the window changes size: keep it on whole pixels.
    const card = root.querySelector<HTMLElement>(".popup-card");
    if (card) {
      const snap = (): void => {
        if (this.isOpen) snapToDevicePixels(card);
      };
      new ResizeObserver(snap).observe(card);
      window.addEventListener("resize", snap);
    }
    return root;
  }

  /** Starts a request for new content; an older request that is still loading is ignored from now on. */
  begin(): symbol {
    const request = Symbol("popup-request");
    this.activeRequest = request;
    this.bindKeyboard();
    return request;
  }

  isCurrent(request: symbol): boolean {
    return this.activeRequest === request;
  }

  open(opener: HTMLElement | null): void {
    if (!this.root) return;
    this.opener = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    this.root.hidden = false;
    this.root.setAttribute("aria-hidden", "false");
    this.isOpen = true;
    document.body.classList.add(this.options.openClass);
    const card = this.root.querySelector<HTMLElement>(".popup-card");
    if (card) snapToDevicePixels(card);
    this.root.querySelector<HTMLElement>(this.options.closeButtonSelector)?.focus({ preventScroll: true });
  }

  close(): void {
    this.activeRequest = null;
    if (!this.root) return;
    this.root.hidden = true;
    this.root.setAttribute("aria-hidden", "true");
    this.isOpen = false;
    document.body.classList.remove(this.options.openClass);
    if (this.opener?.isConnected) this.opener.focus({ preventScroll: true });
    this.opener = null;
  }

  /** Shows the loading or error message instead of the content, or the content (message null). */
  showStatus(message: string | null, isError = false): void {
    const status = this.slots["popup-status"];
    const content = this.slots["popup-content"];
    if (status) {
      if (message === null) {
        status.hidden = true;
      } else {
        status.textContent = message;
        status.hidden = false;
      }
      status.classList.toggle("is-error", message !== null && isError);
    }
    if (content) content.hidden = message !== null;
  }

  setText(slot: string, value: string): void {
    const node = this.slots[slot];
    if (node) node.textContent = value;
  }

  private bindKeyboard(): void {
    if (this.keyboardBound) return;
    this.keyboardBound = true;
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && (this.isOpen || this.activeRequest)) {
        event.preventDefault();
        event.stopPropagation();
        this.close();
        return;
      }
      if (event.key !== "Tab" || !this.isOpen || !this.root) return;
      const card = this.root.querySelector(".popup-card");
      if (!card) return;
      const controls = focusableControls(card);
      if (!controls.length) return;
      const index = controls.indexOf(document.activeElement as HTMLElement);
      if (index === -1 || (event.shiftKey ? index === 0 : index === controls.length - 1)) {
        event.preventDefault();
        controls[event.shiftKey ? controls.length - 1 : 0]?.focus({ preventScroll: true });
      }
    });
    document.addEventListener("focusin", (event) => {
      if (!this.isOpen || !this.root) return;
      const card = this.root.querySelector(".popup-card");
      if (card && !(event.target instanceof Node && card.contains(event.target))) {
        card.querySelector<HTMLElement>(".popup-close")?.focus({ preventScroll: true });
      }
    });
  }
}
