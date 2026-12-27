import {useRef, useState} from 'react'
import {api,explain,RequestError} from './api.ts'

export function Evidence({orderId,attached,onUnauthorized}:{orderId:string,attached:boolean,onUnauthorized?:()=>void}){
  const [thumb,setThumb]=useState('')
  // Metadata may arrive after the delivery card mounts. Local writes take
  // precedence until navigation reloads the authoritative summary.
  const [saved,setExists]=useState<boolean>()
  const exists=saved??attached
  const [busy,setBusy]=useState(false)
  const [status,setStatus]=useState('')
  const reqSeq=useRef(0)
  const url='meals/photo/'+orderId
  function reportError(e: unknown) {
    if (e instanceof RequestError && e.code === 'UNAUTHORIZED') {
      onUnauthorized?.()
      return
    }
    setStatus(e instanceof RequestError ? explain(e) : 'Could not read that image. Try another JPEG, PNG or WebP photo.')
  }
  async function upload(file:File){
    const seq=++reqSeq.current
    setBusy(true)
    setStatus('')
    try{
      if(!['image/jpeg','image/png','image/webp'].includes(file.type)||file.size>5000000){
        if(seq===reqSeq.current)setStatus('Choose a JPEG, PNG or WebP up to 5 MB.')
        return
      }
      const image=await createImageBitmap(file)
      let photo=''
      try{
        const canvas=document.createElement('canvas')
        const scale=Math.min(1,160/Math.max(image.width,image.height))
        canvas.width=Math.max(1,Math.round(image.width*scale))
        canvas.height=Math.max(1,Math.round(image.height*scale))
        const ctx=canvas.getContext('2d')
        if(!ctx)throw new Error('Canvas unavailable')
        ctx.drawImage(image,0,0,canvas.width,canvas.height)
        photo=canvas.toDataURL('image/jpeg',0.53)
      }finally{image.close()}
      if(photo.length>28000){if(seq===reqSeq.current)setStatus('Choose a simpler photo.');return}
      await api(url,{photo})
      if(seq===reqSeq.current){
        setThumb(photo)
        setExists(true)
        setStatus('Photo attached to this delivery.')
      }
    }catch(e){if(seq===reqSeq.current)reportError(e)}
    finally{if(seq===reqSeq.current)setBusy(false)}
  }
  return <details><summary>Delivery photo</summary>
    <small>Optional private thumbnail. Show the food only. Remove it here anytime.</small>
    <input aria-label="Attach delivery photo" disabled={busy} type="file" accept="image/jpeg,image/png,image/webp" onChange={e=>{
      const file=e.target.files?.[0]
      e.target.value=''
      if(file)void upload(file)
    }}/>
    {exists&&<div className="meal-row">
      {thumb?<img src={thumb} alt="Delivery attachment"/>:<button className="link" disabled={busy} onClick={async()=>{
        const seq=++reqSeq.current
        setBusy(true)
        setStatus('')
        try{
          const data=await api<{photo:string}>(url)
          if(seq===reqSeq.current)setThumb(data.photo)
        }catch(e){if(seq===reqSeq.current)reportError(e)}
        finally{if(seq===reqSeq.current)setBusy(false)}
      }}>View photo</button>}
      <button className="link" disabled={busy} onClick={async()=>{
        const seq=++reqSeq.current
        setBusy(true)
        setStatus('')
        try{
          await api(url,{photo:null})
          if(seq===reqSeq.current){setExists(false);setThumb('');setStatus('Photo removed.')}
        }catch(e){if(seq===reqSeq.current)reportError(e)}
        finally{if(seq===reqSeq.current)setBusy(false)}
      }}>Remove photo</button>
    </div>}
    {status&&<small role="status">{status}</small>}
  </details>
}
