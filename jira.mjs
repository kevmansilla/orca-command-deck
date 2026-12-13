// Tus tickets de Jira: consulta de solo lectura, con caché, y la lógica para mostrarlos y avisar los nuevos.
// Lo de armar filas y detectar nuevos es puro, para que test.mjs lo pruebe con datos inventados.
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { flatten, isTerminal } from './pitwall.mjs'

const BRIEF_MAX = 220
// Un párrafo todo en negrita y corto es un rótulo de sección ("Ejemplo", "Límites"), no la descripción.
const LABEL_MAX = 80
const MIN_LINE = 4
const MAX_RESULTS = 100
const STALE_DAYS = 90
const DAY_MS = 86_400_000
const IN_PROGRESS = 'En curso'
const FIELDS = 'summary,status,description,updated'
export const JIRA_TIMEOUT_MS = 20_000
export const TRANSITION_ID_RE = /^\d{1,10}$/
const JIRA_REASON_MAX = 200
const PROJECT_RE = /^[A-Z][A-Z0-9_]{0,19}$/
const AGENT_RE = /^[a-z][a-z0-9-]{0,30}$/
const DEFAULT_PROMPT = 'Arrancamos {key}: {title}. Leé el ticket en Jira: {url}'
const SITE_RE = /^https:\/\/[a-z0-9.-]+(:\d+)?$/i
// Como en el harness: la traba está abierta mientras su línea ⛔ siga en el archivo.
const BLOCKER_RE = /^\s*(?:[-*]\s*)?⛔\s*\**\s*Decisi[oó]n de negocio\s*\**\s*:\s*\**\s*(.+?)\s*$/m
export const BLOCKER_FILES = ['roadmap.md', 'US.md']
const SLUG_MAX = 40
const REMEMBER_MAX = 5
// Los terminados no tienen fin: se traen solo los que cambiaron hace poco, y con tope.
export const DONE_DAYS = 30
export const DONE_MAX = 50
const DONE_CATEGORY = 'done'
// Sin la lista de estados de Jira, el terminado se reconoce por este nombre.
const DONE_FALLBACK = 'Done'
// Los estados fijos del harness (flujos/tickets.md §3.2).
export const HARNESS_STATES = ['nuevo', 'planificado', 'en-progreso', 'en-review', 'en-correccion', 'listo-para-probar', 'listo-para-deploy', 'desplegado', 'bloqueado', 'descartado']
// Qué estado del harness toma el ticket cuando se lo mueve en Jira desde el panel. «Cerrar» es pasarlo a Testing, y en el
// harness eso es `desplegado` (flujos/tickets.md §3.6). «Done» lo da por bueno una persona y «Bloqueados» pide anotar el
// porqué: no van por defecto. Se cambia con `jira.harnessStates` en policy.json.
export const DEFAULT_HARNESS_STATES = { 'In Progress': 'en-progreso', Testing: 'desplegado' }

const PRUEBA_US_RE = /^\*\*Prueba en producci[oó]n:\*\*\s*(.+(?:\n(?!\s*$|\*\*)[^\n]+)*)/m
const PRUEBA_ROADMAP_RE = /^\s*(?:[-*]\s*)?\u{1F6A7}\s*Bloqueado por:\s*prueba\b/mu
const PRUEBA_MAX = 160

// Desplegado no es probado (flujos/tickets.md §3.2): si el US.md tiene «Prueba en producción» y el roadmap todavía no
// tiene su 🚧, la línea a agregar; si no, null. El caso sale del US.md, en una frase.
export function pruebaLine(us, roadmap) {
  const m = PRUEBA_US_RE.exec(us ?? '')
  if (!m || PRUEBA_ROADMAP_RE.test(roadmap ?? '')) return null
  let caso = m[1].replace(/\s+/g, ' ').trim()
  if (caso.length > PRUEBA_MAX) caso = caso.slice(0, PRUEBA_MAX - 1).replace(/\s+\S*$/, '') + '…'
  return `\u{1F6A7} Bloqueado por: prueba — ${caso}`
}
// Las marcas que leen los scripts del harness en roadmap.md (⛔ ✅ 🚧 ↪): un nombre de estado no puede imitarlas.
const HARNESS_MARKS_RE = /[\u26D4\u2705\u{1F6A7}\u21AA]/gu

// La configuración de `jira` en policy.json, validada. Sin ella (o inválida), no hay pestaña Jira.
export function jiraConfig(raw, expand = (p) => p) {
  if (!raw || typeof raw !== 'object') return null
  const site = String(raw.site ?? '').replace(/\/+$/, '')
  const project = String(raw.project ?? '')
  if (!SITE_RE.test(site) || !PROJECT_RE.test(project) || typeof raw.credentials !== 'string') return null
  return {
    site,
    project,
    credentials: expand(raw.credentials),
    // La carpeta de tickets del harness: trabas de negocio y estado del desarrollo. Opcional.
    tickets: typeof raw.tickets === 'string' ? expand(raw.tickets) : null,
    // El primer mensaje del agente al arrancar un ticket: {key}, {title} y {url}.
    startPrompt: typeof raw.startPrompt === 'string' && raw.startPrompt.trim() ? raw.startPrompt : DEFAULT_PROMPT,
    agent: AGENT_RE.test(raw.agent ?? '') ? raw.agent : 'claude',
    // Estados que no se muestran (los Done nunca vienen).
    hideStatuses: names(raw.hideStatuses) ?? ['Testing'],
    // Estados que van en su propia sección, después de «En curso» y en este orden. Sin lista, los de categoría «new».
    sections: names(raw.sections),
    // Estado de Jira → estado del harness al moverlo desde el panel ({} para no tocar el estado del harness).
    harnessStates: statesFrom(raw.harnessStates) ?? DEFAULT_HARNESS_STATES,
    // Lo que no se actualiza hace más de esto va al final de su sección, plegado.
    staleDays: Number.isFinite(raw.staleDays) && raw.staleDays > 0 ? raw.staleDays : STALE_DAYS
  }
}

// Un mapa { "estado de Jira": "estado del harness" }, solo con estados del harness válidos. null si no es un objeto.
function statesFrom(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  return Object.fromEntries(Object.entries(v).filter(([k, x]) => k.trim() && HARNESS_STATES.includes(x)).map(([k, x]) => [k.trim(), x]))
}

// El estado del harness que corresponde a un estado de Jira, sin distinguir mayúsculas. null si no hay.
export function harnessStateFor(map, status) {
  const hit = Object.entries(map ?? {}).find(([k]) => k.toLowerCase() === String(status ?? '').toLowerCase())
  return hit ? hit[1] : null
}

const US_BULLET_RE = /^(- \*\*Estado:\*\*\s*`?)([a-z][a-z-]*[a-z])/m
const US_INLINE_RE = /(\*\*Estado:\*\*\s*`?)([a-z][a-z-]*[a-z])/

// US.md con el estado cambiado: la viñeta «- **Estado:** x» o, si no hay, el campo en línea. Solo si el valor que tiene es
// un estado fijo (no pisa un texto libre). null si no tiene el campo o ya estaba en ese estado.
export function withUsState(text, state) {
  for (const re of [US_BULLET_RE, US_INLINE_RE]) {
    const m = re.exec(text ?? '')
    if (!m) continue
    if (!HARNESS_STATES.includes(m[2]) || m[2] === state) return null
    return text.slice(0, m.index) + m[1] + state + text.slice(m.index + m[0].length)
  }
  return null
}

// INDEX.md con el estado de la fila del ticket cambiado (el primer estado fijo entre comillas invertidas de la fila).
// null si no está la fila, no tiene estado o ya estaba en ese.
export function withIndexState(text, key, state) {
  const lines = String(text ?? '').split('\n')
  const i = lines.findIndex((l) => l.startsWith(`| ${key} |`))
  if (i < 0) return null
  const m = [...lines[i].matchAll(/`([a-z-]+)`/g)].find((x) => HARNESS_STATES.includes(x[1]))
  if (!m || m[1] === state) return null
  lines[i] = lines[i].slice(0, m.index) + '`' + state + '`' + lines[i].slice(m.index + m[0].length)
  return lines.join('\n')
}

const names = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : null)
export const sameName = (list, name) => list.some((x) => x.toLowerCase() === String(name ?? '').toLowerCase())

// Saca los tickets en un estado oculto.
export const visibleRows = (rows, hide) => rows.filter((r) => !sameName(hide, r.status))

// Las secciones del panel: «En curso» (lo que no está en una sección propia, o tiene workspace en Orca) y una por
// estado de `order`, en ese orden. Al final, una por estado de `tail` (los que se ocultan por defecto, como Testing y
// Done, cuando los prendés): esos van en la suya aunque tengan workspace. Dentro, lo más reciente primero, y lo viejo aparte.
export function jiraSections(rows, { order = null, tail = [], staleDays = STALE_DAYS, now = Date.now() } = {}) {
  const own = (order ?? [...new Set(rows.filter((r) => r.category === 'new').map((r) => r.status))]).filter((n) => !sameName(tail, n))
  const byId = new Map([[IN_PROGRESS, []], ...[...own, ...tail].map((n) => [n.toLowerCase(), []])])
  for (const r of rows) {
    const id = sameName(tail, r.status) || (!r.sessions.length && sameName(own, r.status)) ? String(r.status).toLowerCase() : IN_PROGRESS
    byId.get(id).push(r)
  }
  const limit = now - staleDays * DAY_MS
  return [IN_PROGRESS, ...own, ...tail].flatMap((title) => {
    const list = byId.get(title === IN_PROGRESS ? title : title.toLowerCase()).sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0))
    if (!list.length) return []
    const old = (r) => !r.sessions.length && r.updated != null && r.updated < limit
    return [{ id: title, title, keys: list.filter((r) => !old(r)).map((r) => r.key), staleKeys: list.filter(old).map((r) => r.key) }]
  })
}

// Un .env simple: CLAVE=valor, con comillas o `export` opcionales.
export function parseEnv(text) {
  const env = {}
  for (const line of String(text).split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/i.exec(line)
    if (m) env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2')
  }
  return env
}

function inlineText(node) {
  if (!node) return ''
  if (node.type === 'text') return node.text ?? ''
  if (node.type === 'hardBreak') return ' '
  if (node.type === 'mention' || node.type === 'emoji' || node.type === 'status' || node.type === 'date') return node.attrs?.text ?? node.attrs?.shortName ?? ''
  if (node.type === 'inlineCard') return node.attrs?.url ?? ''
  return (node.content ?? []).map(inlineText).join('')
}

const allBold = (node) => (node.content ?? []).filter((c) => c.type === 'text' && c.text?.trim()).every((c) => c.marks?.some((m) => m.type === 'strong'))

// Las líneas de texto de un documento ADF, en orden, marcando cuáles son rótulos.
export function adfLines(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (node.type === 'codeBlock' || node.type === 'mediaSingle' || node.type === 'media') return out
  if (node.type === 'paragraph' || node.type === 'heading') {
    const text = inlineText(node).replace(/\s+/g, ' ').trim()
    if (text) out.push({ text, label: node.type === 'heading' || (allBold(node) && text.length <= LABEL_MAX) })
    return out
  }
  for (const child of node.content ?? []) adfLines(child, out)
  return out
}

// Qué hay que hacer, en pocas palabras: las primeras líneas útiles de la descripción, en texto plano y recortadas.
export function briefOf(description, max = BRIEF_MAX) {
  const lines = typeof description === 'string'
    ? description.split('\n').map((t) => ({ text: t.trim(), label: false }))
    : adfLines(description)
  const parts = []
  let size = 0
  for (const line of lines) {
    if (line.label || line.text.length < MIN_LINE) continue
    parts.push(line.text)
    size += line.text.length
    if (size >= max) break
  }
  return flatten(parts.join(' '), max)
}

const keyRe = (key) => new RegExp(`(?:^|[^A-Z0-9])${key}(?![0-9])`, 'i')

const CHAT_PREFIX = 'orca_session_id:'

// Dónde está el ticket en Orca: primero los workspaces donde lo arrancaste desde el panel (`remembered`, lo más nuevo
// primero), después los que llevan la clave en la rama o el nombre. Por cada uno, cuántos chats nativos y cuántas
// terminales de agente tiene abiertos (`open`: sesiones que Orca lista como abiertas).
export function sessionsOf(key, worktrees, open = new Set(), remembered = []) {
  const re = keyRe(key)
  const live = worktrees.filter((w) => !w.isArchived && !w.bot)
  const byId = new Map(live.map((w) => [w.worktreeId, w]))
  const named = live.filter((w) => re.test(String(w.branch ?? '').replace(/^refs\/heads\//, '')) || re.test(String(w.displayName ?? '')))
  const ids = [...new Set([...remembered.map((r) => r.worktreeId), ...named.map((w) => w.worktreeId)])].filter((id) => byId.has(id))
  return ids.map((id) => {
    const w = byId.get(id)
    const agents = w.agents ?? []
    const chats = agents.filter((a) => String(a.address ?? '').startsWith(CHAT_PREFIX) && open.has(a.orcaSessionId))
    const terminals = agents.filter((a) => isTerminal(a.address))
    return {
      worktreeId: id,
      path: w.path ?? null,
      name: w.displayName || String(w.branch ?? '').replace(/^refs\/heads\//, '') || key,
      remembered: remembered.some((r) => r.worktreeId === id),
      chats: chats.length,
      terminals: terminals.length,
      agentWorking: chats.concat(terminals).some((a) => a.state === 'working' && !a.interrupted)
    }
  })
}

// Recuerda dónde arrancaste un ticket: el más nuevo primero, sin repetir el workspace, con tope.
export function rememberStart(map, key, entry, max = REMEMBER_MAX) {
  const list = (Array.isArray(map?.[key]) ? map[key] : []).filter((e) => e.worktreeId !== entry.worktreeId)
  return { ...(map ?? {}), [key]: [entry, ...list].slice(0, max) }
}

// La traba de negocio abierta en un archivo del ticket, o null.
export function blockerIn(text) {
  const m = BLOCKER_RE.exec(text ?? '')
  return m ? flatten(m[1].replace(/\*\*/g, ''), BRIEF_MAX) : null
}

// Los repos donde ya está pusheada una rama del ticket (`origin/ABC-1-algo`), según el último fetch.
export function pushedIn(key, remotes) {
  const re = new RegExp(`^${key}(?:-|$)`, 'i')
  return remotes.filter((r) => r.branches.some((b) => re.test(b))).map((r) => r.repo)
}

// "Arreglar el envío de mails" → "arreglar-el-envio-de-mails", corto y apto para una rama.
export function slugOf(title, max = SLUG_MAX) {
  const words = String(title ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  let slug = ''
  for (const w of words) {
    const next = slug ? `${slug}-${w}` : w
    if (next.length > max) break
    slug = next
  }
  return slug || (words[0] ?? '').slice(0, max)
}

export const branchFor = (key, title) => [key, slugOf(title)].filter(Boolean).join('-')

export const fillPrompt = (template, values) => String(template).replace(/\{(key|title|url)\}/g, (_, k) => values[k] ?? '')

// Las filas que ve el panel: con sesión en Orca primero, después lo más reciente.
// `extra(key)` suma lo que sale del disco: la traba de negocio, el estado del harness y dónde está pusheada.
export function jiraRows(issues, { site, worktrees = [], open = new Set(), remembered = {}, extra = () => ({}) }) {
  const rows = issues.map((it) => {
    const f = it.fields ?? {}
    const sessions = sessionsOf(it.key, worktrees, open, remembered[it.key] ?? [])
    return {
      key: it.key,
      title: f.summary ?? it.key,
      status: f.status?.name ?? null,
      category: f.status?.statusCategory?.key ?? null,
      updated: f.updated ? Date.parse(f.updated) || null : null,
      brief: briefOf(f.description),
      url: `${site}/browse/${it.key}`,
      sessions,
      blocker: null,
      harness: null,
      pushed: [],
      ...extra(it.key)
    }
  })
  return rows.sort((a, b) => (b.sessions.length > 0) - (a.sessions.length > 0) || (b.updated ?? 0) - (a.updated ?? 0))
}

// Dónde arrancar un ticket: los workspaces git que Orca tiene abiertos, agrupados por proyecto en el orden de la barra
// lateral (`repos` es la lista del Source Control, con sus worktrees). `agents` cuenta las sesiones abiertas.
export function jiraTargets(worktrees, repos, open = new Set()) {
  const byPath = new Map(repos.map((r) => [r.path, r]))
  const projects = new Map()
  for (const w of worktrees) {
    if (w.isArchived || w.bot || w.workspaceKind !== 'git') continue
    const item = byPath.get(String(w.path ?? '').replace(/\/+$/, ''))
    const root = item && repos.find((r) => r.key === (item.worktreeOf ?? item.key))
    if (!root) continue
    if (!projects.has(root.key)) projects.set(root.key, { repo: root.key, project: w.repo || root.name, group: root.group ?? '', workspaces: [] })
    const branch = String(w.branch ?? '').replace(/^refs\/heads\//, '') || null
    projects.get(root.key).workspaces.push({
      worktreeId: w.worktreeId,
      name: w.displayName || branch || root.name,
      branch,
      agents: (w.agents ?? []).filter((a) => isTerminal(a.address) || open.has(a.orcaSessionId)).length
    })
  }
  return repos.filter((r) => projects.has(r.key)).map((r) => projects.get(r.key))
}

// Los tickets que aparecieron desde la vuelta anterior. `known` es { clave: cuándo se vio por primera vez }; en la
// primera vuelta (null) se toma nota sin avisar. Un ticket que deja de estar asignado sale de la lista, así que si
// te lo vuelven a asignar avisa de nuevo.
export function jiraNews(known, keys, now) {
  const next = {}
  const fresh = []
  for (const key of keys) {
    if (known && !(key in known)) {
      next[key] = now
      fresh.push(key)
    } else {
      next[key] = known?.[key] ?? 0
    }
  }
  return { known: next, fresh }
}

// El encabezado de autenticación, del archivo de credenciales. El token no sale de acá: ni en la URL ni en un error.
function jiraAuth(config) {
  let env
  try {
    env = parseEnv(readFileSync(config.credentials, 'utf8'))
  } catch {
    throw new Error('No pude leer el archivo de credenciales de Jira.')
  }
  if (!env.JIRA_EMAIL || !env.JIRA_TOKEN) throw new Error('Al archivo de credenciales le faltan JIRA_EMAIL o JIRA_TOKEN.')
  return `Basic ${Buffer.from(`${env.JIRA_EMAIL}:${env.JIRA_TOKEN}`).toString('base64')}`
}

// Lo que Jira explica cuando rechaza un pedido ({ errorMessages, errors }), corto. Es texto de Jira: no lleva el token.
function jiraReason(data) {
  const parts = [...(Array.isArray(data?.errorMessages) ? data.errorMessages : []), ...Object.values(data?.errors ?? {})]
  return flatten(parts.filter((x) => typeof x === 'string' && x.trim()).join(' '), JIRA_REASON_MAX)
}

// Un pedido a la API de Jira con las credenciales de la pestaña. Devuelve el JSON (o null si no hay cuerpo).
async function jiraCall(config, path, fetchImpl, { method = 'GET', body } = {}) {
  const headers = { Authorization: jiraAuth(config), Accept: 'application/json' }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  let r
  try {
    r = await fetchImpl(`${config.site}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(JIRA_TIMEOUT_MS) })
  } catch (e) {
    throw new Error(e?.name === 'TimeoutError' ? 'Jira no respondió a tiempo.' : 'No pude conectarme con Jira.')
  }
  const text = await r.text().catch(() => '')
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    // Jira respondió algo que no es JSON (una página de error): queda el código.
  }
  if (!r.ok) {
    const reason = jiraReason(data)
    throw new Error(r.status === 401 || r.status === 403 ? `Jira rechazó las credenciales (${r.status}).` : `Jira respondió ${r.status}${reason ? `: ${reason}` : '.'}`)
  }
  return data
}

// GET de solo lectura a la búsqueda de Jira: tus tickets abiertos o, con `done`, los terminados de los últimos días.
export async function fetchMyIssues(config, fetchImpl = fetch, { done = false } = {}) {
  const jql = done
    ? `project = ${config.project} AND assignee = currentUser() AND statusCategory = Done AND updated >= -${DONE_DAYS}d ORDER BY updated DESC`
    : `project = ${config.project} AND assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC`
  const data = await jiraCall(config, `/rest/api/3/search/jql?${new URLSearchParams({ jql, fields: FIELDS, maxResults: String(done ? DONE_MAX : MAX_RESULTS) })}`, fetchImpl)
  return Array.isArray(data?.issues) ? data.issues.filter((it) => typeof it?.key === 'string') : []
}

// Las transiciones que Jira permite ahora para un ticket, tal como las devuelve: id, nombre y estado al que lleva.
export function transitionsOf(data) {
  return (Array.isArray(data?.transitions) ? data.transitions : [])
    .filter((t) => TRANSITION_ID_RE.test(String(t?.id ?? '')) && t.isAvailable !== false && typeof t.name === 'string')
    .map((t) => ({ id: String(t.id), name: t.name, to: t.to?.name ?? t.name, category: t.to?.statusCategory?.key ?? null }))
}

export async function fetchTransitions(config, key, fetchImpl = fetch) {
  return transitionsOf(await jiraCall(config, `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, fetchImpl))
}

// Cambia el estado del ticket. Escribe en Jira: solo se llama con un id que Jira acaba de ofrecer para ese ticket.
export async function applyTransition(config, key, id, fetchImpl = fetch) {
  await jiraCall(config, `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, fetchImpl, { method: 'POST', body: { transition: { id } } })
}

// Los estados del proyecto, como los devuelve Jira (uno por nombre, en su orden), con su categoría.
export function projectStatuses(data) {
  const seen = new Map()
  for (const type of Array.isArray(data) ? data : []) {
    for (const st of Array.isArray(type?.statuses) ? type.statuses : []) {
      if (typeof st?.name === 'string' && st.name.trim() && !seen.has(st.name.toLowerCase())) seen.set(st.name.toLowerCase(), { name: st.name, category: st.statusCategory?.key ?? null })
    }
  }
  return [...seen.values()]
}

export async function fetchProjectStatuses(config, fetchImpl = fetch) {
  return projectStatuses(await jiraCall(config, `/rest/api/3/project/${encodeURIComponent(config.project)}/statuses`, fetchImpl))
}

// Los estados terminados: los de categoría done de Jira o, sin la lista, «Done».
export function doneStatuses(statuses) {
  const names = statuses.filter((s) => s.category === DONE_CATEGORY).map((s) => s.name)
  return names.length ? names : [DONE_FALLBACK]
}

// Lo que se oculta si no elegiste otra cosa: lo de `hideStatuses` (Testing) y los terminados.
export const defaultHidden = (hideStatuses, statuses) => [...new Set([...hideStatuses, ...doneStatuses(statuses)])]

// La selección que manda el panel: una lista de nombres, o nada (y vale la de por defecto).
export function hiddenFrom(raw) {
  if (raw == null) return null
  try {
    return names(JSON.parse(raw))
  } catch {
    return null
  }
}

const twoDigits = (n) => String(n).padStart(2, '0')
const statusText = (name) => String(name ?? '?').replace(HARNESS_MARKS_RE, '').replace(/\s+/g, ' ').trim() || '?'

// El rastro de un cambio de estado en el roadmap.md del ticket, con la hora local.
export function trailLine(from, to, date = new Date()) {
  const day = `${date.getFullYear()}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())}`
  return `- ${day} ${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())} Jira: ${statusText(from)} → ${statusText(to)} (desde Command Deck)`
}

// Agrega la línea al final del roadmap.md de la carpeta. Si no hay roadmap.md, no crea nada (devuelve false).
// Toca solo ese archivo: el estado del harness (US.md, INDEX.md) lo cambia writeHarnessState en server.mjs.
export function appendTrail(folder, line) {
  const file = join(folder, 'roadmap.md')
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (e) {
    if (e.code === 'ENOENT') return false
    throw e
  }
  appendFileSync(file, `${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`)
  return true
}
