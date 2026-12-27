// What xterm.js uses that old Android WebViews don't have (see app/scripts/phone-terminal.mjs). Loaded first.
(function () {
  "use strict";
  if (typeof globalThis === "undefined") window.globalThis = window;
  if (!window.queueMicrotask) {
    window.queueMicrotask = function (run) {
      Promise.resolve().then(run).catch(function (error) { setTimeout(function () { throw error; }); });
    };
  }
  // Only for the page's own window, which goes with it.
  if (!window.WeakRef) {
    window.WeakRef = function (target) { this.deref = function () { return target; }; };
  }
  if (!Element.prototype.replaceChildren) {
    Element.prototype.replaceChildren = function () {
      while (this.lastChild) this.removeChild(this.lastChild);
      this.append.apply(this, arguments);
    };
  }
})();
