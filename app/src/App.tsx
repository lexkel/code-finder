import { useState, useMemo, useRef, useEffect } from 'react'
import { MBS_ITEMS } from './data/items'
import type { MbsItem } from './data/items'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

// ── Module-level lookup (O(1) cross-reference resolution) ─────────────────────
const ITEM_LOOKUP = new Map(MBS_ITEMS.map(i => [i.itemNum, i]))

// ── Group display labels ───────────────────────────────────────────────────────
const GROUP_LABEL: Record<string, string> = {
  D1:  'D1 – Diagnostics Procedures',
  T4:  'T4 – Obstetrics',
  I1:  'I1 – Ultrasound',
  T8:  'T8 – Gynaecological',
  M13: 'M13 – Midwife',
  M19: 'M19 – Midwife Telehealth',
}

// ── Category filter (replaces separate stage + group filters) ──────────────────
type Category =
  | 'all'
  | 'antenatal'
  | 'planning'
  | 'delivery'
  | 'postnatal'
  | 'pregnancy_loss'
  | 'ultrasound'
  | 'gynaecological'
  | 'midwife'

const CATEGORIES: { value: Category; label: string }[] = [
  { value: 'all',            label: 'All Procedures' },
  { value: 'antenatal',      label: 'Antenatal Care' },
  { value: 'planning',       label: 'Planning & Management' },
  { value: 'delivery',       label: 'Delivery & Labour' },
  { value: 'postnatal',      label: 'Postnatal Care' },
  { value: 'pregnancy_loss', label: 'Pregnancy Loss' },
  { value: 'ultrasound',     label: 'Ultrasound & Imaging' },
  { value: 'gynaecological', label: 'Gynaecological' },
  { value: 'midwife',        label: 'Midwife Services' },
]

function matchesSingleCategory(item: MbsItem, category: Category): boolean {
  if (category === 'antenatal')
    return ['antenatal', 'antenatal_intervention', 'initial_booking'].includes(item.journeyStage)
  if (category === 'planning')      return item.journeyStage === 'planning_management'
  if (category === 'delivery')      return item.journeyStage === 'delivery'
  if (category === 'postnatal')     return item.journeyStage === 'postnatal'
  if (category === 'pregnancy_loss') return item.journeyStage === 'pregnancy_loss'
  if (category === 'ultrasound')    return item.mbsGroup === 'I1'
  if (category === 'gynaecological')
    return item.mbsGroup === 'T8' || item.journeyStage === 'gynaecological'
  if (category === 'midwife')
    return item.mbsGroup === 'M13' || item.mbsGroup === 'M19'
  return true
}

function matchesCategories(item: MbsItem, categories: Set<Category>): boolean {
  if (categories.size === 0) return true
  return [...categories].some(cat => matchesSingleCategory(item, cat))
}

type SortKey = 'code' | 'fee-desc'

// ── Search tag builder (for full-text search across badges and metadata) ───────
function buildSearchTags(item: MbsItem): string {
  const PROVIDER_LABEL: Record<string, string> = {
    specialist_only:          'specialist only',
    obstetrician_or_gp:       'obstetrician or gp',
    midwife:                  'midwife',
    any_practitioner:         'any practitioner',
    any_medical_practitioner: 'any doctor',
  }
  return [
    item.itemNum,
    item.description.toLowerCase(),
    GROUP_LABEL[item.mbsGroup]?.toLowerCase() ?? item.mbsGroup.toLowerCase(),
    item.providerTypes.map(pt => PROVIDER_LABEL[pt] ?? '').join(' '),
    item.timingNote?.toLowerCase() ?? '',
    item.isReferred === true  ? 'referred referral'  : '',
    item.isReferred === false ? 'non-referred'        : '',
    item.isCaesarean      ? 'caesarean'   : '',
    item.isMultiples      ? 'multiples'   : '',
    item.isComplex        ? 'complex'     : '',
    item.requiresHospital ? 'hospital'    : '',
    item.isTelehealth     ? 'telehealth'  : '',
  ].join(' ')
}

function applyFiltersAndSort(
  items: MbsItem[],
  search: string,
  categories: Set<Category>,
  multiplesOnly: boolean,
  complexOnly: boolean,
  caesareanOnly: boolean,
  referredOnly: boolean,
  telehealthOnly: boolean,
  inPersonOnly: boolean,
  sort: SortKey,
): MbsItem[] {
  const q = search.trim().toLowerCase()
  const filtered = items.filter(item => {
    if (q && !buildSearchTags(item).includes(q)) return false
    if (!matchesCategories(item, categories)) return false
    if (multiplesOnly  && !item.isMultiples)         return false
    if (complexOnly    && !item.isComplex)            return false
    if (caesareanOnly  && !item.isCaesarean)          return false
    if (referredOnly   && item.isReferred !== true)   return false
    if (telehealthOnly && !item.isTelehealth)         return false
    if (inPersonOnly   &&  item.isTelehealth)         return false
    return true
  })
  return [...filtered].sort((a, b) =>
    sort === 'fee-desc'
      ? b.scheduleFee - a.scheduleFee
      : a.itemNum.localeCompare(b.itemNum)
  )
}

// ── Formatting ─────────────────────────────────────────────────────────────────
const fmt = (n: number) =>
  n.toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

// ── ExternalCodeLink ──────────────────────────────────────────────────────────
function ExternalCodeLink({ code, chip = false }: { code: string; chip?: boolean }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])

  return (
    <span ref={ref} className="relative inline-block">
      <button
        onClick={e => { e.stopPropagation(); setOpen(o => !o) }}
        className={chip
          ? 'font-mono text-xs px-2 py-0.5 rounded border border-amber-200 text-amber-600 hover:bg-amber-50'
          : 'font-mono text-amber-600 underline decoration-dotted hover:text-amber-700'}
      >
        {code}
      </button>
      {open && (
        <span className="absolute bottom-full left-0 mb-2 z-50 w-56 bg-white border border-gray-200 rounded-lg shadow-lg p-3 block text-left">
          <button
            onClick={() => setOpen(false)}
            className="absolute top-1.5 right-2 text-gray-400 hover:text-gray-600 text-sm"
          >×</button>
          <p className="text-xs text-gray-600 mb-2 pr-4">
            Item <span className="font-mono font-semibold">{code}</span> is not captured in this tool.
          </p>
          <a
            href={`https://www9.health.gov.au/mbs/fullDisplay.cfm?type=item&q=${code}`}
            target="_blank"
            rel="noopener noreferrer"
            onClick={e => e.stopPropagation()}
            className="text-xs text-blue-600 hover:text-blue-800 underline"
          >
            View on MBS Online →
          </a>
        </span>
      )}
    </span>
  )
}

// ── LinkedText ────────────────────────────────────────────────────────────────
function LinkedText({ text, onPin }: { text: string; onPin: (num: string) => void }) {
  const parts = text.split(/\b(\d{5,6})\b/)
  return (
    <>
      {parts.map((part, i) =>
        ITEM_LOOKUP.has(part) ? (
          <button
            key={i}
            onClick={e => { e.stopPropagation(); onPin(part) }}
            className="font-mono text-blue-600 underline decoration-dotted hover:text-blue-800"
          >
            {part}
          </button>
        ) : /^\d{5,6}$/.test(part) ? (
          <ExternalCodeLink key={i} code={part} />
        ) : (
          <span key={i}>{part}</span>
        )
      )}
    </>
  )
}

// ── Description formatter (sequential-tracking (a)(b)/(i)(ii) parser) ─────────
const ALPHA_SEQ = 'abcdefghijklmnopqrstuvwxyz'
interface DescSubItem { label: string; content: string }
interface DescItem    { label: string; intro: string; subItems: DescSubItem[] }

function parseDescription(text: string): { preamble: string; items: DescItem[] } {
  const markerRe = /\(([a-z]+)\)/g
  const all: { index: number; end: number; label: string }[] = []
  let m: RegExpExecArray | null
  while ((m = markerRe.exec(text)) !== null)
    all.push({ index: m.index, end: m.index + m[0].length, label: m[1] })
  if (all.length === 0) return { preamble: text, items: [] }

  let nextL1Idx = 0
  const classified = all.map(mk => {
    if (nextL1Idx < ALPHA_SEQ.length && mk.label === ALPHA_SEQ[nextL1Idx]) {
      nextL1Idx++
      return { ...mk, level: 1 as const }
    }
    return { ...mk, level: 2 as const }
  })

  const l1 = classified.filter(mk => mk.level === 1)
  if (l1.length === 0) return { preamble: text, items: [] }

  const preamble = text.slice(0, l1[0].index).trimEnd()
  const items: DescItem[] = l1.map((marker, idx) => {
    const regionEnd    = idx < l1.length - 1 ? l1[idx + 1].index : text.length
    const subsInRegion = classified.filter(
      mk => mk.level === 2 && mk.index >= marker.end && mk.index < regionEnd
    )
    if (subsInRegion.length === 0)
      return { label: marker.label, intro: text.slice(marker.end, regionEnd).trimStart(), subItems: [] }

    const intro    = text.slice(marker.end, subsInRegion[0].index).trimEnd().trimStart()
    const subItems = subsInRegion.map((sub, si) => ({
      label:   sub.label,
      content: text.slice(sub.end, si < subsInRegion.length - 1 ? subsInRegion[si + 1].index : regionEnd).trim(),
    }))
    return { label: marker.label, intro, subItems }
  })

  return { preamble, items }
}

function FormattedDescription({ text, onPin }: { text: string; onPin: (num: string) => void }) {
  const { preamble, items } = parseDescription(text)
  if (items.length === 0) return <LinkedText text={preamble} onPin={onPin} />
  return (
    <>
      {preamble && <LinkedText text={preamble} onPin={onPin} />}
      <ol className="mt-2 space-y-1.5 list-none">
        {items.map(item => (
          <li key={item.label} className="flex gap-3">
            <span className="shrink-0 text-gray-400 pt-px">({item.label})</span>
            <div>
              <LinkedText text={item.intro} onPin={onPin} />
              {item.subItems.length > 0 && (
                <ol className="mt-1 space-y-1 list-none">
                  {item.subItems.map(sub => (
                    <li key={sub.label} className="flex gap-3 ml-2">
                      <span className="shrink-0 text-gray-400 pt-px">({sub.label})</span>
                      <LinkedText text={sub.content} onPin={onPin} />
                    </li>
                  ))}
                </ol>
              )}
            </div>
          </li>
        ))}
      </ol>
    </>
  )
}

// ── Provider badge config (all same colour — same provider group) ─────────────
const PROVIDER_BADGE: Record<string, { label: string; colour: string }> = {
  specialist_only:          { label: 'Specialist only',    colour: 'bg-slate-100 border border-slate-300 text-slate-700' },
  obstetrician_or_gp:       { label: 'Obstetrician or GP', colour: 'bg-slate-100 border border-slate-300 text-slate-700' },
  midwife:                  { label: 'Midwife',            colour: 'bg-slate-100 border border-slate-300 text-slate-700' },
  any_practitioner:         { label: 'Any practitioner',   colour: 'bg-slate-100 border border-slate-300 text-slate-700' },
  any_medical_practitioner: { label: 'Any doctor',         colour: 'bg-slate-100 border border-slate-300 text-slate-700' },
}

// ── Inline badge pill ──────────────────────────────────────────────────────────
function Pill({ label, colour }: { label: string; colour: string }) {
  return (
    <span className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium shadow-sm ${colour}`}>
      {label}
    </span>
  )
}

// ── Result card ────────────────────────────────────────────────────────────────
function ResultCard({ item, onPin, defaultExpanded = false }: {
  item: MbsItem
  onPin: (num: string) => void
  defaultExpanded?: boolean
}) {
  const [expanded, setExpanded] = useState(defaultExpanded)

  const shortDesc = item.description.length > 120
    ? item.description.slice(0, 120).trimEnd() + '…'
    : item.description

  const refs = [...new Set(item.description.match(/\b\d{5,6}\b/g) ?? [])]

  const pills: { label: string; colour: string }[] = [
    ...item.providerTypes.map(pt => PROVIDER_BADGE[pt]).filter(Boolean),
    item.timingNote       && { label: item.timingNote,  colour: 'bg-indigo-50 border border-indigo-200 text-indigo-700' },
    item.isCaesarean      && { label: 'Caesarean',       colour: 'bg-purple-50 border border-purple-200 text-purple-700' },
    item.isMultiples      && { label: 'Multiple gestation', colour: 'bg-yellow-50 border border-yellow-200 text-yellow-700' },
    item.isComplex        && { label: 'Complex',          colour: 'bg-red-50 border border-red-200 text-red-700' },
    item.requiresHospital && { label: 'Hospital',         colour: 'bg-orange-50 border border-orange-200 text-orange-700' },
    item.isTelehealth     && { label: 'Telehealth',       colour: 'bg-cyan-50 border border-cyan-200 text-cyan-700' },
    item.isReferred === true  && { label: 'Referral required', colour: 'bg-emerald-50 border border-emerald-200 text-emerald-700' },
    item.isReferred === false && { label: 'Non-referred',      colour: 'bg-rose-50 border border-rose-200 text-rose-600' },
  ].filter(Boolean) as { label: string; colour: string }[]

  // Title text: first sentence or clause of description (up to 80 chars)
  const titleText = (() => {
    const stripped = item.description.replace(/\(Anaes\.\)|^\s*\(H\)\s*/g, '').trim()
    const colon = stripped.indexOf(':')
    const comma = stripped.indexOf(',')
    const cut = colon > 0 && colon < 80 ? colon : comma > 0 && comma < 80 ? comma : 80
    return stripped.slice(0, cut).trim()
  })()

  return (
    <div
      className={`bg-white border border-gray-200 rounded-xl shadow-sm transition-all overflow-hidden relative group ${
        expanded ? 'shadow' : 'hover:shadow hover:border-gray-300'
      }`}
      onClick={() => !expanded && setExpanded(true)}
    >
      {/* Left accent bar */}
      <div className={`absolute left-0 top-0 bottom-0 w-1 transition-colors ${
        expanded ? 'bg-gray-900' : 'bg-gray-200 group-hover:bg-gray-400'
      }`} />

      {/* ── Card header ─────────────────────────────────────── */}
      <div
        className={`pl-7 pr-6 md:pr-8 pt-12 pb-5 flex items-start justify-between cursor-pointer ${
          expanded ? 'border-b border-gray-100' : ''
        }`}
        onClick={e => { if (expanded) { e.stopPropagation(); setExpanded(false) } }}
      >
        <div className="space-y-2 pr-6 flex-1 min-w-0">
          <div className="flex flex-wrap items-center gap-3">
            <h3 className="text-2xl md:text-3xl font-semibold tracking-tight text-gray-900">
              {item.itemNum}
            </h3>
            <span className="inline-flex items-center px-2.5 py-1 rounded-md text-sm font-medium bg-gray-100 text-gray-700">
              {GROUP_LABEL[item.mbsGroup] ?? item.mbsGroup}
            </span>
            {item.isMultiples && (
              <span className="inline-flex items-center px-2.5 py-1 rounded-md text-sm font-medium border border-gray-200 text-gray-600">
                Multiples
              </span>
            )}

          </div>
          <p className={`text-base md:text-lg leading-snug max-w-2xl ${
            expanded ? 'text-gray-800 font-medium' : 'text-gray-600 line-clamp-2'
          }`}>
            {expanded ? titleText : shortDesc}
          </p>
          {!expanded && pills.length > 0 && (
            <div className="flex flex-wrap gap-2 pt-1">
              {pills.map(p => (
                <span
                  key={p.label}
                  className={`inline-flex items-center px-2.5 py-1 rounded-md text-xs font-medium border ${p.colour}`}
                >
                  {p.label}
                </span>
              ))}
            </div>
          )}
        </div>
        <div className="text-right shrink-0">
          <div className="text-2xl font-semibold tracking-tight text-gray-900">
            ${fmt(item.scheduleFee)}
          </div>
          <div className="text-sm text-gray-500 mt-0.5">Schedule Fee</div>
          {item.frequencyPerPregnancy != null && (
            <div className="text-xs font-semibold text-red-600 mt-2 whitespace-nowrap">
              max {item.frequencyPerPregnancy}× per pregnancy
            </div>
          )}
        </div>
      </div>

      {/* ── Expanded body ────────────────────────────────────── */}
      {expanded && (
        <div className="pl-7 pr-6 md:pr-8 py-7 space-y-7 bg-gray-50/30">

          {/* Attribute pills */}
          {pills.length > 0 && (
            <div className="flex flex-wrap gap-3">
              {pills.map(p => <Pill key={p.label} label={p.label} colour={p.colour} />)}
            </div>
          )}

          {/* Full description */}
          <div className="text-base text-gray-700 leading-relaxed">
            <FormattedDescription text={item.description} onPin={onPin} />
          </div>

          {/* Fee grid */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            {item.benefit75 != null && (
              <div className="bg-white rounded-lg p-4 border border-gray-200 shadow-sm">
                <span className="text-sm font-medium text-gray-500 block mb-1">75% Benefit</span>
                <span className="text-lg font-semibold text-gray-900">${fmt(item.benefit75)}</span>
              </div>
            )}
            {item.benefit85 != null && (
              <div className="bg-white rounded-lg p-4 border border-gray-200 shadow-sm">
                <span className="text-sm font-medium text-gray-500 block mb-1">85% Benefit</span>
                <span className="text-lg font-semibold text-gray-900">${fmt(item.benefit85)}</span>
              </div>
            )}
            {item.emnFixedCap != null ? (
              <div className="bg-white rounded-lg p-4 border border-gray-200 shadow-sm">
                <span className="text-sm font-medium text-gray-500 block mb-1">EMSN Cap</span>
                <span className="text-lg font-semibold text-gray-900">${fmt(item.emnFixedCap)}</span>
              </div>
            ) : (
              <div className="bg-white rounded-lg p-4 border border-gray-200 shadow-sm">
                <span className="text-sm font-medium text-gray-500 block mb-1">EMSN Cap</span>
                <span className="text-lg font-semibold text-gray-500">—</span>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── Card footer: linked codes + MBS Online ─────────── */}
      {expanded && (
        <div className="bg-white pl-7 pr-6 md:pr-8 py-4 border-t border-gray-100 flex items-center justify-between gap-3 flex-wrap">
          {refs.length > 0 ? (
            <div className="flex items-center gap-3 flex-wrap">
              <span className="text-sm font-medium text-gray-500">Linked:</span>
              <div className="flex gap-2 flex-wrap">
                {refs.map(num =>
                  ITEM_LOOKUP.has(num) ? (
                    <button
                      key={num}
                      onClick={e => { e.stopPropagation(); onPin(num) }}
                      className="inline-flex items-center px-2.5 py-1 rounded text-sm font-medium bg-gray-50 border border-gray-200 text-gray-700 hover:bg-gray-100 transition-colors font-mono"
                    >
                      {num}
                    </button>
                  ) : (
                    <ExternalCodeLink key={num} code={num} chip />
                  )
                )}
              </div>
            </div>
          ) : <span />}
          <a
            href={`https://www9.health.gov.au/mbs/fullDisplay.cfm?type=item&q=${item.itemNum}`}
            target="_blank"
            rel="noopener noreferrer"
            onClick={e => e.stopPropagation()}
            className="text-sm text-gray-400 hover:text-gray-700 underline underline-offset-2 transition-colors shrink-0"
          >
            MBS Online →
          </a>
        </div>
      )}
    </div>
  )
}

// ── Pinned reference panel ────────────────────────────────────────────────────
function PinnedPanel({ nums, onClose, onPin }: {
  nums: string[]
  onClose: (num: string) => void
  onPin: (num: string) => void
}) {
  if (nums.length === 0) return null
  return (
    <div className="fixed right-4 top-28 bottom-4 w-[36rem] overflow-y-auto space-y-4 z-50">
      {nums.map(num => {
        const item = ITEM_LOOKUP.get(num)
        if (!item) return null
        return (
          <div key={num} className="relative shadow-2xl rounded-xl">
            <button
              onClick={() => onClose(num)}
              className="absolute top-4 right-4 z-10 w-6 h-6 flex items-center justify-center rounded-full bg-white/90 text-gray-400 hover:bg-gray-100 hover:text-gray-700 text-sm leading-none shadow border border-gray-200"
              aria-label="Close"
            >
              ×
            </button>
            <ResultCard item={item} onPin={onPin} defaultExpanded />
          </div>
        )
      })}
    </div>
  )
}

// ── Beta badge with hover popover ─────────────────────────────────────────────
function BetaBadge() {
  const [open, setOpen] = useState(false)
  return (
    <div
      className="relative"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <span className="text-xs font-semibold tracking-wide bg-amber-100 text-amber-700 border border-amber-200 rounded-full px-2 py-0.5 cursor-default select-none">
        Beta
      </span>
      {open && (
        <div className="absolute left-1/2 -translate-x-1/2 top-full mt-2 w-72 bg-white border border-gray-200 rounded-lg shadow-lg px-4 py-3 z-50 text-sm text-gray-600 leading-snug">
          <div className="absolute left-1/2 -translate-x-1/2 -top-1.5 w-3 h-3 bg-white border-l border-t border-gray-200 rotate-45" />
          This tool is in active development. Please verify all item numbers and schedule fees against the official MBS Online schedule before use in clinical billing.
        </div>
      )}
    </div>
  )
}

// ── Main App ──────────────────────────────────────────────────────────────────
export default function App() {
  const [search, setSearch]           = useState('')
  const [categories, setCategories]   = useState<Set<Category>>(new Set())
  const [multiplesOnly, setMultiples] = useState(false)
  const [complexOnly, setComplex]     = useState(false)
  const [caesareanOnly, setCaesarean] = useState(false)
  const [referredOnly, setReferred]   = useState(false)
  const [telehealthOnly, setTelehealth] = useState(false)
  const [inPersonOnly, setInPerson]     = useState(false)
  const [sort, setSort]               = useState<SortKey>('code')
  const [pinnedNums, setPinnedNums]   = useState<string[]>([])

  const searchRef = useRef<HTMLInputElement>(null)

  const addPinned    = (num: string) => setPinnedNums(prev => prev.includes(num) ? prev : [...prev, num])
  const removePinned = (num: string) => setPinnedNums(prev => prev.filter(n => n !== num))

  const results = useMemo(
    () => applyFiltersAndSort(
      MBS_ITEMS, search, categories,
      multiplesOnly, complexOnly, caesareanOnly, referredOnly,
      telehealthOnly, inPersonOnly, sort,
    ),
    [search, categories, multiplesOnly, complexOnly, caesareanOnly, referredOnly, telehealthOnly, inPersonOnly, sort],
  )

  const hasActiveFilters =
    search || categories.size > 0 || multiplesOnly || complexOnly || caesareanOnly || referredOnly || telehealthOnly || inPersonOnly

  const resetFilters = () => {
    setSearch(''); setCategories(new Set())
    setMultiples(false); setComplex(false); setCaesarean(false); setReferred(false)
    setTelehealth(false); setInPerson(false)
  }

  // ⌘K / Ctrl+K → focus search
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault()
        searchRef.current?.focus()
        searchRef.current?.select()
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])

  const ATTRS = [
    { label: 'Complex cases',      state: complexOnly,    set: setComplex },
    { label: 'Multiple gestation', state: multiplesOnly,  set: setMultiples },
    { label: 'Caesarean',          state: caesareanOnly,  set: setCaesarean },
    { label: 'Referral required',  state: referredOnly,   set: setReferred },
    { label: 'Telehealth',         state: telehealthOnly, set: setTelehealth },
    { label: 'In-person',          state: inPersonOnly,   set: setInPerson },
  ] as const

  return (
    <div className="bg-white text-gray-900 antialiased min-h-screen flex flex-col selection:bg-gray-200 selection:text-black">

      {/* ── Header ──────────────────────────────────────────── */}
      <header className="bg-white border-b border-gray-100 flex items-center justify-between px-6 py-4 shrink-0 sticky top-0 z-50">
        <div className="flex items-center gap-10">
          <div className="font-semibold text-lg tracking-tight select-none flex items-center gap-2.5">
            <div className="w-7 h-7 bg-black rounded-md flex items-center justify-center">
              <span className="text-white text-xs font-bold tracking-tighter">MC</span>
            </div>
            Code finder
            <BetaBadge />
          </div>
          <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-gray-500">
            <button
              onClick={() => { searchRef.current?.focus(); searchRef.current?.select() }}
              className="text-gray-900 hover:text-black transition-colors"
            >
              Search
            </button>
            <span className="text-gray-300 cursor-default">Favourites</span>
            <span className="text-gray-300 cursor-default">Patient journey</span>
            <span className="text-gray-300 cursor-default">Technical notes</span>
          </nav>
        </div>
        <div className="flex items-center gap-3">
          {/* <Button variant="ghost" size="sm" className="hidden sm:flex text-gray-600">
            Log in
          </Button>
          <Button size="sm" className="bg-black text-white hover:bg-gray-800">
            Get started
          </Button> */}
        </div>
      </header>

      <main className="flex-1 w-full">

        {/* ── Hero + Search ────────────────────────────────── */}
        <section className="max-w-7xl pl-24 w-full px-6 pt-16 pb-12">
          <h1 className="text-4xl md:text-5xl font-semibold tracking-tight text-gray-900 mb-4">
            The right code for any procedure
          </h1>
          <p className="text-lg text-gray-600 mb-8 max-w-2xl leading-relaxed">
            From initial consultation to delivery and everything in between, find and compare MBS items to optimise your billing.
          </p>

          {/* Search bar */}
          <div className="relative max-w-3xl group">
            <div className="absolute inset-0 bg-gray-900/5 rounded-xl blur-xl opacity-0 group-focus-within:opacity-100 transition-opacity duration-500" />
            <div className="relative bg-white border border-gray-200 rounded-xl shadow-sm flex items-center overflow-hidden focus-within:border-gray-400 focus-within:ring-1 focus-within:ring-gray-400 transition-all">
              <div className="pl-5 pr-3 text-gray-400">
                <svg className="w-6 h-6" fill="none" stroke="currentColor" strokeWidth="1.5" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 1 0 5.196 5.196a7.5 7.5 0 0 0 10.607 10.607z" />
                </svg>
              </div>
              <input
                ref={searchRef}
                type="text"
                placeholder="Search…"
                value={search}
                onChange={e => setSearch(e.target.value)}
                className="w-full bg-transparent text-lg md:text-xl py-5 outline-none placeholder:text-gray-400 text-gray-900"
              />
              {search && (
                <button
                  onClick={() => setSearch('')}
                  className="pr-5 text-gray-400 hover:text-gray-600 transition-colors shrink-0"
                  aria-label="Clear search"
                >
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              )}
            </div>
          </div>
        </section>

        {/* ── Filter strip ─────────────────────────────────── */}
        <section className="max-w-7xl pl-24 w-full px-6 pb-10">
          <div className="flex flex-col gap-6 lg:flex-row lg:items-start lg:gap-12">

            {/* Category dropdown (multi-select) */}
            <div className="shrink-0">
              <h2 className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-3">Category</h2>
              {(() => {
                const label = categories.size === 0
                  ? 'All Procedures'
                  : categories.size === 1
                  ? CATEGORIES.find(c => categories.has(c.value))?.label ?? 'All Procedures'
                  : `${categories.size} categories selected`
                const toggle = (cat: Category) => setCategories(prev => {
                  const next = new Set(prev)
                  if (next.has(cat)) next.delete(cat)
                  else next.add(cat)
                  return next
                })
                return (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="outline"
                        className="justify-between gap-3 min-w-52 font-medium text-gray-700 border-gray-200 hover:border-gray-400"
                      >
                        <span>{label}</span>
                        <svg className="w-4 h-4 opacity-50 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                        </svg>
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent className="w-56">
                      {CATEGORIES.filter(c => c.value !== 'all').map(cat => (
                        <DropdownMenuCheckboxItem
                          key={cat.value}
                          checked={categories.has(cat.value)}
                          onCheckedChange={() => toggle(cat.value)}
                        >
                          {cat.label}
                        </DropdownMenuCheckboxItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )
              })()}
            </div>

            {/* Attribute checkboxes */}
            <div className="shrink-0">
              <h2 className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-3">Attributes</h2>
              <div className="flex flex-wrap gap-x-6 gap-y-3">
                {ATTRS.map(({ label, state, set }) => (
                  <label key={label} className="flex items-center gap-2.5 cursor-pointer group">
                    <Checkbox
                      checked={state}
                      onCheckedChange={v => set(Boolean(v))}
                      className="border-gray-300 data-[state=checked]:bg-black data-[state=checked]:border-black"
                    />
                    <span className="text-sm text-gray-600 group-hover:text-gray-900 select-none">{label}</span>
                  </label>
                ))}
              </div>
            </div>
          </div>

          {/* Reset */}
          {hasActiveFilters && (
            <button
              onClick={resetFilters}
              className="mt-4 text-sm text-gray-400 hover:text-gray-700 underline underline-offset-2 transition-colors"
            >
              Reset filters
            </button>
          )}
        </section>

        {/* ── Results ──────────────────────────────────────── */}
        <section className="max-w-7xl pl-24 w-full px-6 pb-24">

          {/* Results header */}
          <div className="flex items-center justify-between mb-6">
            <p className="text-base text-gray-500">
              {results.length === MBS_ITEMS.length
                ? <span>All <span className="font-semibold text-gray-900">{results.length}</span> items</span>
                : <span>Showing <span className="font-semibold text-gray-900">{results.length}</span> of <span className="font-semibold text-gray-900">{MBS_ITEMS.length}</span> items</span>
              }
            </p>
            <div className="flex items-center gap-2">
              <span className="text-sm text-gray-400">Sort:</span>
              {([
                { value: 'code'     as SortKey, label: 'Code' },
                { value: 'fee-desc' as SortKey, label: 'Fee ↓' },
              ]).map(opt => (
                <button
                  key={opt.value}
                  onClick={() => setSort(opt.value)}
                  className={`px-3 py-1 text-sm rounded border transition-colors ${
                    sort === opt.value
                      ? 'bg-gray-900 text-white border-gray-900'
                      : 'bg-white text-gray-500 border-gray-200 hover:border-gray-400 hover:text-gray-900'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {/* Card list */}
          {results.length === 0 ? (
            <div className="bg-white border border-gray-200 rounded-xl p-12 text-center text-gray-400">
              No codes match these filters.
            </div>
          ) : (
            <div className="space-y-4">
              {results.map(item => (
                <ResultCard key={item.itemNum} item={item} onPin={addPinned} />
              ))}
            </div>
          )}
        </section>

        {/* ── Bottom CTA ───────────────────────────────────── */}
        <section className="max-w-7xl mx-auto w-full px-6 py-16 border-t border-gray-100 flex flex-col items-center text-center">
          <p className="text-lg text-gray-600 mb-6 max-w-xl">
            Build a list of relevant codes for your patients to discover new ways to tackle complex billing scenarios.
          </p>
          {/* <Button className="bg-black text-white hover:bg-gray-800 px-6 py-3 text-base">
            View detailed documentation
          </Button> */}
        </section>

      </main>

      {/* ── Pinned comparison panel ──────────────────────────── */}
      <PinnedPanel nums={pinnedNums} onClose={removePinned} onPin={addPinned} />

    </div>
  )
}
