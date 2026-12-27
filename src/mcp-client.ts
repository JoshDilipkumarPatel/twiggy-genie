import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { z } from 'zod'
import { issue, revoke } from './accounts.ts'
import { outputs, type ToolName } from './commerce/index.ts'
import { Fault } from './errors.ts'
import { localOrigin } from './web-auth.ts'

export type CallTool = <T extends ToolName>(name:T,args:unknown) => Promise<z.infer<typeof outputs[T]>>

export async function withGenieTools<T>(userId: string, session: string, work:(call:CallTool)=>Promise<T>) {
  const token = await issue(userId,'genie',session)
  const client = new Client({name:'twiggy-web',version:'0.1.0'})
  const transport = new StreamableHTTPClientTransport(new URL('/mcp',localOrigin), {
    requestInit: {headers:{ Authorization:'Bearer ' + token },redirect:'error'}
  })
  try {
    await client.connect(transport,{ timeout:5000 })
    let calls = 0
    const call: CallTool = async <K extends ToolName>(name:K,args:unknown) => {
      // Up to eight lines can each need an exact search and a fallback.
      // Reserve capacity for view, the atomic edit and the mandatory preview.
      if (++calls > 20) throw new Fault('TOOL_LIMIT')
      const result = CallToolResultSchema.parse(await client.callTool({name,arguments:args as Record<string,unknown>},undefined,{timeout:8000}))
      if (result.isError) {
        const first = result.content[0]
        const detail = first?.type === 'text' ? JSON.parse(first.text) : {}
        throw new Fault(detail.code ?? 'TOOL_FAILURE')
      }
      return outputs[name].parse(result.structuredContent) as z.infer<typeof outputs[K]>
    }
    return await work(call)
  } finally {
    await client.close().catch(() => undefined)
    await revoke(token)
  }
}
