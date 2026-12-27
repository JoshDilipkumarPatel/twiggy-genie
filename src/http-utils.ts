import { Fault } from './errors.ts'

export async function boundedJson(response: Response, maxBytes = 65_536) {
  if (!response.ok || !response.body) throw new Fault('PROVIDER_ERROR')
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of response.body) {
    bytes += chunk.byteLength
    if (bytes > maxBytes) throw new Fault('PROVIDER_ERROR')
    chunks.push(Buffer.from(chunk))
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Fault('PROVIDER_ERROR')
  }
}
