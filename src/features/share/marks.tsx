// Small platform marks for the Share window (to say where a video goes).
import type { SharePlatform } from '@shared/share'
import { TelegramMark } from '@/features/account/AccountPanel'

export function YouTubeMark({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" aria-hidden>
      <rect x="1" y="4.5" width="22" height="15" rx="4.5" fill="#FF0000" />
      <path d="M10 8.8v6.4l5.6-3.2z" fill="#fff" />
    </svg>
  )
}

export function FacebookMark({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" aria-hidden>
      <circle cx="12" cy="12" r="11" fill="#1877F2" />
      <path d="M13.4 23v-8h2.7l.4-3.2h-3.1V9.9c0-.9.3-1.5 1.6-1.5h1.6V5.6c-.3 0-1.3-.1-2.4-.1-2.4 0-4 1.4-4 4.1v2.3H7.5V15h2.7v8z" fill="#fff" />
    </svg>
  )
}

export function TikTokMark({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" aria-hidden>
      <rect width="24" height="24" rx="6" fill="#111" />
      <path d="M13.2 5.5h2.2c.2 1.5 1.3 2.7 2.9 2.9v2.2c-1.1 0-2.1-.3-2.9-.9v4.6a4 4 0 1 1-4-4v2.2a1.8 1.8 0 1 0 1.8 1.8z" fill="#25F4EE" transform="translate(-.5 -.4)" />
      <path d="M13.2 5.5h2.2c.2 1.5 1.3 2.7 2.9 2.9v2.2c-1.1 0-2.1-.3-2.9-.9v4.6a4 4 0 1 1-4-4v2.2a1.8 1.8 0 1 0 1.8 1.8z" fill="#FE2C55" transform="translate(.5 .4)" />
      <path d="M13.2 5.5h2.2c.2 1.5 1.3 2.7 2.9 2.9v2.2c-1.1 0-2.1-.3-2.9-.9v4.6a4 4 0 1 1-4-4v2.2a1.8 1.8 0 1 0 1.8 1.8z" fill="#fff" />
    </svg>
  )
}

export const PLATFORM_NAME: Record<SharePlatform, string> = { youtube: 'YouTube', facebook: 'Facebook', tiktok: 'TikTok', telegram: 'Telegram' }

export function PlatformMark({ p, className }: { p: SharePlatform; className?: string }) {
  if (p === 'youtube') return <YouTubeMark className={className} />
  if (p === 'facebook') return <FacebookMark className={className} />
  if (p === 'tiktok') return <TikTokMark className={className} />
  return <TelegramMark className={className} />
}
