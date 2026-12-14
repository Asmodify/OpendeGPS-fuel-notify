// Route groups of the trucks, as the transport staff keep them in their own Excel.
//
// The GPS provider's object groups (group_name of USER_GET_OBJECTS) are out of date and can only
// be changed by hand in the provider's web panel, so the dashboard can group the trucks by the
// staff's list instead. The list is private (real plates are never published): it is the file
//
//   <DATA_DIR>/route-groups.json
//   { "groups": { "<group name>": ["<plate>", ...], ... },
//     "aliases": { "<plate in a tracker's name>": "<plate the list uses>" } }     (aliases optional)
//
// A tracker is matched by the plate number its name starts with ("1234ӨМЕ/Түлш мэдрэгчтэй/" ->
// 1234ӨМЕ). While the file is there, a tracker whose plate is not listed has no group
// ("Бүлэггүй" in the dashboard), so a truck the list misses is easy to spot. Without the file
// (or when it cannot be read) the provider's groups are shown, as before.
//
// The file is read again when it changes, so moving a truck to another group needs no restart:
// replace the file and the dashboard follows within a few minutes.
import fs from 'node:fs';
import path from 'node:path';
import { isPlainObject } from './util.js';

export const ROUTE_GROUPS_FILE = 'route-groups.json';
const RECHECK_MS = 60_000;
const PLATE = /^\s*(\d{4}[А-ЯӨҮЁ]{3})/u;

/** The plate number a tracker name starts with, upper-cased; null when it has none. */
export function plateOf(name) {
  if (name === null || name === undefined) return null;
  const m = PLATE.exec(String(name).toUpperCase());
  return m ? m[1] : null;
}

/** { groups, aliases } -> Map(plate -> group name). A plate listed twice keeps its first group. */
export function routeGroupIndex(table) {
  const idx = new Map();
  const groups = isPlainObject(table?.groups) ? table.groups : {};
  for (const [group, plates] of Object.entries(groups)) {
    const name = String(group).trim();
    if (!name || !Array.isArray(plates)) continue;
    for (const p of plates) {
      const plate = plateOf(p);
      if (plate && !idx.has(plate)) idx.set(plate, name);
    }
  }
  const aliases = isPlainObject(table?.aliases) ? table.aliases : {};
  for (const [from, to] of Object.entries(aliases)) {
    const a = plateOf(from);
    const g = idx.get(plateOf(to));
    if (a && g && !idx.has(a)) idx.set(a, g);
  }
  return idx;
}

/** The staff's route groups from <dataDir>/route-groups.json, re-read when the file changes. */
export class RouteGroups {
  constructor(dataDir, onChange = null) {
    this.file = dataDir ? path.join(dataDir, ROUTE_GROUPS_FILE) : null;
    this.onChange = onChange; // (info) => void: { file, trucks, groups, error }
    this.index = null; // Map(plate -> group) while a readable list is in place
    this.error = null;
    this.stamp = null; // "mtime:size" of the file the index was built from
    this.checkedAt = 0;
  }

  /** Look at the file again (at most once a minute unless forced). */
  refresh(now = Date.now(), force = false) {
    if (!this.file || (!force && now - this.checkedAt < RECHECK_MS)) return;
    this.checkedAt = now;
    let stamp = null;
    try {
      const st = fs.statSync(this.file);
      stamp = `${st.mtimeMs}:${st.size}`;
    } catch { /* no file: the provider's groups are shown */ }
    if (stamp === this.stamp) return;
    this.stamp = stamp;
    this.error = null;
    if (stamp === null) {
      this.index = null;
    } else {
      try {
        const idx = routeGroupIndex(JSON.parse(fs.readFileSync(this.file, 'utf8').replace(/^﻿/, '')));
        if (!idx.size) throw new Error('no plates in "groups"');
        this.index = idx;
      } catch (e) {
        this.index = null;
        this.error = `Cannot read ${this.file}: ${e.message}`;
      }
    }
    this.onChange?.({ file: this.file, trucks: this.index?.size ?? 0, groups: this.index ? new Set(this.index.values()).size : 0, error: this.error });
  }

  /** True while the staff's list decides the groups. */
  get active() {
    return this.index !== null;
  }

  /** The group shown for a tracker: from the list when it is in place, else the provider's. */
  groupOf(name, providerGroup = null) {
    this.refresh();
    if (!this.index) return providerGroup === undefined || providerGroup === '' ? null : providerGroup;
    const plate = plateOf(name);
    return (plate && this.index.get(plate)) || null;
  }
}
