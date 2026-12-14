#!/usr/bin/env node
/**
 * Deletes visit photos older than N months (default 3): both the file in the
 * `photos` Storage bucket and its row in public.photos. Visits, ratings,
 * scores and categories are NOT touched.
 *
 * Age is measured by the visit's `date`, not by when the file was uploaded.
 * A photo is deleted when visits.date < (today - N months) AND the visit is
 * approved. Pending or rejected visits keep their photos so nothing under
 * review loses its evidence.
 *
 * Usage:
 *   SUPABASE_SERVICE_ROLE_KEY=... node scripts/cleanup-old-photos.js            # dry run (default)
 *   SUPABASE_SERVICE_ROLE_KEY=... node scripts/cleanup-old-photos.js --execute  # really delete
 *
 * Options:
 *   --months=N   retention period in months (default 3)
 *   --execute    actually delete; without it nothing is changed
 *   --yes        skip the interactive "type yes" confirmation (with --execute)
 *
 * Why the service role key: the `photos` bucket has no DELETE policy, so an
 * admin user session can't remove files (Storage reports success but deletes
 * nothing). Never commit this key; pass it via the environment only.
 *
 * Safety: a photo row is deleted only after Storage confirms its file was
 * removed, so a failed file delete never leaves a file without its row.
 * The script is re-runnable; it just picks up whatever is still left.
 */
const readline = require('readline');
const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = 'https://mkumxedlfoxjqggsnctq.supabase.co';
const BUCKET = 'photos';
const BATCH_SIZE = 100;          // Storage remove() handles up to ~1000; keep batches small
const MAX_MISSING_FILES = 500;   // stop if this many rows have no file to delete

function parseArgs(argv) {
  const opts = { months: 3, execute: false, yes: false };
  for (const a of argv) {
    if (a === '--execute') opts.execute = true;
    else if (a === '--yes') opts.yes = true;
    else if (a.startsWith('--months=')) opts.months = Number(a.slice('--months='.length));
    else { console.error(`Unknown option: ${a}`); process.exit(1); }
  }
  if (!Number.isInteger(opts.months) || opts.months < 1) {
    console.error('--months must be a whole number of at least 1');
    process.exit(1);
  }
  return opts;
}

/** Local YYYY-MM-DD for (today - months), matching Postgres `current_date - interval 'N months'`. */
function cutoffDate(months) {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth() - months, now.getDate());
  // Clamp end-of-month overflow (e.g. May 31 - 3 months -> Feb 28/29, not Mar 3).
  if (d.getDate() !== now.getDate()) d.setDate(0);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => rl.question(question, ans => { rl.close(); resolve(ans.trim()); }));
}

async function countOld(supabase, cutoff) {
  const { count, error } = await supabase
    .from('photos')
    .select('id, visits!inner(date, status)', { count: 'exact', head: true })
    .lt('visits.date', cutoff)
    .eq('visits.status', 'approved');
  if (error) throw error;
  return count ?? 0;
}

async function dateRange(supabase, cutoff) {
  const q = asc => supabase
    .from('visits')
    .select('date, photos!inner(id)')
    .lt('date', cutoff)
    .eq('status', 'approved')
    .order('date', { ascending: asc })
    .limit(1);
  const [{ data: first, error: e1 }, { data: last, error: e2 }] = await Promise.all([q(true), q(false)]);
  if (e1) throw e1;
  if (e2) throw e2;
  return { oldest: first?.[0]?.date ?? null, newest: last?.[0]?.date ?? null };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) {
    console.error('Set SUPABASE_SERVICE_ROLE_KEY in the environment (Supabase dashboard -> Project Settings -> API keys).');
    process.exit(1);
  }

  const supabase = createClient(SUPABASE_URL, key, { auth: { persistSession: false } });
  const cutoff = cutoffDate(opts.months);

  const total = await countOld(supabase, cutoff);
  const { oldest, newest } = await dateRange(supabase, cutoff);
  console.log(`Retention: ${opts.months} months -> deleting photos of visits dated before ${cutoff}`);
  console.log(`Photos to delete: ${total}${total ? ` (visits ${oldest} .. ${newest})` : ''}`);

  if (!opts.execute) {
    console.log('\nDry run: nothing was deleted. Re-run with --execute to delete.');
    return;
  }
  if (total === 0) { console.log('Nothing to delete.'); return; }

  if (!opts.yes) {
    const ans = await ask(`\nPermanently delete ${total} photos (files + rows)? This cannot be undone. Type "yes": `);
    if (ans !== 'yes') { console.log('Aborted, nothing deleted.'); return; }
  }

  let deleted = 0;
  const missing = []; // row ids whose file Storage didn't remove (already gone or failed)

  while (true) {
    let query = supabase
      .from('photos')
      .select('id, storage_path, visits!inner(date, status)')
      .lt('visits.date', cutoff)
      .eq('visits.status', 'approved')
      .order('id')
      .limit(BATCH_SIZE);
    if (missing.length) query = query.not('id', 'in', `(${missing.join(',')})`);

    const { data: rows, error } = await query;
    if (error) throw error;
    if (!rows.length) break;

    const paths = rows.map(r => r.storage_path);
    const { data: removed, error: rmError } = await supabase.storage.from(BUCKET).remove(paths);
    if (rmError) throw rmError;

    const removedNames = new Set((removed ?? []).map(o => o.name));
    const doneIds = rows.filter(r => removedNames.has(r.storage_path)).map(r => r.id);
    rows.filter(r => !removedNames.has(r.storage_path)).forEach(r => missing.push(r.id));

    if (doneIds.length) {
      const { error: delError } = await supabase.from('photos').delete().in('id', doneIds);
      if (delError) throw delError;
      deleted += doneIds.length;
    }

    process.stdout.write(`\rDeleted ${deleted}/${total}` + (missing.length ? `, ${missing.length} without a file` : ''));

    if (missing.length > MAX_MISSING_FILES) {
      console.error(`\nStopping: ${missing.length} rows had no file to delete. Check the bucket before continuing.`);
      break;
    }
  }

  console.log(`\nDone. Deleted ${deleted} photos (files + rows).`);
  if (missing.length) {
    console.log(`${missing.length} photo rows were left alone because Storage didn't remove their file (missing or failed):`);
    console.log(missing.slice(0, 20).join('\n') + (missing.length > 20 ? '\n...' : ''));
  }
}

main().catch(err => {
  console.error('\nFailed:', err.message ?? err);
  process.exit(1);
});
