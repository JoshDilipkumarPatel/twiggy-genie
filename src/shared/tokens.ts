import { z } from 'zod'
export const OPAQUE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/
export const opaqueToken = z.string().regex(OPAQUE_TOKEN_RE)
