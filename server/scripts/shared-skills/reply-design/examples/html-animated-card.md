# Анимированная карточка статуса (HTML + CSS)

Запрос: «Покажи наглядно, что бэкап базы идёт, 68%».

```html
<!--tf-flat-->
<title>Бэкап базы идёт</title>
<style>
  :root { color-scheme: light dark; --card:#ffffff; --ink:#16202e; --sub:#5b6676; --line:#dfe6ee; --ok:#16a36a; }
  @media (prefers-color-scheme: dark) { :root { --card:#151b24; --ink:#eef3f9; --sub:#98a4b5; --line:#2a3442; --ok:#42d392; } }
  * { box-sizing:border-box; }
  html, body { margin:0; padding:0; background:transparent; }
  body { font-family:-apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif; color:var(--ink); }
  .card { display:flex; gap:14px; align-items:center; padding:16px; margin:4px; background:var(--card); border:1px solid var(--line); border-radius:18px; }
  .dot { width:14px; height:14px; border-radius:50%; background:var(--ok); box-shadow:0 0 0 0 rgba(22,163,106,.45); animation:pulse 1.8s ease-out infinite; flex:0 0 auto; }
  .title { font-size:15px; font-weight:600; margin:0 0 8px; }
  .bar { height:8px; background:var(--line); border-radius:999px; overflow:hidden; }
  .bar > span { display:block; height:100%; width:68%; border-radius:999px; background:var(--ok); animation:grow 900ms cubic-bezier(.22,1,.36,1) both; }
  .sub { margin:8px 0 0; font-size:12px; color:var(--sub); }
  @keyframes pulse { 70% { box-shadow:0 0 0 10px rgba(22,163,106,0); } 100% { box-shadow:0 0 0 0 rgba(22,163,106,0); } }
  @keyframes grow { from { width:0; } to { width:68%; } }
  @media (prefers-reduced-motion: reduce) { .dot, .bar > span { animation:none; } }
</style>
<div class="card">
  <span class="dot" aria-hidden="true"></span>
  <div style="flex:1;min-width:0">
    <p class="title">Бэкап базы · 68%</p>
    <div class="bar" role="progressbar" aria-valuenow="68" aria-valuemin="0" aria-valuemax="100"><span></span></div>
    <p class="sub">Осталось около 2 минут</p>
  </div>
</div>
```
