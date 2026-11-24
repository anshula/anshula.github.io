window.MathJax = {
  tex: {
    inlineMath: [["$", "$"]],
  },
  svg: {
    fontCache: "global",
  },
  options: {
    enableMenu: true, // set to false to disable the menu
    menuOptions: {
      settings: {
        explorer: true, // this is what generates the math-text-to-speech
      },
    },
  },
  startup: {
    pageReady() {
      return MathJax.startup.defaultPageReady().then(() => {
        window.mathjaxReady = true;
        document.dispatchEvent(new Event("mathjax-ready"));
      });
    },
  },
};

function whenMathJaxReady() {
  if (window.mathjaxReady) return Promise.resolve();
  return new Promise((resolve) =>
    document.addEventListener("mathjax-ready", resolve, { once: true }),
  );
}