import fs from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'

const directory = import.meta.dirname
const artifacts = path.join(directory, 'ui-artifacts')
const source = await fs.readFile(path.join(artifacts, 'screenshot.html'), 'utf8')
const choices = [
  { id: 'night', name: '墨蓝书房', note: '深色案头 · 青玉重点 · 独立实色背景', palette: ['#14232b','#1c3038','#a4d4bf'], variables: '' },
  { id: 'paper', name: '宣纸青墨', note: '暖白纸面 · 墨绿文字 · 适合长时间审阅', palette: ['#f3efe4','#faf8f1','#21634f'], variables: '--ty-paper:#f3efe4;--ty-surface:#faf8f1;--ty-hover:#e4e9de;--ty-ink:#243c34;--ty-muted:#56675e;--ty-line:#bfc8ba;--ty-jade:#21634f;--ty-alert:#a03a31;--ty-action-ink:#ffffff;--ty-rail:#e8e9df;--ty-header:#efebdf;--ty-inspector:#eceedf;color-scheme:light;' },
  { id: 'mist', name: '烟青磨砂', note: '雾青底色 · 浅灰卡片 · 清爽的阅读层次', palette: ['#dce6e3','#f1f5f3','#2d655b'], variables: '--ty-paper:#dce6e3;--ty-surface:#f1f5f3;--ty-hover:#c8d9d3;--ty-ink:#213b36;--ty-muted:#4b655c;--ty-line:#a7bcb3;--ty-jade:#2d655b;--ty-alert:#9f3931;--ty-action-ink:#ffffff;--ty-rail:#cadbd4;--ty-header:#d0dfd8;--ty-inspector:#d1e0d9;color-scheme:light;' },
]
const css = `
html,body{background:#14232b!important}
#sample-banner,#sample-controls{display:none!important}
.preview-note{display:flex;justify-content:space-between;gap:16px;align-items:center;padding:16px 24px;background:#f3efe4;color:#243c34;font:14px/1.6 'Microsoft YaHei',sans-serif;border-bottom:1px solid #bfc8ba}
.preview-note strong{font-family:'STSong','SimSun',serif;font-size:20px;letter-spacing:.08em}
.preview-note small{display:block;color:#52645e;font-size:12px}
.preview-switcher{display:flex;gap:8px;flex-wrap:wrap}.preview-switcher button{min-height:44px;padding:8px 14px;border:1px solid #bfc8ba;border-radius:6px;background:transparent;color:#243c34;cursor:pointer;font:inherit}
.preview-switcher button[aria-pressed=true]{background:#21634f;color:white;border-color:#21634f}
.preview-switcher button:focus-visible{outline:2px solid #21634f;outline-offset:3px}
:root .ty-root{min-height:calc(100dvh - 84px)}

@media(max-width:700px){.preview-note{display:block;padding:12px 16px}.preview-switcher{margin-top:10px}.preview-switcher button{flex:1;padding:8px}.ty-root{min-height:100dvh}}
`
const nav = `<div class="preview-note"><div><strong id="preview-name">同砚 · 墨蓝书房</strong><small id="preview-caption">风格示意 · 样本任务与过程，非真实验收结果</small></div><nav class="preview-switcher" aria-label="背景风格">${choices.map(choice => `<button type="button" data-theme-choice="${choice.id}">${choice.name}</button>`).join('')}</nav></div>`
const script = `<script>const themeNames=${JSON.stringify(Object.fromEntries(choices.map(item=>[item.id,item.name])))};function setTheme(theme){document.documentElement.dataset.theme=theme;localStorage.setItem('session-collab-theme',theme);window.dispatchEvent(new CustomEvent('session-collab-theme',{detail:theme}));document.querySelector('#preview-name').textContent='同砚 · '+themeNames[theme];document.querySelectorAll('[data-theme-choice]').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.themeChoice===theme)));}document.querySelectorAll('[data-theme-choice]').forEach(button=>button.addEventListener('click',()=>setTheme(button.dataset.themeChoice)));setTheme(document.documentElement.dataset.theme);</script>`
for (const choice of choices) {
  const html = source.replace('<html lang="zh-CN"', `<html data-theme="${choice.id}" lang="zh-CN"`)
    .replace('</head>', `<style>${css}</style></head>`)
    .replace('<body>', '<body>' + nav)
    .replace('</body>', script + '</body>')
  await fs.writeFile(path.join(artifacts, `background-${choice.id}.html`), html)
}
await fs.copyFile(path.join(artifacts, 'background-night.html'), path.join(artifacts, '同砚背景风格对照.html'))
assert.equal(choices.length, 3)
console.log(JSON.stringify({ generated: choices.map(choice=>({id:choice.id,name:choice.name,path:path.join(artifacts,`background-${choice.id}.html`)})), interactive:path.join(artifacts,'同砚背景风格对照.html') }))
