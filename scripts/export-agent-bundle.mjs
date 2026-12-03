// Breach Lab agent bundle exporter — Variant B (guided reading order).
//
// Writes deterministic incidents.json and llms.txt into the directory given
// as the first argument (or the current working directory). Deterministic: no
// timestamps, no random values — the same repo state always yields the same
// two files. Runs in Node; the museum module it reads is plain browser ESM.
//
// The llms.txt here is written as a guided tour: read the baseline first,
// then each exploit in the order it happened, with a health table at the end.

import fs from 'node:fs';
import path from 'node:path';
import { narratives, summaryStats } from '../src/data/narratives.mjs';

const outDir = process.argv[2] || process.cwd();
fs.mkdirSync(outDir, { recursive: true });

const bundle = { narratives, summaryStats };
fs.writeFileSync(
  path.join(outDir, 'incidents.json'),
  `${JSON.stringify(bundle, null, 2)}\n`,
  'utf8',
);

const lines = [];
lines.push('# Breach Lab — a guided tour of the incidents');
lines.push('');
lines.push('Breach Lab is a deterministic, offline, simulated blockchain in plain JavaScript.');
lines.push('Start with the baseline to see healthy behaviour, then read each exploit in');
lines.push('order. Every step below was re-run on a fresh chain, so the health numbers');
lines.push('are the numbers the contracts themselves recorded. All amounts are play money.');
lines.push('');
lines.push(`The museum holds ${summaryStats.contracts} contracts and ${summaryStats.exploits} exploits: ` +
  `${summaryStats.patched} patched, ${summaryStats.open} still open.`);
lines.push('');

const ordered = [...narratives].sort((a, b) => {
  const rank = (n) => (n.kind === 'baseline' ? 0 : n.status === 'patched' ? 1 : 2);
  return rank(a) - rank(b);
});

for (const n of ordered) {
  lines.push(`## ${n.title}`);
  lines.push('');
  lines.push(`Incident: ${n.id} (${n.kind}, ${n.status}, severity ${n.severity}).`);
  lines.push(n.tldr);
  lines.push('');
  lines.push(`What went wrong: ${n.whatWentWrong}`);
  lines.push(`How it was patched: ${n.howPatched}`);
  lines.push(`Lesson: ${n.lesson}`);
  lines.push('');
  for (const side of ['before', 'after']) {
    const segment = n[side];
    if (!segment) continue;
    lines.push(`### ${side === 'before' ? 'How it happened' : 'After the patch'}`);
    lines.push('');
    for (const s of segment.steps) {
      lines.push(`- ${s.caption}`);
    }
    lines.push('');
  }
}

lines.push('## Health table (final reading of each run)');
lines.push('');
lines.push('| incident | run | actual | accounted | unit | invariant |');
lines.push('| --- | --- | ---: | ---: | --- | --- |');
for (const n of ordered) {
  for (const side of ['before', 'after']) {
    const segment = n[side];
    if (!segment || segment.steps.length === 0) continue;
    const last = segment.steps[segment.steps.length - 1];
    lines.push(`| ${n.id} | ${side} | ${last.actual} | ${last.accounted} | ${last.unit} | ` +
      `${last.invariantHeld ? 'holds' : 'FAILS'} |`);
  }
}
lines.push('');

fs.writeFileSync(path.join(outDir, 'llms.txt'), `${lines.join('\n')}`, 'utf8');
