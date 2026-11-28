// The user's Telegram login (GramJS session string) — a full account login, so it is kept encrypted with
// Windows DPAPI (safeStorage) and only ever handed to this PC's backend.
import { app, safeStorage } from 'electron'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface TgStored {
  session: string
  apiId: number
  apiHash: string
}

const file = () => join(app.getPath('userData'), 'telegram.json')

export function loadTelegram(): TgStored | null {
  try {
    if (!existsSync(file())) return null
    const j = JSON.parse(readFileSync(file(), 'utf8')) as { enc?: string; apiId?: number; apiHash?: string }
    if (!j.enc || !j.apiId || !j.apiHash) return null
    return { session: safeStorage.decryptString(Buffer.from(j.enc, 'base64')), apiId: j.apiId, apiHash: j.apiHash }
  } catch {
    return null
  }
}

export function saveTelegram(s: { session?: string | null; apiId?: number; apiHash?: string }): void {
  if (!s.session || !s.apiId || !s.apiHash) {
    rmSync(file(), { force: true })
    return
  }
  if (!safeStorage.isEncryptionAvailable()) return
  writeFileSync(file(), JSON.stringify({ enc: safeStorage.encryptString(s.session).toString('base64'), apiId: s.apiId, apiHash: s.apiHash }), 'utf8')
}
