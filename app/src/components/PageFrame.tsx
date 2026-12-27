// A task's HTML page with its scripts running (served by crates/duolo-app/src/pages.rs). The page can read the task's
// files, and its server lets it load and send nothing elsewhere, but any page can also go somewhere itself, taking what
// it read along in the address. So it is framed by a document that allows frames of the page's own origin only.

import { pageSandbox } from "../lib/platform";

const escaped = (text: string) => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

export function PageFrame({ src, title }: { src: string; title: string }) {
  const policy = `default-src 'none'; style-src 'unsafe-inline'; frame-src ${new URL(src).origin}`;
  const around = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}">
<style>html,body{height:100%;margin:0}iframe{display:block;width:100%;height:100%;border:0}</style>
<iframe sandbox="${pageSandbox}" src="${escaped(src)}" title="${escaped(title)}"></iframe>`;
  return <iframe className="files-page" sandbox={pageSandbox} srcDoc={around} title={title} />;
}

/** Whether the page names anything on another server, which it doesn't get in a `PageFrame`. */
export function loadsFromElsewhere(html: string): boolean {
  return /<(?:script|link|img|iframe|video|audio|source)\b[^>]*\s(?:src|href)\s*=\s*["']?(?:https?:)?\/\//i.test(html);
}
