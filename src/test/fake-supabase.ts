import type { SupabaseClient } from "@supabase/supabase-js"

import type { Database } from "@/types/database.types"

// ---------------------------------------------------------------------------
// A tiny in-memory stand-in for the Supabase query builder: enough of
// select/insert/update/delete with eq/neq/is filters to run the orchestration
// against plain arrays and look at what it wrote.
// ---------------------------------------------------------------------------

export type Row = Record<string, unknown>
export type Tables = Record<string, Row[]>

export function fakeClient(tables: Tables, opts: { failOn?: string[]; uniqueOn?: Record<string, string> } = {}) {
  let nextId = 1
  const from = (table: string) => {
    const filters: ((r: Row) => boolean)[] = []
    let op: "select" | "insert" | "update" | "delete" = "select"
    let payload: Row | null = null
    let returning = false
    let single: "one" | "maybe" | null = null
    let sortBy: { col: string; asc: boolean } | null = null
    let cap: number | null = null

    const run = () => {
      const key = `${op}:${table}`
      if (opts.failOn?.includes(key)) return { data: null, error: { message: `fail ${key}`, code: "XX000" } }
      const rows = (tables[table] ??= [])
      if (op === "insert") {
        const uniq = opts.uniqueOn?.[table]
        if (uniq && payload && payload[uniq] != null && rows.some((r) => r[uniq] === payload![uniq])) {
          return { data: null, error: { message: "duplicate", code: "23505" } }
        }
        const row = { id: `new-${nextId++}`, created_at: "2026-11-28T12:00:00Z", ...payload }
        rows.push(row)
        return { data: single ? row : [row], error: null }
      }
      const hit = rows.filter((r) => filters.every((f) => f(r)))
      if (op === "update") {
        for (const r of hit) Object.assign(r, payload)
        return { data: returning ? hit.map((r) => ({ id: r.id })) : null, error: null }
      }
      if (op === "delete") {
        tables[table] = rows.filter((r) => !hit.includes(r))
        return { data: null, error: null }
      }
      if (single) return { data: hit[0] ?? null, error: null }
      let out = [...hit]
      if (sortBy) {
        const { col, asc } = sortBy
        out.sort((a, b) => (String(a[col]) < String(b[col]) ? -1 : String(a[col]) > String(b[col]) ? 1 : 0) * (asc ? 1 : -1))
      }
      if (cap !== null) out = out.slice(0, cap)
      return { data: out, error: null }
    }

    const builder = {
      select() {
        if (op !== "select") returning = true
        return builder
      },
      insert(v: Row) {
        op = "insert"
        payload = v
        return builder
      },
      update(v: Row) {
        op = "update"
        payload = v
        return builder
      },
      delete() {
        op = "delete"
        return builder
      },
      eq(col: string, val: unknown) {
        filters.push((r) => r[col] === val)
        return builder
      },
      neq(col: string, val: unknown) {
        filters.push((r) => r[col] !== val)
        return builder
      },
      is(col: string, val: unknown) {
        filters.push((r) => (r[col] ?? null) === val)
        return builder
      },
      in(col: string, vals: unknown[]) {
        filters.push((r) => vals.includes(r[col]))
        return builder
      },
      gte(col: string, val: string | number) {
        filters.push((r) => (r[col] as string | number) >= val)
        return builder
      },
      order(col: string, opts: { ascending?: boolean } = {}) {
        sortBy = { col, asc: opts.ascending !== false }
        return builder
      },
      limit(n: number) {
        cap = n
        return builder
      },
      maybeSingle() {
        single = "maybe"
        return Promise.resolve(run())
      },
      single() {
        single = "one"
        return Promise.resolve(run())
      },
      then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
        return Promise.resolve(run()).then(resolve, reject)
      },
    }
    return builder
  }
  return { from } as unknown as SupabaseClient<Database>
}
