class ReadAloud {
  static ACTIVE_CLASS = "readaloud-active";
  static HOVER_CLASS = "readaloud-hover";

  // Each reader returns { text, element } or null to skip the node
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
    return (s ?? "").replace(/\s+/g, " ").replace("…","").trim();
  }

  #queue = null; // the iterator the loop pulls from
  #running = false;
  #hovered = null;
  #utterance = null; // keeps a reference so Chrome doesn't garbage-collect it mid-speech
  #cancelCurrent = null; // resolves the promise of the utterance being spoken

  constructor({
    root = document.querySelector("#reading-content"),
    button = document.querySelector("#readaloud"),
  } = {}) {
    this.root = root;
    this.button = button;
    this.muted = false; // paused state

    this.button.onclick = () => this.toggleMute();
    this.#attachListeners();
    this.#renderButton();
  }

  // ---- public API ----

  // Start reading, optionally from a given element
  async start(from = null) {
    this.#queue = this.#items(from);

    if (this.#running) {
      // Loop is already going: it pulls from the new queue once
      // the current utterance is interrupted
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
        this.#highlight(element);
        await this.#speak(text);
        this.#unhighlight(element);
      }
    } finally {
      this.#running = false;
      this.muted = false; // don't carry a paused state past the end
      this.#setHover(null);
      this.root
        .querySelectorAll("." + ReadAloud.ACTIVE_CLASS)
        .forEach((el) => el.classList.remove(ReadAloud.ACTIVE_CLASS));
      this.#renderButton();
    }
  }

  toggleMute() {
    if (!this.#running) this.start(); // nothing playing: start reading
    else if (this.muted) this.unmute();
    else this.mute();
  }

  mute() {
    speechSynthesis.pause();
    this.muted = true;
    this.#renderButton();
  }

  unmute() {
    speechSynthesis.resume();
    this.muted = false;
    this.#renderButton();
  }

  // ---- text extraction ----

  #readerFor(node) {
    if (node.nodeType === Node.TEXT_NODE) return ReadAloud.readers.text;
    return ReadAloud.readers[node.tagName.toLowerCase()] ?? null; // null = "other" element
  }

  // Raw reader result: { text, element } with the element as the reader saw it
  #readRaw(node) {
    const result = this.#readerFor(node)?.(node);
    return result?.text ? result : null;
  }

  // Readability is decided on the raw result, so target resolution can't recurse
  #isReadable(node) {
    return !!this.#readRaw(node);
  }

  // What the walker yields: the element is resolved to the same target hover and click use
  #readNode(node) {
    const item = this.#readRaw(node);
    if (!item) return null;
    return {
      text: item.text,
      element: this.#getTarget(item.element) ?? item.element,
    };
  }

  // Nearest element (starting at el, walking up) that is, or directly owns, something readable
  #hasReadableParent(el) {
    for (let node = el; node && node !== this.root; node = node.parentElement) {
      if ([node, ...node.childNodes].some((n) => this.#isReadable(n)))
        return node;
    }
    return null;
  }

  // Yields { text, element }, skipping items that come before `from`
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

  #speak(text) {
    return new Promise((resolve) => {
      const utterance = new SpeechSynthesisUtterance(text);
      // Each utterance resolves only its own promise, so a late event
      // from a cancelled utterance can't affect the next one
      utterance.onend = utterance.onerror = resolve;

      this.#utterance = utterance;
      this.#cancelCurrent = resolve;
      speechSynthesis.speak(utterance);
    });
  }

  // Cut off the current utterance; the loop's await resolves and it pulls from the new queue
  #interrupt() {
    speechSynthesis.cancel();
    speechSynthesis.resume(); // some browsers stay paused after cancel
    this.#cancelCurrent?.();
  }

  // ---- DOM state ----

  #highlight(el) {
    el.classList.add(ReadAloud.ACTIVE_CLASS);
  }

  #unhighlight(el) {
    el.classList.remove(ReadAloud.ACTIVE_CLASS);
  }

  #setHover(el) {
    if (el === this.#hovered) return; // moving between a p and its em/math: no change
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

  // The one definition of "what element does this belong to",
  // shared by highlighting, hover and click
  #getTarget(el) {
    const img = el.closest("img");
    if (img) return img;

    // Anything inside a paragraph (em, strong, mathjax...) counts as the paragraph
    const p = el.closest("p");
    if (p) return p;

    // Everything else (h2, etc.): nearest readable element, never a cell
    const hit = this.#hasReadableParent(el);
    return hit && hit.tagName !== "TD" ? hit : null;
  }

  #attachListeners() {
    this.root.addEventListener("mouseover", (e) => {
      if (!this.#running) return;
      this.#setHover(this.#getTarget(e.target));
    });

    this.root.addEventListener("mouseleave", () => this.#setHover(null));

    this.root.addEventListener("click", (e) => {
      if (!this.#running) return;

      const target = this.#getTarget(e.target);
      if (!target) return;

      if (this.muted) this.unmute();
      this.start(target);
    });
  }
}

// ---- usage ----
const reader = new ReadAloud();