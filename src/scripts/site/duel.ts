import { modelBrandFor } from "../model-icons";
import { categoryTagHTML, promptSize } from "./category";
import { createPreviewFrame, restartPreviewFrame } from "./preview";
import { escapeHtml, renderAnswer } from "./text";

type Side = "left" | "right";
const SIDES: Side[] = ["left", "right"];

interface DuelData {
  token: string;
  expiresAt: number;
  prompt: { slug: string; title: string; prompt: string; kind: "visual" | "text"; category: string };
  left: { output: string };
  right: { output: string };
}

interface RevealedModel {
  label: string;
  provider: string;
  modelId: string;
  standing: { rank: number | null; rating: number | null };
}

interface Reveal {
  winner: Side;
  left: RevealedModel;
  right: RevealedModel;
  agreement: { votes: number; agreeing: number; percent: number };
}

interface ApiError {
  status: number;
  code: string;
  message: string;
}

/** A pick made while signed out survives the OAuth round trip here. */
const PENDING_KEY = "ib:pending-vote";
const PENDING_TTL_MS = 15 * 60 * 1000;

const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const toast = (message: string) => window.dispatchEvent(new CustomEvent("ib:toast", { detail: message }));
const isSignedIn = () => document.body.dataset.signedIn === "true";

async function readError(response: Response): Promise<ApiError> {
  const body = await response.json().catch(() => ({}));
  return {
    status: response.status,
    code: typeof body.error === "string" ? body.error : "error",
    message: typeof body.message === "string" ? body.message : "Something went wrong.",
  };
}

/** `kind:visual`, `category:3d` or "" → the duel API query string. */
function filterQuery(filter: string) {
  const [key, value] = filter.split(":");
  return (key === "kind" || key === "category") && value ? `?${key}=${encodeURIComponent(value)}` : "";
}

async function fetchDuel(filter: string): Promise<DuelData | ApiError> {
  try {
    const response = await fetch(`/api/duel${filterQuery(filter)}`, {
      headers: { accept: "application/json" },
    });
    return response.ok ? ((await response.json()) as DuelData) : await readError(response);
  } catch {
    return { status: 0, code: "offline", message: "Couldn't reach isbetter.ai. Check your connection." };
  }
}

const isError = (value: DuelData | ApiError): value is ApiError => "code" in value && !("token" in value);

// Decode a name through pixel noise, then settle on the real label.
function decode(element: HTMLElement, text: string, duration = 720) {
  if (reducedMotion()) {
    element.textContent = text;
    return;
  }
  const noise = "<>?=/#%*+";
  const start = performance.now();
  element.classList.add("is-decoding");
  const frame = (now: number) => {
    const progress = Math.min(1, (now - start) / duration);
    const settled = Math.floor(text.length * progress);
    element.textContent = [...text]
      .map((char, index) =>
        index < settled || char === " " ? char : noise[Math.floor(Math.random() * noise.length)],
      )
      .join("");
    if (progress < 1) requestAnimationFrame(frame);
    else {
      element.textContent = text;
      element.classList.remove("is-decoding");
    }
  };
  requestAnimationFrame(frame);
}

function countUp(element: HTMLElement, target: number, duration = 700) {
  if (reducedMotion()) {
    element.textContent = `${target}%`;
    return;
  }
  const start = performance.now();
  const frame = (now: number) => {
    const progress = Math.min(1, (now - start) / duration);
    element.textContent = `${Math.round(target * (1 - (1 - progress) ** 3))}%`;
    if (progress < 1) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

const EMPTY_COPY: Record<string, { title: string; body: string }> = {
  all_voted: {
    title: "You've judged every duel",
    body: "New duels land whenever new models or prompts are recorded. Meanwhile, see how your picks shaped the ranking.",
  },
  no_duels: {
    title: "No duels yet",
    body: "New duels show up as soon as outputs are recorded.",
  },
};

export function initDuel(root: HTMLElement) {
  const source = root.querySelector("[data-duel-initial]")!;
  const initial = JSON.parse(source.textContent!) as {
    duel: DuelData | null;
    error: { code: string; message: string } | null;
  };
  source.remove();
  const variant = root.dataset.variant;
  let filter = root.dataset.filter ?? "";
  let duel: DuelData | null = null;
  let tally = 0;
  let next: Promise<DuelData | ApiError> | null = null;

  const result = root.querySelector<HTMLElement>("[data-result]")!;
  const empty = root.querySelector<HTMLElement>("[data-empty]")!;
  const pane = (side: Side) => root.querySelector<HTMLElement>(`[data-pane="${side}"]`)!;
  const state = () => root.dataset.state;
  const setState = (value: "idle" | "locked" | "sending" | "revealed" | "loading" | "empty") =>
    (root.dataset.state = value);

  /* ------------------------------- rendering ------------------------------ */

  function renderOutput(side: Side, data: DuelData) {
    const element = pane(side);
    const output = data[side].output;
    const letter = side === "left" ? "A" : "B";
    element.dataset.kind = data.prompt.kind;
    element.classList.remove("is-winner", "is-loser", "is-expanded");
    const body = element.querySelector<HTMLElement>("[data-body]")!;
    body.querySelector(".preview-frame, .pane-text")?.remove();
    if (data.prompt.kind === "visual") {
      body.prepend(createPreviewFrame(output, `Output ${letter}`));
    } else {
      const text = document.createElement("div");
      text.className = "pane-text";
      text.innerHTML = renderAnswer(output);
      body.prepend(text);
    }
    const code = element.querySelector<HTMLElement>("[data-code]")!;
    code.querySelector("code")!.textContent = "";
    code.hidden = true;
    const [resultView, codeView] = element.querySelectorAll<HTMLButtonElement>("[data-view]");
    resultView.textContent = data.prompt.kind === "visual" ? "Preview" : "Answer";
    codeView.textContent = data.prompt.kind === "visual" ? "Code" : "Raw";
    resultView.setAttribute("aria-pressed", "true");
    codeView.setAttribute("aria-pressed", "false");
    element.querySelector<HTMLImageElement>("[data-logo]")!.hidden = true;
    element.querySelector<HTMLElement>("[data-name]")!.textContent = `Model ${letter}`;
    const standing = element.querySelector<HTMLElement>("[data-standing]")!;
    standing.textContent = "";
    standing.className = "pane-standing pixel";
  }

  function show(data: DuelData) {
    duel = data;
    const prompt = root.querySelector<HTMLElement>("[data-prompt]")!;
    prompt.textContent = data.prompt.prompt;
    prompt.classList.remove("is-open");
    root.querySelector<HTMLElement>(".duel-prompt")!.dataset.size = promptSize(data.prompt.prompt);
    root.querySelector("[data-title]")!.textContent = data.prompt.title;
    const more = root.querySelector<HTMLButtonElement>("[data-prompt-more]")!;
    more.textContent = "Show full prompt";
    more.setAttribute("aria-expanded", "false");
    root.querySelector("[data-category]")!.innerHTML = categoryTagHTML(data.prompt.category);
    root.dataset.promptKind = data.prompt.kind;
    SIDES.forEach((side) => renderOutput(side, data));
    root.querySelector<HTMLAnchorElement>("[data-battle-link]")!.href = `/battles/${data.prompt.slug}`;
    result.hidden = true;
    empty.hidden = true;
    root.querySelectorAll("[data-vote]").forEach((button) => button.classList.remove("is-active"));
    setState("idle");
    lean(null);
  }

  function showEmpty(error: { code: string; message: string }) {
    duel = null;
    const copy = EMPTY_COPY[error.code] ?? { title: "Couldn't load a duel", body: error.message };
    root.querySelector("[data-empty-title]")!.textContent = copy.title;
    root.querySelector("[data-empty-body]")!.textContent = copy.body;
    empty.hidden = false;
    result.hidden = true;
    setState("empty");
  }

  async function load() {
    setState("loading");
    result.hidden = true;
    const data = await (next ?? fetchDuel(filter));
    next = null;
    if (isError(data)) showEmpty(data);
    else show(data);
  }

  /* --------------------------------- voting -------------------------------- */

  function lean(side: Side | null) {
    if (state() !== "idle") return;
    if (side) root.dataset.lean = side;
    else delete root.dataset.lean;
  }

  function unlock() {
    setState("idle");
    lean(null);
    root.querySelectorAll("[data-vote]").forEach((button) => button.classList.remove("is-active"));
  }

  function vote(side: Side) {
    if (state() !== "idle" || !duel) return;
    lean(side);
    setState("locked");
    root.querySelectorAll<HTMLElement>("[data-vote]").forEach((button) =>
      button.classList.toggle("is-active", button.dataset.vote === side),
    );
    if (isSignedIn()) {
      void submit(side);
      return;
    }
    const current = duel;
    window.dispatchEvent(
      new CustomEvent("ib:sign-in", {
        detail: {
          reason: "vote",
          glyph: side === "left" ? ">" : "<",
          beforeRedirect: () => {
            try {
              sessionStorage.setItem(
                PENDING_KEY,
                JSON.stringify({ duel: current, choice: side, savedAt: Date.now(), filter }),
              );
            } catch {}
          },
        },
      }),
    );
  }

  window.addEventListener("ib:cancel-vote", () => {
    if (state() === "locked") unlock();
  });

  async function submit(side: Side) {
    if (!duel) return;
    setState("sending");
    let response: Response;
    try {
      response = await fetch("/api/votes", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ token: duel.token, choice: side }),
      });
    } catch {
      toast("Couldn't send your vote. Check your connection.");
      unlock();
      return;
    }
    if (response.ok) {
      reveal((await response.json()) as Reveal);
      return;
    }
    const error = await readError(response);
    if (error.status === 401) {
      document.body.dataset.signedIn = "false";
      setState("idle");
      vote(side);
      return;
    }
    if (error.status === 409) {
      toast("You already voted on this duel.");
      void load();
      return;
    }
    if (error.status === 410) {
      toast("That duel expired. Here's a fresh one.");
      void load();
      return;
    }
    toast(error.status === 429 ? "Easy there. Take a breath and vote again in a minute." : error.message);
    unlock();
  }

  function reveal(data: Reveal) {
    if (!duel) return;
    const winnerSide = data.winner;
    const loserSide: Side = winnerSide === "left" ? "right" : "left";
    setState("revealed");

    SIDES.forEach((side) => {
      const element = pane(side);
      const model = data[side];
      const isWinner = side === winnerSide;
      element.classList.toggle("is-winner", isWinner);
      element.classList.toggle("is-loser", !isWinner);
      const brand = modelBrandFor(model.modelId);
      const logo = element.querySelector<HTMLImageElement>("[data-logo]")!;
      if (brand) {
        logo.src = brand.logo;
        logo.classList.toggle("is-mono", Boolean(brand.monochrome));
        logo.hidden = false;
      }
      decode(element.querySelector<HTMLElement>("[data-name]")!, model.label);
      const standing = element.querySelector<HTMLElement>("[data-standing]")!;
      standing.textContent = model.standing.rank ? `#${model.standing.rank}` : "New";
      standing.title = model.standing.rank
        ? `Ranked #${model.standing.rank} on the leaderboard`
        : "Not ranked yet: fewer than 20 votes";
      standing.className = `pane-standing pixel ${isWinner ? "is-up" : "is-down"}`;
    });

    // Head to head on this model pair: the user's pick is `winnerSide`.
    const pick = data[winnerSide].label;
    const other = data[loserSide].label;
    const { votes, percent } = data.agreement;
    const pickShare = Math.max(0, Math.min(100, Math.round(percent)));
    const shares: Record<Side, number> = {
      [winnerSide]: pickShare,
      [loserSide]: 100 - pickShare,
    } as Record<Side, number>;
    const leader: Side | null = shares.left === shares.right ? null : shares.left > shares.right ? "left" : "right";

    SIDES.forEach((side) => {
      const element = result.querySelector<HTMLElement>(`[data-vs="${side}"]`)!;
      const model = data[side];
      element.classList.toggle("is-pick", side === winnerSide);
      element.classList.toggle("is-leading", side === leader);
      element.querySelector("[data-vs-name]")!.textContent = model.label;
      const brand = modelBrandFor(model.modelId);
      const logo = element.querySelector<HTMLImageElement>("[data-vs-logo]")!;
      logo.hidden = !brand;
      if (brand) {
        logo.src = brand.logo;
        logo.classList.toggle("is-mono", Boolean(brand.monochrome));
      }
      countUp(element.querySelector<HTMLElement>("[data-vs-pct]")!, shares[side]);
      const fill = result.querySelector<HTMLElement>(`[data-vs-fill="${side}"]`)!;
      fill.classList.toggle("is-leading", side === leader);
      fill.style.flexGrow = "1";
      requestAnimationFrame(() => requestAnimationFrame(() => (fill.style.flexGrow = String(Math.max(shares[side], 1)))));
    });

    const voters = `${votes.toLocaleString("en-US")} ${votes === 1 ? "vote" : "votes"}`;
    const text = result.querySelector<HTMLElement>("[data-agree-text]")!;
    if (votes <= 1)
      text.innerHTML = `You're the first to judge this matchup. <strong>${escapeHtml(pick)}</strong> takes the lead.`;
    else if (!leader)
      text.innerHTML = `Dead even after ${voters} on this matchup.`;
    else if (leader === winnerSide)
      text.innerHTML = `You're with the majority. <strong>${escapeHtml(pick)}</strong> leads this matchup after ${voters}.`;
    else
      text.innerHTML = `Minority pick. <strong>${escapeHtml(other)}</strong> leads this matchup after ${voters}.`;
    result.hidden = false;

    tally += 1;
    const tallyElement = root.querySelector("[data-tally]");
    if (tallyElement)
      tallyElement.innerHTML = `<span class="pixel tally-n">${tally}</span> ${tally === 1 ? "vote" : "votes"} this session`;
    result.querySelector<HTMLElement>("[data-next]")?.focus({ preventScroll: true });
    next = fetchDuel(filter);
  }

  /* --------------------------------- wiring -------------------------------- */

  root.querySelectorAll<HTMLButtonElement>("[data-vote]").forEach((button) => {
    const side = button.dataset.vote as Side;
    button.addEventListener("click", () => vote(side));
    button.addEventListener("pointerenter", () => lean(side));
    button.addEventListener("focus", () => lean(side));
    button.addEventListener("pointerleave", () => lean(null));
    button.addEventListener("blur", () => lean(null));
  });

  root.querySelector<HTMLButtonElement>("[data-prompt-more]")?.addEventListener("click", (event) => {
    const button = event.currentTarget as HTMLButtonElement;
    const open = root.querySelector<HTMLElement>("[data-prompt]")!.classList.toggle("is-open");
    button.textContent = open ? "Show less" : "Show full prompt";
    button.setAttribute("aria-expanded", String(open));
  });

  root.querySelector("[data-next]")?.addEventListener("click", () => {
    if (state() === "revealed") void load();
  });

  root.querySelectorAll<HTMLButtonElement>("[data-filter-option]").forEach((button) => {
    button.addEventListener("click", () => {
      if (state() === "sending" || state() === "loading") return;
      filter = button.dataset.filterOption ?? "";
      root.dataset.filter = filter;
      root.querySelectorAll<HTMLButtonElement>("[data-filter-option]").forEach((other) =>
        other.setAttribute("aria-pressed", String(other === button)),
      );
      const url = new URL(location.href);
      url.searchParams.delete("kind");
      url.searchParams.delete("category");
      const [key, value] = filter.split(":");
      if (value) url.searchParams.set(key, value);
      history.replaceState(null, "", url);
      next = null;
      void load();
    });
  });

  root.querySelectorAll<HTMLElement>("[data-pane]").forEach((element) => {
    element.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((button) => {
      button.addEventListener("click", () => {
        element.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((other) =>
          other.setAttribute("aria-pressed", String(other === button)),
        );
        const code = element.querySelector<HTMLElement>("[data-code]")!;
        code.hidden = button.dataset.view !== "code";
        if (!code.hidden && duel) code.querySelector("code")!.textContent = duel[element.dataset.pane as Side].output;
      });
    });
    element.querySelector("[data-expand]")?.addEventListener("click", () => {
      element.classList.toggle("is-expanded");
    });
    element.querySelector("[data-restart]")?.addEventListener("click", () => {
      const frame = element.querySelector<HTMLIFrameElement>(".preview-frame");
      if (frame) restartPreviewFrame(frame);
    });
  });

  // Keyboard: ← / → vote, Enter moves on, Esc closes an expanded pane.
  const pressKey = (key: string, pressed: boolean) =>
    root.querySelectorAll<HTMLElement>(`kbd[data-key="${key}"]`).forEach((kbd) =>
      kbd.classList.toggle("is-pressed", pressed),
    );

  document.addEventListener("keydown", (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey || document.querySelector("dialog[open]")) return;
    const target = event.target as HTMLElement;
    if (target.closest("input, textarea, select, [contenteditable]")) return;
    const rect = root.getBoundingClientRect();
    if (variant === "hero" && (rect.bottom < 0 || rect.top > innerHeight)) return;
    if (event.key === "Escape") {
      root.querySelector(".pane.is-expanded")?.classList.remove("is-expanded");
      return;
    }
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      if (state() !== "idle") return;
      event.preventDefault();
      pressKey(event.key, true);
      vote(event.key === "ArrowLeft" ? "left" : "right");
    }
    if (event.key === "Enter" && state() === "revealed") {
      event.preventDefault();
      pressKey("Enter", true);
      void load();
    }
  });
  document.addEventListener("keyup", (event) => pressKey(event.key, false));

  /* ---------------------------------- boot --------------------------------- */

  let pending: { duel: DuelData; choice: Side; savedAt: number; filter?: string } | null = null;
  try {
    const stored = sessionStorage.getItem(PENDING_KEY);
    sessionStorage.removeItem(PENDING_KEY);
    if (stored) pending = JSON.parse(stored);
  } catch {}

  const resumable =
    pending &&
    isSignedIn() &&
    Date.now() - pending.savedAt < PENDING_TTL_MS &&
    pending.duel.expiresAt > Date.now() &&
    (pending.choice === "left" || pending.choice === "right");

  if (resumable && pending) {
    filter = pending.filter ?? filter;
    show(pending.duel);
    const side = pending.choice;
    lean(side);
    setState("locked");
    root.querySelector(`[data-vote="${side}"]`)?.classList.add("is-active");
    void submit(side);
  } else if (initial.duel) {
    show(initial.duel);
  } else {
    showEmpty(initial.error ?? { code: "no_duels", message: "" });
  }
}
