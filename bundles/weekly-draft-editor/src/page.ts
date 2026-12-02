export function renderEditor(cid: string): string {
  const escaped = cid.replace(
    /[&<>"']/g,
    (character) => `&#${character.charCodeAt(0)};`,
  );
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Weekly Draft Studio</title>
<style>
:root{color-scheme:light;--paper:#f7f9fc;--ink:#172e48;--muted:#52677d;--blue:#245ad1;--line:#cbd6e4;--wash:#e8effb;--error:#a22337}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.6 "Segoe UI",sans-serif}header{padding:24px 4vw;background:#fff;border-bottom:1px solid var(--line);display:flex;align-items:center;justify-content:space-between;gap:24px}h1{font-size:24px;letter-spacing:-.7px;margin:0}header p{margin:0;color:var(--muted);font-size:14px}
main{max-width:1440px;margin:auto;padding:32px 4vw;display:grid;grid-template-columns:minmax(0,1fr) 320px;gap:40px}.writing{min-width:0}label{display:block;font-weight:600;margin:0 0 8px}input,textarea,select{width:100%;border:1px solid var(--line);border-radius:5px;background:#fff;color:var(--ink);padding:12px;font:inherit;margin-bottom:20px}#title{font:600 30px/1.3 Georgia,serif;letter-spacing:-.6px}textarea{resize:vertical}#body{min-height:440px;font:19px/1.8 Georgia,serif}button{font:600 14px "Segoe UI",sans-serif;border:1px solid var(--line);border-radius:5px;background:#fff;color:var(--ink);padding:11px 16px;cursor:pointer}button.primary{background:var(--blue);color:#fff;border-color:var(--blue)}button:disabled{opacity:.55;cursor:default}button:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible{outline:3px solid #6799ed;outline-offset:3px}.toolbar{display:flex;gap:10px;flex-wrap:wrap;margin:8px 0 24px}aside{border-left:1px solid var(--line);padding-left:28px}h2{font-size:18px;margin:0 0 16px}.help{font-size:14px;color:var(--muted);margin:0 0 20px}.status{background:var(--wash);padding:16px;margin-bottom:24px;border-radius:5px;overflow-wrap:anywhere}.status.error{color:var(--error);background:#ffedf0}pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:420px;overflow:auto;background:#fff;border:1px solid var(--line);padding:16px;font:14px/1.6 "Segoe UI",sans-serif}#preview{font:19px/1.8 Georgia,serif}summary{cursor:pointer;font-weight:600;padding:12px 0}code{overflow-wrap:anywhere;font-size:12px}ul{padding-left:20px}footer{max-width:1440px;margin:auto;padding:0 4vw 32px;color:var(--muted);font-size:13px}@media(max-width:850px){main{grid-template-columns:1fr;gap:24px}aside{border-left:0;border-top:1px solid var(--line);padding:24px 0 0}header{align-items:flex-start;flex-direction:column;gap:4px}#body{min-height:300px}#title{font-size:25px}}
aside{min-width:0;overflow-wrap:anywhere}#checks{white-space:pre-line;font-size:14px}
</style></head>
<body><header><h1>Weekly Draft Studio</h1><p>A place to write, not a publish button.</p></header>
<main><section class="writing"><div id="status" class="status" role="status" aria-live="polite">Connecting to the shared draft…</div>
<form id="draft"><label for="title">Article title</label><input id="title" autocomplete="off" placeholder="What is worth sharing this week?">
<label for="body">Article body</label><textarea id="body" placeholder="What happened? Why does it matter?"></textarea>
<div class="toolbar"><button class="primary" type="submit">Apply changes</button><button type="button" id="reload">Reload shared draft</button></div>
<label for="author-mode">Attribution</label><select id="author-mode"><option value="unspecified">Unspecified / preserve existing authors</option><option value="named">Use these author names</option><option value="clear">Explicitly clear authors</option></select>
<label for="authors">Author names, one per line</label><textarea id="authors" rows="3" disabled></textarea>
<label for="link">Source link (optional)</label><input id="link" type="url" placeholder="https://">
</form><details><summary>Plain-text local preview</summary><pre id="preview"></pre><p class="help">This is not Weekly's official layout. Markdown rendering has not been verified.</p></details>
<details><summary>Contribution handoff</summary><p class="help">Working-copy export only. For delivery, save a snapshot and read that exact CID. Target IDs and remote revisions are supplied separately.</p><pre id="handoff">Run “Prepare handoff” to inspect fields.</pre></details></section>
<aside><h2>Draft checks</h2><div id="checks">Loading…</div><div class="toolbar"><button id="validate">Check draft</button><button id="prepare">Prepare handoff</button></div>
<h2>Attached files</h2><ul id="attachments"></ul><p class="help">Existing files are preserved. Add or replace files by rebuilding the content Bundle; this editor does not upload media.</p>
<h2>Keep your work</h2><div class="toolbar"><button id="checkpoint" class="primary">Save snapshot</button><button id="finish">Finish editing</button><button id="cancel">Cancel session</button></div><p class="help">Snapshots are retained only while this app runs. Pin a snapshot CID before exit for independent retention. Finish depends on enabled execution history.</p><p id="saved" class="help">No snapshot saved in this tab.</p>
<details><summary>Input Bundle</summary><code>${escaped}</code></details></aside></main>
<footer>Web and Agent edits share one session. Applying changes is not saving a Bundle. Closing this tab leaves MCP running. Nothing here submits to Weekly.</footer>
<script src="draft.js" defer></script></body></html>`;
}
