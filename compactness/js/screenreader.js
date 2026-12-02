class ReadAloud {
  static ACTIVE_CLASS = "readaloud-active";
  static HOVER_CLASS = "readaloud-hover";

  static readers = {
    img(node) {
      return { text: ReadAloud.clean(node.getAttribute("alt")), element: node };
    },

    "mjx-container"(node) {
      return {
        text: ReadAloud.clean(node.getAttribute("aria-label")),
        element: node,
      };
    },

    text(node) {
      const parent = node.parentElement;
      if (parent.closest("mjx-container")) return null; // glyphs, not speech
      return { text: ReadAloud.clean(node.textContent), element: parent };
    },
  };

  static clean(s) {
    return (s ?? "").replace(/\s+/g, " ").replace("…", "").trim();
  }

  #queue = null;
  #running = false;
  #hovered = null;
  #current = null; // element currently being read
  #utterance = null;
  #cancelCurrent = null;
  #resumeWaiter = null;

  constructor({
    root = document.querySelector("#reading-content"),
    button = document.querySelector("#readaloud"),
  } = {}) {
    this.root = root;
    this.button = button;
    this.muted = false;

    this.button.onclick = () => this.toggleMute();
    this.#attachListeners();
    this.#renderButton();
  }

  // ---- public API ----

  // Start reading, optionally from a given element
  async start(from = null) {
    this.#queue = this.#items(from);

    if (this.#running) {
      this.#interrupt();
      return;
    }

    this.#running = true;
    this.muted = false;
    this.#renderButton();
    try {
      let next;
      while (!(next = this.#queue.next()).done) {
        const { text, element } = next.value;
        this.#current = element;
        this.#highlight(element);

        // Re-speak the same item after a pause, until it finishes or is skipped
        let finished = false;
        while (!finished) {
          const reason = await this.#speak(text);
          if (reason === "paused") await this.#waitForResume();
          else finished = true; // "done" or "skipped"
        }

        this.#unhighlight(element);
        this.#current = null;
      }
    } finally {
      this.#running = false;
      this.muted = false; // don't carry a paused state past the end
      this.#resumeWaiter = null;
      this.#current = null;
      this.#clearHighlights();
      this.#renderButton();
    }
  }

  toggleMute() {
    if (!this.#running) this.start(); // nothing playing: start reading
    else if (this.muted) this.unmute();
    else this.mute();
  }

  mute() {
    this.muted = true;
    speechSynthesis.cancel();
    this.#cancelCurrent?.("paused");
    this.#clearHighlights();
    this.#renderButton();
  }

  unmute() {
    this.muted = false;
    if (this.#current) this.#highlight(this.#current);
    this.#renderButton();
    this.#resumeWaiter?.(); // wakes the loop, which re-speaks the item
  }

  // ---- text extraction ----

  #readerFor(node) {
    if (node.nodeType === Node.TEXT_NODE) return ReadAloud.readers.text;
    return ReadAloud.readers[node.tagName.toLowerCase()] ?? null; // null = "other" element
  }

  #readRaw(node) {
    const result = this.#readerFor(node)?.(node);
    return result?.text ? result : null;
  }

  #isReadable(node) {
    return !!this.#readRaw(node);
  }

  #readNode(node) {
    const item = this.#readRaw(node);
    if (!item) return null;
    return {
      text: item.text,
      element: this.#getTarget(item.element) ?? item.element,
    };
  }

  #hasReadableParent(el) {
    for (let node = el; node && node !== this.root; node = node.parentElement) {
      if ([node, ...node.childNodes].some((n) => this.#isReadable(n)))
        return node;
    }
    return null;
  }

  *#items(from = null) {
    let started = !from;

    const walker = document.createTreeWalker(
      this.root,
      NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
      {
        acceptNode: (node) =>
          this.#isReadable(node)
            ? NodeFilter.FILTER_ACCEPT
            : NodeFilter.FILTER_SKIP, // other: keep descending
      },
    );

    while (walker.nextNode()) {
      const node = walker.currentNode;
      const item = this.#readNode(node);
      if (!item) continue;

      if (!started) {
        // Start at `from` itself, inside it, or anywhere after it
        const isAtOrAfter =
          node === from ||
          from.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING;
        if (!isAtOrAfter) continue;
        started = true;
      }
      yield item;
    }
  }

  // ---- speech ----

  // Resolves with "done" (natural end or error), "paused", or "skipped".
  #speak(text) {
    return new Promise((resolve) => {
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.onend = utterance.onerror = () => resolve("done");

      this.#utterance = utterance;
      this.#cancelCurrent = resolve;
      speechSynthesis.speak(utterance);
    });
  }

  #waitForResume() {
    return new Promise((resolve) => {
      this.#resumeWaiter = () => {
        this.#resumeWaiter = null;
        resolve();
      };
    });
  }

  // Jump somewhere new (only reachable while playing, not paused)
  #interrupt() {
    speechSynthesis.cancel();
    this.#cancelCurrent?.("skipped");
  }

  // ---- DOM state ----

  #highlight(el) {
    el.classList.add(ReadAloud.ACTIVE_CLASS);
  }

  #unhighlight(el) {
    el.classList.remove(ReadAloud.ACTIVE_CLASS);
  }

  #clearHighlights() {
    this.#setHover(null);
    this.root
      .querySelectorAll("." + ReadAloud.ACTIVE_CLASS)
      .forEach((el) => el.classList.remove(ReadAloud.ACTIVE_CLASS));
  }

  #setHover(el) {
    if (el === this.#hovered) return;
    this.#hovered?.classList.remove(ReadAloud.HOVER_CLASS);
    el?.classList.add(ReadAloud.HOVER_CLASS);
    this.#hovered = el;
  }

  #renderButton() {
    const playing = this.#running && !this.muted;

    this.button.querySelector(".label").textContent = playing
      ? "Pause"
      : "Listen";

    const iconEl = this.button.querySelector(".audio-icon");
    iconEl.classList.toggle("icon-mute", playing);
    iconEl.classList.toggle("icon-volume", !playing);
  }

  // ---- hover and click ----

  #getTarget(el) {
    const img = el.closest("img");
    if (img) return img;

    // Anything inside a paragraph (em, strong, mathjax...) counts as the paragraph
    const p = el.closest("p");
    if (p) return p;

    const hit = this.#hasReadableParent(el);
    return hit && hit.tagName !== "TD" ? hit : null;
  }

  #attachListeners() {
    this.root.addEventListener("mouseover", (e) => {
      if (!this.#running || this.muted) return; // no hover while paused
      this.#setHover(this.#getTarget(e.target));
    });

    this.root.addEventListener("mouseleave", () => this.#setHover(null));

    this.root.addEventListener("click", (e) => {
      if (!this.#running || this.muted) return; // paused: only the button can resume

      const target = this.#getTarget(e.target);
      if (!target) return;

      this.start(target);
    });
  }
}

// ---- create the reader ----
const reader = new ReadAloud();