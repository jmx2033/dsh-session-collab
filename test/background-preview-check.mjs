import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
const directory = path.join(import.meta.dirname, 'ui-artifacts')
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'tongyan-background-check-'))
const browser = spawn(process.env.DSH_UI_EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', ['--headless=new','--disable-gpu','--no-first-run','--disable-background-networking','--disable-extensions','--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'], { stdio:'ignore' })
const pause = milliseconds => new Promise(resolve=>setTimeout(resolve,milliseconds))
let socket
try {
 let port
 for(let n=0;n<120;n++){try{port=Number((await fs.readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]);break}catch{await pause(50)}}
 assert.ok(port,'headless browser opened')
 const targets=await(await fetch(`http://127.0.0.1:${port}/json/list`)).json()
 socket=new WebSocket(targets.find(target=>target.type==='page').webSocketDebuggerUrl)
 await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=reject})
 let sequence=0;const pending=new Map()
 socket.onmessage=event=>{const message=JSON.parse(event.data);if(!message.id)return;const entry=pending.get(message.id);pending.delete(message.id);message.error?entry.reject(Error(message.error.message)):entry.resolve(message.result)}
 const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++sequence;pending.set(id,{resolve,reject});socket.send(JSON.stringify({id,method,params}))})
 async function evaluate(expression){const result=await send('Runtime.evaluate',{expression,returnByValue:true});if(result.exceptionDetails)throw Error(result.exceptionDetails.text);return result.result.value}
 const measurements=[]
 for(const width of [1440,390]){
  await send('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:width===390})
  for(const theme of ['night','paper','mist']){
   await send('Page.navigate',{url:pathToFileURL(path.join(directory,`background-${theme}.html`)).href})
   for(let n=0;n<100;n++){if(await evaluate('!!document.querySelector(".ty-detail-title")'))break;await pause(30)}
   const measurement=await evaluate(`({theme:document.documentElement.dataset.theme,width:innerWidth,viewport:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth,background:getComputedStyle(document.querySelector('.ty-root')).backgroundColor,wide:[...document.querySelectorAll('body *')].filter(node=>node.getBoundingClientRect().right>innerWidth+1).slice(0,5).map(node=>({className:node.className,width:node.getBoundingClientRect().width,right:node.getBoundingClientRect().right}))})`)
   measurements.push(measurement)
   assert.equal(measurement.scroll,measurement.viewport,'background preview must not overflow: '+JSON.stringify(measurement))
  }
 }
 await fs.writeFile(path.join(directory,'background-report.json'),JSON.stringify({measurements},null,2))
 console.log(JSON.stringify({checks:measurements.length,passed:measurements.length,measurements}))
} finally {socket?.close();browser.kill()}
