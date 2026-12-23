export const STYLE = `
:root { color-scheme: light dark; --paper: #fbfaf7; --ink: #1c1b19; --soft: #6b675f; --rule: #dcd8ce; --hover: #f1eee6; --link: #1f4fa3; --bad: #a3261f; }
@media (prefers-color-scheme: dark) { :root { --paper: #161614; --ink: #eceae4; --soft: #9d998f; --rule: #35332e; --hover: #211f1c; --link: #9dbcf5; --bad: #f0958d; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--paper); color: var(--ink); font: 15px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
main, header { max-width: 860px; margin: 0 auto; padding: 0 24px; }
header { padding-top: 32px; }
main { padding-bottom: 80px; }
a { color: inherit; text-decoration: none; }
a:hover { color: var(--link); text-decoration: underline; text-underline-offset: 3px; }
a:focus-visible, input:focus-visible, button:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; border-radius: 2px; }
.top { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 24px; color: var(--soft); font-size: 13px; }
h1 { margin: 4px 0 0; font-size: 26px; line-height: 1.25; font-weight: 650; letter-spacing: -0.015em; overflow-wrap: anywhere; text-wrap: balance; }
h2 { margin: 44px 0 4px; font-size: 17px; font-weight: 650; }
p { margin: 8px 0; max-width: 65ch; }
.soft { color: var(--soft); }
.bad { color: var(--bad); }
nav { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 24px; margin-top: 20px; padding: 10px 0; border-block: 1px solid var(--rule); }
nav div { display: flex; flex-wrap: wrap; gap: 4px 20px; }
nav [aria-current] { font-weight: 650; }
nav .soft a { color: var(--soft); }
table { width: 100%; border-collapse: collapse; }
.scroll { overflow-x: auto; }
th { padding: 8px 0; color: var(--soft); font-size: 13px; font-weight: 500; text-align: left; vertical-align: bottom; }
td { padding: 6px 0; vertical-align: baseline; overflow-wrap: break-word; }
td + td, th + th { padding-left: 20px; }
.n { width: 1%; min-width: 7em; text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; overflow-wrap: normal; }
.d { white-space: nowrap; font-variant-numeric: tabular-nums; }
tbody tr:hover td { background: var(--hover); }
.lined td { border-top: 1px solid var(--rule); }
.group th { padding-top: 18px; color: var(--ink); font-size: 14px; font-weight: 650; }
.total td { font-weight: 600; }
.total .n span { display: inline-block; border-top: 1px solid var(--ink); padding-top: 2px; }
.grand td { padding-top: 14px; font-size: 16px; font-weight: 700; }
.grand .n span { display: inline-block; border-top: 1px solid var(--ink); border-bottom: 3px double var(--ink); padding: 2px 0; }
.was { color: var(--soft); font-weight: 400; }
pre { overflow-x: auto; margin: 16px 0; padding: 16px; border: 1px solid var(--rule); border-radius: 6px; font: 13px/1.6 ui-monospace, SFMono-Regular, Menlo, monospace; }
form { display: flex; gap: 8px; margin: 24px 0 12px; }
input { flex: 1; min-width: 0; padding: 8px 10px; border: 1px solid var(--rule); border-radius: 6px; background: transparent; color: inherit; font: inherit; }
button { padding: 8px 14px; border: 1px solid var(--rule); border-radius: 6px; background: transparent; color: inherit; font: inherit; cursor: pointer; }
.more { margin-top: 16px; }
@media (max-width: 560px) { main, header { padding-inline: 16px; } table { font-size: 14px; } td + td, th + th { padding-left: 10px; } .n { min-width: 0; } }
@media print { nav, .more, form { display: none; } body { background: none; } }
`;
