import fs from 'node:fs/promises'
import path from 'node:path'
const artifactRoot = path.resolve(import.meta.dirname, '../../.dsh-vision-toolkit/artifacts')
const output = path.join(import.meta.dirname, 'ui-artifacts', 'background-comparison.html')
const styles = [
 { key:'night', name:'墨蓝书房', tag:'已补入默认背景', text:'墨蓝底、深浅分栏、青玉强调。与现有夜色主题衔接自然，适合夜间工作。', colors:['#14232b','#1c3038','#a4d4bf'] },
 { key:'paper', name:'宣纸青墨', tag:'浅色参考', text:'暖白纸面、墨绿文字、浅纸纹。更像一册摊开的审阅手记，长文阅读清晰。', colors:['#f3efe4','#e8e9df','#21634f'] },
 { key:'mist', name:'烟青磨砂', tag:'清爽参考', text:'低饱和雾青、浅灰卡片、轻磨砂标题。层次更轻，保留清楚的文字承载面。', colors:['#dce6e3','#f1f5f3','#2d655b'] },
]
const cards = []
for (const [index, style] of styles.entries()) {
 const image = await fs.readFile(path.join(artifactRoot, `tongyan-${style.key}-desktop.png`))
 cards.push(`<article><div class="caption"><span class="number">0${index+1}</span><div><h2>${style.name}</h2><span>${style.tag}</span></div><div class="palette">${style.colors.map(color=>`<i style="background:${color}"></i>`).join('')}</div></div><img alt="${style.name}界面示意" src="data:image/png;base64,${image.toString('base64')}"><p>${style.text}</p></article>`)
}
await fs.writeFile(output,`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>同砚 · 背景风格对照</title><style>*{box-sizing:border-box}body{margin:0;background:#eae7df;color:#243c34;font:16px/1.7 'Microsoft YaHei',sans-serif;padding:36px}header{display:flex;justify-content:space-between;align-items:end;margin-bottom:28px;padding-bottom:20px;border-bottom:1px solid #bfc8ba}h1,h2,p{margin:0}h1,h2{font-family:'STSong','SimSun',serif}h1{font-size:32px;letter-spacing:.16em}header p{color:#52645e;font-size:14px}main{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:24px}article{background:#f8f5ed;border:1px solid #c5cabe;min-width:0}.caption{display:flex;align-items:center;gap:12px;padding:16px}.caption h2{font-size:23px}.caption span{font-size:12px;color:#52645e}.caption .number{font:24px 'SimSun',serif;color:#21634f}.palette{display:flex;gap:4px;margin-left:auto}.palette i{height:16px;width:16px;border:1px solid #0002;border-radius:50%}img{display:block;width:100%;border-top:1px solid #c5cabe;border-bottom:1px solid #c5cabe}article p{font-size:14px;padding:16px 18px;min-height:100px}footer{margin-top:20px;display:flex;justify-content:space-between;font-size:12px;color:#52645e}@media(max-width:700px){body{padding:20px}main{grid-template-columns:1fr}header{display:block}}</style><header><h1>同砚 · 三种案头</h1><p>背景与配色示意｜同一组件、同一样本内容</p></header><main>${cards.join('')}</main><footer><span>独立背景覆盖正文区域，分栏与时间线保持一致。</span><span>示意中的任务、模型与过程均为样本。</span></footer></html>`)
console.log(output)
