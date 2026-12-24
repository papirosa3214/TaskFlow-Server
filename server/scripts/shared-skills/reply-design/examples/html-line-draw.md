# Рисующаяся линия графика (HTML + SVG)

Запрос: «Покажи рост выручки по месяцам: 120 → 150 → 135 → 190 → 220».

```html
<!--tf-flat-->
<title>Выручка по месяцам</title>
<style>
  :root { color-scheme: light dark; --ink:#16202e; --sub:#5b6676; --line:#dfe6ee; --accent:#3b82f6; }
  @media (prefers-color-scheme: dark) { :root { --ink:#eef3f9; --sub:#98a4b5; --line:#2a3442; --accent:#60a5fa; } }
  html, body { margin:0; padding:0; background:transparent; }
  body { font-family:-apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif; color:var(--ink); padding:4px; }
  .head { display:flex; justify-content:space-between; align-items:baseline; margin:0 4px 10px; }
  .head b { font-size:15px; }
  .head span { color:var(--sub); font-size:12px; }
  svg { display:block; width:100%; height:auto; }
  .grid { stroke:var(--line); stroke-width:1; }
  .line { fill:none; stroke:var(--accent); stroke-width:3; stroke-linecap:round; stroke-linejoin:round; stroke-dasharray:460; stroke-dashoffset:460; animation:draw 1.1s cubic-bezier(.22,1,.36,1) forwards; }
  .area { fill:var(--accent); opacity:.12; animation:fade .9s .35s both; }
  .pt { fill:var(--accent); animation:pop .45s both; }
  .dot { font-size:11px; fill:var(--sub); }
  @keyframes draw { to { stroke-dashoffset:0; } }
  @keyframes fade { from { opacity:0; } to { opacity:.12; } }
  @keyframes pop { from { opacity:0; transform:scale(.4); transform-origin:center; } to { opacity:1; transform:scale(1); } }
  @media (prefers-reduced-motion: reduce) { .line, .area, .pt { animation:none; stroke-dashoffset:0; opacity:1; } }
</style>
<div class="head"><b>Выручка, тыс. ₽</b><span>янв — май · +83%</span></div>
<svg viewBox="0 0 320 140" role="img" aria-label="Выручка растёт с 120 до 220 тысяч рублей">
  <line class="grid" x1="16" y1="116" x2="304" y2="116"/>
  <line class="grid" x1="16" y1="76" x2="304" y2="76"/>
  <line class="grid" x1="16" y1="36" x2="304" y2="36"/>
  <path class="area" d="M16 116 L16 90 L88 78 L160 86 L232 48 L304 25 L304 116 Z"/>
  <path class="line" d="M16 90 L88 78 L160 86 L232 48 L304 25"/>
  <circle class="pt" style="animation-delay:.15s" cx="16" cy="90" r="4"/>
  <circle class="pt" style="animation-delay:.35s" cx="88" cy="78" r="4"/>
  <circle class="pt" style="animation-delay:.55s" cx="160" cy="86" r="4"/>
  <circle class="pt" style="animation-delay:.75s" cx="232" cy="48" r="4"/>
  <circle class="pt" style="animation-delay:.95s" cx="304" cy="25" r="4"/>
  <text class="dot" x="16" y="134">120</text><text class="dot" x="88" y="134">150</text>
  <text class="dot" x="156" y="134">135</text><text class="dot" x="228" y="134">190</text>
  <text class="dot" x="292" y="134">220</text>
</svg>
```
