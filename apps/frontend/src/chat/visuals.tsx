import type { Member } from './local-chat.ts'
import { initials } from './local-chat.ts'

const paths = {
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" /></>,
  moon: <path d="M20 15.5A8.7 8.7 0 0 1 8.5 4 8.7 8.7 0 1 0 20 15.5Z" />,
  search: <><circle cx="11" cy="11" r="6" /><path d="m16 16 4 4" /></>,
  bell: <><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" /><path d="M10 21h4" /></>,
  chat: <path d="M21 11a8 8 0 0 1-8 8H5l-3 3v-4a8 8 0 0 0 1-4V9a5 5 0 0 1 5-5h6a7 7 0 0 1 7 7Z" />,
  plus: <path d="M12 5v14M5 12h14" />,
  sidebar: <><rect x="3" y="4" width="18" height="16" rx="3" /><path d="M15 4v16" /></>,
  send: <path d="m22 2-7 20-4-9-9-4 20-7ZM22 2 11 13" />,
  smile: <><circle cx="12" cy="12" r="9" /><path d="M8 14a4 4 0 0 0 8 0M9 10h.01M15 10h.01" /></>,
  reply: <path d="m9 10 5 5m-5-5 5-5m-5 5h7a5 5 0 0 1 5 5v4" />,
  heart: <path d="M20.8 4.7a5.1 5.1 0 0 0-7.3 0L12 6.2l-1.5-1.5a5.1 5.1 0 0 0-7.3 7.3L12 21l8.8-9a5.1 5.1 0 0 0 0-7.3Z" />,
  settings: <><path d="M10 3h4l.5 2.5a7 7 0 0 1 1.8 1.1l2.4-.8 2 3.4-1.8 1.8a9 9 0 0 1 0 2l1.8 1.8-2 3.4-2.4-.8a7 7 0 0 1-1.8 1.1L14 21h-4l-.5-2.5a7 7 0 0 1-1.8-1.1l-2.4.8-2-3.4L5 13a9 9 0 0 1 0-2L3.3 9.2l2-3.4 2.4.8a7 7 0 0 1 1.8-1.1L10 3Z" /><circle cx="12" cy="12" r="3" /></>,
  logout: <><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M10 12h11m-4-4 4 4-4 4" /></>,
  user: <><circle cx="12" cy="8" r="4" /><path d="M4 20a8 8 0 0 1 16 0" /></>,
  users: <><circle cx="9" cy="8" r="3" /><path d="M2 20a7 7 0 0 1 14 0m0-14a3 3 0 1 1 0 6m2 2a6 6 0 0 1 4 6" /></>,
  lock: <><rect x="5" y="10" width="14" height="11" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2" /></>,
  shield: <path d="M12 22S4 18 4 11V5l8-3 8 3v6c0 7-8 11-8 11Zm-3-10 2 2 4-4" />,
  palette: <><path d="M12 3a9 9 0 1 0 0 18h1a2 2 0 0 0 1.4-3.4 1.5 1.5 0 0 1 1.1-2.6H18a3 3 0 0 0 3-3 9 9 0 0 0-9-9Z" /><path d="M7.5 13h.01m1-4h.01m4-2h.01m4 2h.01" /></>,
  wifi: <><path d="M2 8a16 16 0 0 1 20 0M5 12a11 11 0 0 1 14 0m-11 4a6 6 0 0 1 8 0M12 20h.01" /></>,
  offline: <><path d="m3 3 18 18M2 8a16 16 0 0 1 4-2.3m4.5-1.1A16 16 0 0 1 22 8M5 12a11 11 0 0 1 5-2m6 .5a11 11 0 0 1 3 1.5M8 16a6 6 0 0 1 6-1.2M12 20h.01" /></>,
  arrowLeft: <path d="m12 19-7-7 7-7M5 12h14" />,
  x: <path d="m6 6 12 12M18 6 6 18" />,
  monitor: <><rect x="3" y="4" width="18" height="13" rx="2" /><path d="M8 21h8m-4-4v4" /></>,
  external: <path d="M13 5h6v6m0-6-9 9m7-1v6H5V7h6" />,
  checks: <path d="m2 12 4 4 10-10m-5 10 2 2L23 8" />,
  maximize: <path d="M8 3H3v5m13-5h5v5M3 16v5h5m8 0h5v-5" />,
  minimize: <path d="M3 8h5V3m8 0v5h5M8 21v-5H3m18 0h-5v5" />,
  check: <path d="m5 12 4 4L19 6" />,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v6l4 2" /></>,
  hash: <path d="M5 9h15M4 15h15M10 3 7 21m10-18-3 18" />,
  file: <path d="M6 3h7l5 5v13H6V3Zm7 0v5h5M9 12h6m-6 4h6" />,
  phone: <path d="m7 3 3 5-2.5 2a13 13 0 0 0 6.5 6.5l2-2.5 5 3v2a2 2 0 0 1-2.3 2A19 19 0 0 1 3 5.3 2 2 0 0 1 5 3Z" />,
  phoneOff: <path d="M3 16v-3a2 2 0 0 1 .8-1.6 14 14 0 0 1 16.4 0 2 2 0 0 1 .8 1.6v3h-5v-3a10 10 0 0 0-8 0v3Z" />,
  camera: <path d="M15 9l5.5-3v12L15 15M5 6h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z" />,
  cameraOff: <path d="m3 3 18 18M15 9l5.5-3v9m-6 2.5a2 2 0 0 1-1.5.5H5a2 2 0 0 1-2-2V8a2 2 0 0 1 .5-1.3M8 6h5a2 2 0 0 1 2 2v3" />,
  mic: <><rect x="9" y="2" width="6" height="13" rx="3" /><path d="M5 10v2a7 7 0 0 0 14 0v-2m-7 9v3m-3 0h6" /></>,
  micOff: <path d="m3 3 18 18m-6-10V5a3 3 0 0 0-5.8-1M9 10v2a3 3 0 0 0 4 2.8M5 10v2a7 7 0 0 0 12 4.9m2-4.9v-2m-7 9v3m-3 0h6" />,
}

export type IconName = keyof typeof paths

export function Icon({ name }: { name: IconName }) {
  return <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">{paths[name]}</svg>
}

export function Logo() {
  return <span class="logo-mark" aria-hidden="true">
    <svg viewBox="0 0 100 100"><path d="M66 28c-4-5-10-7-17-7-10 0-17 5-17 12 0 15 36 9 36 25 0 8-8 13-18 13-8 0-14-3-18-8" fill="none" stroke="currentColor" stroke-width="9" stroke-linecap="round" /></svg>
  </span>
}

export function Ambience() {
  return <div class="ambience" aria-hidden="true">
    <span class="glow glow-top" /><span class="glow glow-bottom" /><span class="glow glow-side" />
    <svg class="waves" viewBox="0 0 1440 300" preserveAspectRatio="none">
      <path d="M0 190C240 108 480 272 720 190S1200 108 1440 190 1920 272 2160 190" />
      <path d="M0 234C240 154 480 314 720 234S1200 154 1440 234 1920 314 2160 234" />
      <path d="M0 150C240 70 480 230 720 150S1200 70 1440 150 1920 230 2160 150" />
    </svg>
  </div>
}

export function Avatar({ member, size = 'normal', presence = false }: {
  member: Member
  size?: 'small' | 'normal' | 'large'
  presence?: boolean
}) {
  return <span class={`avatar avatar-${size}`} style={{ backgroundColor: member.color }} aria-hidden="true">
    {member.avatar ? <img src={member.avatar} alt="" /> : initials(member.name)}
    {presence && member.online !== null && <span class={`avatar-dot ${member.online ? 'is-online' : 'is-offline'}`} />}
  </span>
}
