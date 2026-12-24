# Простой интерактив с кнопкой (HTML + JS)

Запрос: «Сделай кнопку, которая добавляет 10% к прогрессу».

```html
<!--tf-flat-->
<title>Прогресс с кнопкой</title>
<style>
  :root { color-scheme: light dark; --card:#ffffff; --ink:#16202e; --sub:#5b6676; --line:#dfe6ee; --accent:#f97316; }
  @media (prefers-color-scheme: dark) { :root { --card:#151b24; --ink:#eef3f9; --sub:#98a4b5; --line:#2a3442; --accent:#fb923c; } }
  * { box-sizing:border-box; }
  html, body { margin:0; padding:0; background:transparent; }
  body { font-family:-apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif; color:var(--ink); }
  .card { margin:4px; padding:16px; background:var(--card); border:1px solid var(--line); border-radius:18px; }
  .row { display:flex; justify-content:space-between; align-items:center; gap:12px; }
  .num { font-size:28px; font-weight:700; font-variant-numeric:tabular-nums; }
  .bar { height:10px; margin:12px 0 14px; border-radius:999px; background:var(--line); overflow:hidden; }
  .bar > span { display:block; height:100%; width:40%; border-radius:999px; background:var(--accent); transition:width .35s cubic-bezier(.22,1,.36,1); }
  button { min-height:44px; padding:0 18px; border:0; border-radius:12px; background:var(--accent); color:#fff; font:600 15px/1 -apple-system, sans-serif; }
  button:active { transform:scale(.97); }
  button:disabled { opacity:.45; }
  .sub { color:var(--sub); font-size:12px; margin:0; }
  @media (prefers-reduced-motion: reduce) { .bar > span { transition:none; } }
</style>
<div class="card">
  <div class="row"><span class="sub">Готово к запуску</span><span class="num" id="value">40%</span></div>
  <div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="40"><span id="fill"></span></div>
  <button id="add" type="button">Добавить 10%</button>
</div>
<script>
  const value = document.getElementById('value');
  const fill = document.getElementById('fill');
  const button = document.getElementById('add');
  let percent = 40;
  const paint = () => {
    value.textContent = percent + '%';
    fill.style.width = percent + '%';
    fill.parentElement.setAttribute('aria-valuenow', String(percent));
    button.disabled = percent >= 100;
    button.textContent = percent >= 100 ? 'Готово' : 'Добавить 10%';
  };
  button.addEventListener('click', () => { percent = Math.min(100, percent + 10); paint(); });
  paint();
</script>
```
