import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright'

const base = new URL(process.argv[2])
assert.ok(base.protocol==='https:' || base.hostname==='127.0.0.1')
// Synthetic microphone signal, simulated browser recognition and playback callbacks.
// The actual web interface, commerce calls, quotes and sessions are unmodified.
const browser=await chromium.launch({...(process.env.PLAYWRIGHT_CHANNEL==='bundled'?{}:{channel:process.env.PLAYWRIGHT_CHANNEL??'chrome'}),args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']})
const page=await browser.newPage({viewport:{width:1320,height:860}})
page.setDefaultTimeout(40000)
const listMode=process.argv.includes('--list')
const errors:string[]=[]
page.on('pageerror',e=>errors.push(e.message))
await page.addInitScript(()=>{
  const fetchOriginal=window.fetch
  window.fetch=async (...args)=>{
    const response=await fetchOriginal(...args)
    if(args[0]==='/api/chat' && args[1]?.method==='POST') {
      void response.clone().text().then(text=>{
        for(const row of text.trim().split('\n')) {
          const event=JSON.parse(row)
          if(event.type==='model_action' && event.name==='extract_dishes') document.body.dataset.extracted='yes'
        }
      })
    }
    return response
  }
  type Result = {results:Array<{0:{transcript:string},isFinal:boolean}>}
  class Speech {
    chunks:Result['results']=[]
    onresult?: (event:Result)=>void
    start(){
      document.body.dataset.listening='1'
      window.addEventListener('transcript',this.dispatch)
    }
    abort(){
      delete document.body.dataset.listening
      window.removeEventListener('transcript',this.dispatch)
    }
    dispatch=(event:Event)=>{
      const {text,final}=(event as CustomEvent).detail
      const chunk={0:{transcript:text},isFinal:final}
      this.onresult?.({results:[...this.chunks,chunk]})
      if(final) this.chunks.push(chunk)
    }
  }
  Object.defineProperty(window,'SpeechRecognition',{value:Speech})
  window.speechSynthesis.speak=line=>{
    document.body.dataset.spoken=line.text
    setTimeout(()=>line.dispatchEvent(new Event('end')),100)
  }
})
async function utter(text:string,final=true,more=false){
  await page.waitForFunction(()=>document.body.dataset.listening==='1')
  await page.evaluate(detail=>window.dispatchEvent(new CustomEvent('transcript',{detail})),{text,final})
  if(final && !more) await page.waitForFunction(()=>!document.body.dataset.listening)
}
const btn=(name:string)=>page.getByRole('button',{name,exact:true})
const orders=()=>page.evaluate(async()=> (await (await fetch('/api/orders')).json()).length)
try{
  await page.goto(base.origin)
  await btn('Create account').click()
  await page.locator('input[name=email]').fill(randomUUID()+'@twiggy.test')
  await page.locator('input[name=password]').fill(randomUUID())
  await page.locator('input[name=budget]').fill('3000')
  if(!listMode) await page.locator('input[name=allergens][value=peanut]').check()
  await btn('Create account').last().click()
  await btn('Start voice chat').click()
  await utter('Pav Bhaji from Royal Darbar',false)
  await page.locator('.voice-panel').getByText('Pav Bhaji from Royal Darbar').waitFor()
  await page.waitForFunction(()=>Array.from(document.querySelectorAll('.voice-wave i')).some(i=>i.clientHeight>4))
  assert.equal(await page.locator('.basket .count').innerText(),'0')
  await page.screenshot({path:'test-results/live-wave.png'})
  if(listMode) {
    await utter('Order 2 power G',true,true)
    await page.waitForTimeout(350)
    await utter('3 masala dosas and one vada pav')
    await page.locator('.review').getByText('2 separate deliveries').waitFor()
    await page.waitForFunction(()=>document.body.dataset.spoken?.includes('Your total is'))
    const spoken=await page.evaluate(()=>document.body.dataset.spoken!)
    assert.match(spoken,/2 Pav Bhaji/i)
    assert.match(spoken,/3 Masala Dosa/i)
    assert.match(spoken,/1 Vada Pav/i)
    assert.equal(spoken.match(/arriving in about \d+ minutes/g)?.length,2)
    assert.match(spoken,/including 40 rupees for delivery/)
    assert.match(spoken,/yes place order/)
    assert.doesNotMatch(spoken,/say .?yes.? to place/i)
    assert.equal(await orders(),0)
    console.log(spoken)
    if(process.argv.includes('--nvidia')) assert.equal(await page.evaluate(()=>document.body.dataset.extracted),'yes','Expected NVIDIA to return an extract_dishes tool call')
    await page.screenshot({path:'test-results/spoken-list.png'})
  } else {
    await utter('Could I get Pav Bhaji from Royal Darbar 61?')
    await page.locator('.review').getByRole('button',{name:'Confirm order',exact:true}).waitFor()
    await utter('Can you also add Mysore Masala Dosa please')
    await page.locator('.review').getByText('2 separate deliveries').waitFor()
    await page.locator('.reply').filter({hasText:'for a separate delivery'}).last().waitFor()
  }
  await utter('create a group link')
  await page.getByLabel('Group link',{exact:true}).waitFor()
  await page.waitForFunction(()=>document.body.dataset.spoken?.includes('group link is ready'))
  await page.locator('.voice-panel').waitFor({state:'hidden'})
  await btn('Close').click()
  await btn('Start voice chat').click()
  await utter('press order')
  await utter('yes')
  await page.waitForFunction(()=>/^Please say (?:confirm order or )?yes place order/.test(document.body.dataset.spoken ?? ''))
  assert.equal(await orders(),0)
  await utter('yes place order')
  await page.getByText(/Placed 2 orders/).first().waitFor()
  await page.locator('.timeline').nth(1).waitFor()
  assert.equal(await orders(),2)
  await utter('end call')
  await page.locator('.voice-panel').waitFor({state:'hidden'})
  await page.setViewportSize({width:390,height:844})
  assert.equal(await btn('Dictate message').count(),0)
  assert.equal(await btn('Read last reply').count(),0)
  await btn('Start voice chat').click()
  await utter('where are my orders',false)
  assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth))
  await page.screenshot({path:'test-results/mobile-wave.png'})
  await utter('end call')
  await page.locator('.voice-panel').waitFor({state:'hidden'})
  assert.equal(await page.locator('textarea').inputValue(),'')
  assert.equal(await orders(),2)
  assert.deepEqual(errors,[])
  console.log('Passed waveform, interim transcript, split review, voice group link, explicit approval, two timelines, mobile and voice-only controls.')
} finally {await browser.close()}
