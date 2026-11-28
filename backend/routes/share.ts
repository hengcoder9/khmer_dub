import type { FastifyInstance } from 'fastify'
import { existsSync, readFileSync } from 'node:fs'
import { parseUploadText } from '../../shared/share'
import {
  telegramChats,
  telegramLoginAnswer,
  telegramLoginCancel,
  telegramLoginStart,
  telegramLoginState,
  telegramLogout,
  telegramStatus
} from '../lib/telegram'

const bad = (message: string) => Object.assign(new Error(message), { statusCode: 400 })

export async function shareRoutes(app: FastifyInstance) {
  // the AI upload text saved next to an exported video ("<video>.txt")
  app.post<{ Body: { video: string } }>('/share/text', async (req) => {
    const txt = String(req.body?.video ?? '').replace(/\.[^.\\/]+$/, '.txt')
    if (!/\.txt$/i.test(txt) || !existsSync(txt)) return { found: false }
    return { found: true, ...parseUploadText(readFileSync(txt, 'utf8')) }
  })

  // Telegram: the user's own account (login stays on this PC)
  app.get('/share/telegram/status', async () => telegramStatus())
  app.post<{ Body: { apiId: number; apiHash: string; phone?: string } }>('/share/telegram/login', async (req) => {
    const b = req.body ?? ({} as never)
    if (!b.apiId || !/^[a-f0-9]{32}$/.test(b.apiHash ?? '')) throw bad('Telegram posting is not set up on the account server yet')
    const phone = b.phone?.replace(/[^\d+]/g, '')
    if (b.phone !== undefined && !/^\+?\d{6,16}$/.test(phone ?? '')) throw bad('Enter the phone number with the country code, e.g. +855 12 345 678')
    return telegramLoginStart({ apiId: Number(b.apiId), apiHash: b.apiHash }, phone ? { phone: phone.startsWith('+') ? phone : `+${phone}` } : { qr: true })
  })
  app.get('/share/telegram/login', async () => telegramLoginState())
  app.post<{ Body: { value: string } }>('/share/telegram/login/answer', async (req) => {
    telegramLoginAnswer(String(req.body?.value ?? ''))
    // let the next step (accepted / wrong code / password needed) arrive
    await new Promise((r) => setTimeout(r, 1200))
    return telegramLoginState()
  })
  app.post('/share/telegram/login/cancel', async () => {
    await telegramLoginCancel()
    return { ok: true }
  })
  app.post('/share/telegram/logout', async () => {
    await telegramLogout()
    return { ok: true }
  })
  app.get('/share/telegram/chats', async () => ({ chats: await telegramChats() }))
}
