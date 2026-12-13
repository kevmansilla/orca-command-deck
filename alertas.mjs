// «Alertas en esta compu»: prender o apagar, a mano y en esta compu sola, las automatizaciones de Orca del bot Kevinito
// (Kevin las corre en la framework o en la thinkpad, nunca en las dos). Las compus no se hablan: todo es local.
// Las automatizaciones se buscan por nombre (los ids cambian de una compu a otra); con nombres repetidos, el id elegido
// se guarda por compu en la caché, que no viaja con la migración.
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'

const HOUR = 3_600_000

// Qué archivos del estado del harness hay que sacar para que cada precheck siembre y calle (diagnosticos/README.md del
// harness de DineroFull, «Máquina sin estado»), o por qué no hace falta. Leído del código del harness el 2026-12-13:
// - juntar-evidencia-alerta sin `alerta-watermark` lo siembra en la última seq y no despierta a nadie;
// - avisar-resoluciones sin `resoluciones-avisadas.txt` marca todo como avisado y no manda nada;
// - vigia.py sin `vigia-versiones.json` marca todo como visto y no manda nada;
// - Pacioli guarda lo que recuerda en el repo pacioli, que sincroniza antes de correr;
// - verificar.py de Tailscale sin estado mandaría un «verificado»: con estado viejo, a lo sumo repite ese aviso semanal.
// Una automatización que no está acá ni trae `state` en la config se prende sin sembrar (y el panel lo dice).
const PACIOLI = { state: [], note: 'Su estado viaja en el repo pacioli (lo sincroniza antes de correr): no hace falta sembrar.' }
const VIGIA = { state: ['vigia-versiones.json'] }
const DE_TURNO = { state: [], note: 'Corre cada 5 min y arranca con de-turno: no hace falta sembrar.' }
export const KNOWN = {
  'Diagnostico de alertas crediweb': { state: ['alerta-watermark', 'alerta-watermark-ff-capital'] },
  'Aviso de resoluciones': { state: ['resoluciones-avisadas.txt'] },
  'Vigia de versiones (domingo)': VIGIA,
  'Vigia de versiones (lun-vie)': VIGIA,
  'Pacioli: contraste con Sisgen (mar-sab)': PACIOLI,
  'Pacioli: contraste con Sisgen, repaso': PACIOLI,
  'Pacioli: revisión semanal de normas': PACIOLI,
  'Chequeo de Tailscale': { state: [], note: 'Sembrar no le sirve: con estado viejo, a lo sumo repite el «verificado» semanal.' },
  'Ian te dejo algo en el harness': DE_TURNO,
  'Ian te asignó un ticket en Jira': DE_TURNO,
  'Trabas de negocio': DE_TURNO
}

// Todas las automatizaciones del bot Kevinito que corren en una sola compu, avisen por Telegram o por chat.
export const DEFAULT_ALERTAS = {
  automations: [
    'Diagnostico de alertas crediweb',
    'Pacioli: contraste con Sisgen (mar-sab)',
    'Pacioli: contraste con Sisgen, repaso',
    'Pacioli: revisión semanal de normas',
    'Vigia de versiones (domingo)',
    'Vigia de versiones (lun-vie)',
    'Chequeo de Tailscale',
    'Aviso de resoluciones',
    'Ian te dejo algo en el harness',
    'Ian te asignó un ticket en Jira',
    'Trabas de negocio',
    'Daily del equipo',
    'Chequeo de Cloudflare (semanal)'
  ],
  // La vieja de la framework, deshabilitada a propósito: no se prende nunca (prefijo del id).
  ignoreIds: ['360b0864'],
  seedHours: 2,
  stateDir: join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local/state'), 'harness'),
  notify: join(homedir(), '.orca/bots/new-bot/bin/avisar-escritorio')
}

// La parte `alertas` de policy.json, con los valores por defecto. `automations` acepta nombres o {name, state}.
export function alertasConfig(raw, expandHome = (p) => p) {
  const data = raw && typeof raw === 'object' ? raw : {}
  const list = Array.isArray(data.automations) && data.automations.length ? data.automations : DEFAULT_ALERTAS.automations
  const automations = list
    .map((a) => (typeof a === 'string' ? { name: a } : a && typeof a.name === 'string' ? a : null))
    .filter(Boolean)
    .map((a) => {
      const name = a.name.trim()
      const known = KNOWN[name]
      return { name, state: Array.isArray(a.state) ? a.state.map(String) : known?.state ?? [], note: typeof a.note === 'string' ? a.note : known?.note ?? null }
    })
  const hours = Number(data.seedHours)
  return {
    automations,
    ignoreIds: Array.isArray(data.ignoreIds) ? data.ignoreIds.map(String).filter(Boolean) : DEFAULT_ALERTAS.ignoreIds,
    seedHours: Number.isFinite(hours) && hours >= 0 ? hours : DEFAULT_ALERTAS.seedHours,
    stateDir: expandHome(typeof data.stateDir === 'string' ? data.stateDir : DEFAULT_ALERTAS.stateDir),
    notify: data.notify === false ? null : expandHome(typeof data.notify === 'string' ? data.notify : DEFAULT_ALERTAS.notify)
  }
}

export const isIgnored = (id, cfg) => cfg.ignoreIds.some((prefix) => String(id).startsWith(prefix))

// Cada nombre de la config contra las automatizaciones de esta compu: la elegida, o por qué no hay una.
export function resolveAlertas(all, cfg, choices = {}) {
  const items = []
  const ambiguous = []
  const missing = []
  for (const want of cfg.automations) {
    const same = all.filter((a) => String(a.name ?? '').trim() === want.name)
    const pool = same.filter((a) => !isIgnored(a.id, cfg))
    const chosen = pool.find((a) => a.id === choices[want.name]) ?? (pool.length === 1 ? pool[0] : null)
    if (chosen) items.push({ name: want.name, state: want.state, note: want.note, auto: chosen, remember: choices[want.name] !== chosen.id })
    else if (pool.length > 1) ambiguous.push({ name: want.name, candidates: pool.map(candidate) })
    else missing.push({ name: want.name, ignored: same.length })
  }
  return { items, ambiguous, missing }
}

// Las automatizaciones que comparten archivos de estado con esta (las dos del vigía): si una corre en esta compu, el
// estado está al día aunque la otra lleve días apagada.
export const siblingsOf = (item, items) => items.filter((o) => o !== item && o.state.some((f) => item.state.includes(f)))

const candidate = (a) => ({ id: a.id, enabled: !!a.enabled, createdAt: a.createdAt ?? null, lastRunAt: a.lastRunAt ?? null, rrule: a.rrule ?? null })

// Prendidas si todas lo están, apagadas si ninguna; con alguna de cada, mixto.
export function overall(items) {
  if (!items.length) return 'none'
  const on = items.filter((i) => i.auto.enabled).length
  return on === items.length ? 'on' : on === 0 ? 'off' : 'mixed'
}

// Qué tan viejo es lo que esta compu sabe: lo último entre la última corrida de la automatización acá y el último cambio
// de sus archivos de estado. Si pasa de `seedHours`, al prender se siembra. Sin archivos, el precheck siembra solo.
export function seedPlan(item, cfg, now = Date.now(), stat = statSync, siblings = []) {
  if (!item.state.length) return { seed: false, reason: item.note ? 'no-hace-falta' : 'sin-lista', files: [], note: item.note ?? null }
  const files = []
  let newest = 0
  for (const name of item.state) {
    try {
      const st = stat(join(cfg.stateDir, name))
      files.push(name)
      newest = Math.max(newest, st.mtimeMs)
    } catch {
      // no está: nada que sacar
    }
  }
  if (!files.length) return { seed: false, reason: 'sin-estado', files }
  const known = Math.max(newest, ...[item, ...siblings].map((i) => Number(i.auto.lastRunAt) || 0))
  const ageHours = Math.round(((now - known) / HOUR) * 10) / 10
  return { seed: now - known > cfg.seedHours * HOUR, reason: now - known > cfg.seedHours * HOUR ? 'viejo' : 'reciente', files, ageHours }
}

// Sembrar = sacar los archivos de estado a una carpeta aparte (por las dudas, como hace bin/de-turno); el precheck,
// sin ellos, marca como visto lo que hay y no avisa nada.
export function seed(files, cfg, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  const dir = join(cfg.stateDir, 'command-deck', `sembrado-${stamp}`)
  mkdirSync(dir, { recursive: true })
  for (const name of files) renameSync(join(cfg.stateDir, name), join(dir, name))
  return dir
}

export const agoText = (hours) => (hours < 1 ? 'menos de una hora' : `${hours} h`)

export function describePlan(plan, seedHours) {
  if (plan.reason === 'no-hace-falta') return plan.note
  if (plan.reason === 'sin-lista') return 'No sé qué estado usa: se prende sin sembrar.'
  if (plan.reason === 'sin-estado') return 'Sin estado en esta compu: el precheck siembra solo en su primera corrida.'
  if (plan.seed) return `Lo que sabe esta compu es de hace ${plan.ageHours} h (más de ${seedHours} h): siembro (${plan.files.join(', ')}) y no re-avisa lo viejo.`
  return `Lo que sabe esta compu es de hace ${agoText(plan.ageHours)}: no hace falta sembrar.`
}

export function readChoices(file) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    return data && typeof data === 'object' ? data[hostname()] ?? {} : {}
  } catch {
    return {}
  }
}

// Por compu (hostname) además de por caché: si alguien copia la caché a la otra compu, no hereda un id ajeno.
export function writeChoices(file, choices) {
  let data = {}
  try {
    data = JSON.parse(readFileSync(file, 'utf8')) ?? {}
  } catch {
    // primera vez
  }
  data[hostname()] = choices
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n')
}

// Aviso de escritorio con el formato de avisar-escritorio de Kevinito: título corto y una o dos líneas.
export function desktopNotify(script, title, body) {
  const [command, args] = script && existsSync(script) ? [script, [title, body]] : ['notify-send', ['-a', 'Command Deck', title, body]]
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 10_000 }, (error) => resolve(!error))
  })
}
